import { describe, expect, test } from "bun:test";
import {
  classify,
  diffPlan,
  inDeletionScope,
  isArchivedBlob,
  summarizePlan,
  syncMetadata,
  type AzureBlobInfo,
  type S4Object,
} from "../src/plan.ts";
import { normalizeEtag } from "../src/blocks.ts";

function source(overrides: Partial<S4Object> = {}): S4Object {
  return {
    key: "videos/clip.mp4",
    size: 1000,
    etag: '"abc123"',
    lastModified: "2024-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function blob(overrides: Partial<AzureBlobInfo> = {}): AzureBlobInfo {
  return {
    name: "videos/clip.mp4",
    size: 1000,
    metadata: { s4etag: "abc123", s4size: "1000" },
    ...overrides,
  };
}

describe("normalizeEtag", () => {
  test("strips quotes", () => {
    expect(normalizeEtag('"abc123"')).toBe("abc123");
  });

  test("strips weak markers", () => {
    expect(normalizeEtag('W/"abc123"')).toBe("abc123");
  });

  test("keeps multipart etags verbatim", () => {
    expect(normalizeEtag('"d41d8cd98f00b204e9800998ecf8427e-3"')).toBe(
      "d41d8cd98f00b204e9800998ecf8427e-3",
    );
  });

  test("handles unquoted values", () => {
    expect(normalizeEtag("abc123")).toBe("abc123");
  });
});

describe("classify", () => {
  test("missing destination blob is new", () => {
    expect(classify(source(), undefined)).toBe("new");
  });

  test("same size and same etag is unchanged", () => {
    expect(classify(source(), blob())).toBe("unchanged");
  });

  test("quoted and unquoted etags compare equal", () => {
    expect(classify(source({ etag: "abc123" }), blob())).toBe("unchanged");
    expect(classify(source(), blob({ metadata: { s4etag: '"abc123"' } }))).toBe("unchanged");
  });

  test("different etag is changed", () => {
    expect(classify(source({ etag: "different" }), blob())).toBe("changed");
  });

  test("different size is changed", () => {
    expect(classify(source({ size: 2000 }), blob())).toBe("changed");
  });

  test("multipart etags are compared verbatim", () => {
    const src = source({ etag: '"abc-3"' });
    expect(classify(src, blob({ metadata: { s4etag: "abc-3" } }))).toBe("unchanged");
    expect(classify(src, blob({ metadata: { s4etag: "abc-2" } }))).toBe("changed");
  });

  test("blob without sync metadata of the same size is adopted", () => {
    expect(classify(source(), blob({ metadata: undefined }))).toBe("adopt");
    expect(classify(source(), blob({ metadata: {} }))).toBe("adopt");
  });

  test("blob without sync metadata but a different size is changed", () => {
    expect(classify(source(), blob({ size: 999, metadata: undefined }))).toBe("changed");
  });

  test("--recopy-unknown turns an adopt into a copy", () => {
    expect(classify(source(), blob({ metadata: undefined }), { recopyUnknown: true })).toBe("changed");
  });
});

describe("diffPlan", () => {
  test("splits sources into classes and finds extras", async () => {
    const sources: S4Object[] = [
      source({ key: "a.txt" }),
      source({ key: "b.txt", etag: "bee" }),
      source({ key: "c.txt" }),
    ];
    const destination = new Map<string, AzureBlobInfo>([
      ["a.txt", blob({ name: "a.txt" })],
      [
        "b.txt",
        blob({ name: "b.txt", metadata: { s4etag: "old" } }),
      ],
      [
        "c.txt",
        blob({ name: "c.txt", metadata: undefined }),
      ],
      ["d.txt", blob({ name: "d.txt", metadata: { s4etag: "zzz" } })],
    ]);

    const plan = await diffPlan(sources, destination);

    expect(plan.added.map((s) => s.key)).toEqual([]);
    expect(plan.changed.map((s) => s.key)).toEqual(["b.txt"]);
    expect(plan.adopted.map((s) => s.key)).toEqual(["c.txt"]);
    expect(plan.unchanged.count).toBe(1);
    expect(plan.unchanged.bytes).toBe(1000);
    expect(plan.extras.map((b) => b.name)).toEqual(["d.txt"]);
  });

  test("applies the destination prefix", async () => {
    const sources = [source({ key: "a.txt" })];
    const destination = new Map<string, AzureBlobInfo>();
    const plan = await diffPlan(sources, destination, { destPrefix: "backup" });
    expect(plan.added).toHaveLength(1);

    const withBlob = new Map<string, AzureBlobInfo>([
      ["backup/a.txt", blob({ name: "backup/a.txt" })],
    ]);
    const plan2 = await diffPlan(sources, withBlob, { destPrefix: "backup" });
    expect(plan2.unchanged.count).toBe(1);
    expect(plan2.extras).toHaveLength(0);
  });

  test("flags keys that Azure would reject", async () => {
    const sources = [source({ key: "bad./name.txt" }), source({ key: "good.txt" })];
    const plan = await diffPlan(sources, new Map());
    expect(plan.invalid).toHaveLength(1);
    expect(plan.invalid[0]!.key).toBe("bad./name.txt");
    expect(plan.added.map((s) => s.key)).toEqual(["good.txt"]);
  });

  test("does not assume both sides are sorted the same way", async () => {
    const sources = [source({ key: "z" }), source({ key: "a" }), source({ key: "m" })];
    const destination = new Map<string, AzureBlobInfo>([
      ["m", blob({ name: "m" })],
      ["a", blob({ name: "a" })],
    ]);
    const plan = await diffPlan(sources, destination);
    expect(plan.unchanged.count).toBe(2);
    expect(plan.added.map((s) => s.key)).toEqual(["z"]);
  });
});

describe("summarizePlan", () => {
  test("counts and totals every class", async () => {
    const sources = [
      source({ key: "a", size: 100 }),
      source({ key: "b", size: 200, etag: "x" }),
    ];
    const destination = new Map<string, AzureBlobInfo>([["a", blob({ name: "a", size: 100 })]]);
    const summary = summarizePlan(await diffPlan(sources, destination));

    expect(summary.new.count).toBe(1);
    expect(summary.new.bytes).toBe(200);
    expect(summary.unchanged.count).toBe(1);
    expect(summary.totalToCopyBytes).toBe(200);
    expect(summary.largest[0]!.key).toBe("b");
  });
});

describe("syncMetadata", () => {
  test("writes the etag, size and last modified", () => {
    const metadata = syncMetadata(source());
    expect(metadata.s4etag).toBe("abc123");
    expect(metadata.s4size).toBe("1000");
    expect(metadata.s4lastmodified).toBe("2024-01-01T00:00:00.000Z");
  });
});

describe("inDeletionScope", () => {
  test("everything is in scope without a prefix", () => {
    expect(inDeletionScope("anything/at/all", "")).toBe(true);
  });

  test("only prefixed blobs are in scope with a prefix", () => {
    expect(inDeletionScope("backup/a.txt", "backup/")).toBe(true);
    expect(inDeletionScope("other/a.txt", "backup/")).toBe(false);
  });
});

describe("archived destination blobs", () => {
  test("isArchivedBlob looks at the access tier", () => {
    expect(isArchivedBlob(blob({ accessTier: "Archive" }))).toBe(true);
    expect(isArchivedBlob(blob({ accessTier: "archive" }))).toBe(true);
    expect(isArchivedBlob(blob({ accessTier: "Hot" }))).toBe(false);
    expect(isArchivedBlob(blob())).toBe(false);
    expect(isArchivedBlob(undefined)).toBe(false);
  });

  test("a changed object with an archived destination is reported as archived", async () => {
    const plan = await diffPlan(
      [source({ size: 2000 })],
      new Map([["videos/clip.mp4", blob({ size: 1000, accessTier: "Archive" })]]),
    );
    expect(plan.changed).toHaveLength(1);
    expect(plan.archived.map((item) => item.key)).toEqual(["videos/clip.mp4"]);
    expect(summarizePlan(plan).archived).toEqual({ count: 1, bytes: 2000 });
  });

  test("an adoptable object with an archived destination is reported as archived", async () => {
    const plan = await diffPlan(
      [source()],
      new Map([["videos/clip.mp4", blob({ metadata: {}, accessTier: "Archive" })]]),
    );
    expect(plan.adopted).toHaveLength(1);
    expect(plan.archived).toHaveLength(1);
  });

  test("an unchanged archived blob is not reported", async () => {
    const plan = await diffPlan(
      [source()],
      new Map([["videos/clip.mp4", blob({ accessTier: "Archive" })]]),
    );
    expect(plan.archived).toEqual([]);
    expect(plan.unchanged.count).toBe(1);
  });
});
