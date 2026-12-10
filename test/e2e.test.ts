/**
 * End-to-end test against the in-process mock S4 and mock Azure servers.
 *
 * This exercises the real code paths: listing, diffing, presigning, copying
 * (whole blob and block based), resuming an interrupted copy, metadata,
 * deletions and verification.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig, type Config } from "../src/cli.ts";
import { Logger } from "../src/log.ts";
import { Azure } from "../src/azure.ts";
import { S4 } from "../src/s4.ts";
import { run, verifyRun } from "../src/index.ts";
import { startMockAzure, startMockS4, type MockAzure, type MockS4 } from "./helpers/mock-servers.ts";

const MiB = 1024 * 1024;

let s4: MockS4;
let azure: MockAzure;

function makeConfig(extra: string[] = []): Config {
  return loadConfig(
    [
      "--azure-connection-string",
      azure.connectionString,
      "--container",
      "dest",
      "--s4-access-key",
      "test-key",
      "--s4-secret-key",
      "test-secret",
      "--s4-endpoint",
      s4.url,
      "--s4-region",
      "eu-central-1",
      "--bucket",
      "test-bucket",
      "--single-shot-max",
      `${MiB}`,
      "--block-size",
      `${MiB}`,
      "--concurrency",
      "4",
      ...extra,
    ],
    { env: {}, noConfigFile: true },
  );
}

async function runSync(extra: string[] = []): Promise<number> {
  const logger = new Logger({});
  return run(makeConfig(extra), logger);
}

beforeAll(() => {
  s4 = startMockS4({ bucket: "test-bucket" });
  azure = startMockAzure();

  s4.put("small.txt", "hello world");
  s4.put("nested/dir/other.txt", "another file");
  s4.put("weird name +üñî%#?.txt", "special characters");
  s4.put("empty.bin", new Uint8Array(0));
  s4.put("big.bin", new Uint8Array(3 * MiB).fill(7));
  s4.put("folder/", new Uint8Array(0)); // folder marker, must be skipped
});

afterAll(() => {
  s4.close();
  azure.close();
});

describe("end to end sync", () => {
  test("copies everything on the first run", async () => {
    const code = await runSync();
    expect(code).toBe(0);

    const blobs = azure.blobs();
    expect(blobs.get("small.txt")?.content.length).toBe(11);
    expect(blobs.get("nested/dir/other.txt")?.content.length).toBe(12);
    expect(blobs.get("weird name +üñî%#?.txt")?.content.length).toBe(18);
    expect(blobs.get("empty.bin")?.content.length).toBe(0);
    expect(blobs.get("big.bin")?.content.length).toBe(3 * MiB);
    expect(blobs.has("folder/")).toBe(false);
  });

  test("writes the sync metadata", async () => {
    await runSync();
    const blob = azure.blob("small.txt");
    expect(blob?.metadata.s4etag).toBe(s4.get("small.txt")?.etag);
    expect(blob?.metadata.s4size).toBe("11");
    expect(blob?.metadata.s4lastmodified).toBeDefined();
  });

  test("guesses the content type", async () => {
    await runSync();
    expect(azure.blob("small.txt")?.contentType).toBe("text/plain");
    expect(azure.blob("big.bin")?.contentType).toBe("application/octet-stream");
  });

  test("a second run copies nothing", async () => {
    await runSync();
    azure.resetCounters();
    const code = await runSync();
    expect(code).toBe(0);
    // Only the preflight self-test touched the source; no object was copied.
    const copied = azure.fetchedSources().filter((entry) => !entry.dest.startsWith("s4-to-az-selftest"));
    expect(copied).toEqual([]);
  });

  test("an overwritten object is recopied, the others are not", async () => {
    await runSync();
    azure.resetCounters();
    s4.put("small.txt", "hello world v2");
    const code = await runSync();
    expect(code).toBe(0);
    expect(azure.blob("small.txt")?.content.length).toBe(14);
    // Only the changed object was fetched from the source.
    const copied = azure.fetchedSources().filter((entry) => !entry.dest.startsWith("s4-to-az-selftest"));
    expect(copied.map((entry) => entry.source)).toEqual(["/test-bucket/small.txt"]);
  });

  test("an object that changes during the copy is copied again", async () => {
    await runSync();
    s4.put("small.txt", "version one");
    // The source is overwritten again between the listing and the copy.
    s4.setOnGet(() => {
      s4.setOnGet(undefined);
      s4.put("small.txt", "version two");
    });
    const code = await runSync();
    expect(code).toBe(0);
    // The copy that finally succeeded used the newest version.
    expect(azure.blob("small.txt")?.content.length).toBe("version two".length);
    expect(azure.blob("small.txt")?.metadata.s4etag).toBe(s4.get("small.txt")?.etag);
  });

  test("an interrupted large copy resumes without refetching blocks", async () => {
    await runSync();
    // Start from a clean slate for the large object.
    s4.put("big.bin", new Uint8Array(3 * MiB).fill(9));
    azure.failBlockAt(2);

    const failed = await runSync();
    expect(failed).toBe(1);

    // One block was staged before the failure.
    const bigFetches = () =>
      azure.fetchedSources().filter((entry) => entry.source.endsWith("/big.bin"));
    expect(bigFetches()).toHaveLength(1);

    azure.failBlockAt(0);
    const resumed = await runSync();
    expect(resumed).toBe(0);

    // The remaining two blocks were fetched; the staged one was reused.
    expect(bigFetches()).toHaveLength(3);
    expect(azure.blob("big.bin")?.content.length).toBe(3 * MiB);
    expect(azure.blob("big.bin")?.content.every((byte) => byte === 9)).toBe(true);
  });

  test("verification passes after a successful run", async () => {
    await runSync();
    const code = await runSync(["--verify"]);
    expect(code).toBe(0);
  });

  test("verification reports a missing blob", async () => {
    await runSync();
    // Remove a blob behind the app's back.
    await azure.deleteBlob("small.txt");
    const s4Client = new S4({
      endpoint: s4.url,
      region: "eu-central-1",
      bucket: "test-bucket",
      accessKeyId: "k",
      secretAccessKey: "s",
    });
    const azureClient = new Azure({
      connectionString: azure.connectionString,
      container: "dest",
    });
    const result = await verifyRun(s4Client, azureClient, makeConfig(), new Logger({}));
    expect(result.mismatches).toBeGreaterThan(0);
  });

  test("extra blobs are only deleted with --delete", async () => {
    await runSync();
    await azure.putBlob("orphan.txt");
    expect(azure.blob("orphan.txt")).toBeDefined();

    const withoutDelete = await runSync();
    expect(withoutDelete).toBe(0);
    expect(azure.blob("orphan.txt")).toBeDefined();

    const withDelete = await runSync(["--delete", "--max-delete-percent", "100", "--yes"]);
    expect(withDelete).toBe(0);
    expect(azure.blob("orphan.txt")).toBeUndefined();
  });

  test("deletions need a confirmation", async () => {
    await runSync();
    await azure.putBlob("orphan.txt");
    // Without --yes and without a terminal the deletion is refused.
    const code = await runSync(["--delete", "--max-delete-percent", "100"]);
    expect(code).toBe(1);
    expect(azure.blob("orphan.txt")).toBeDefined();
  });

  test("deletions are aborted above the limit", async () => {
    await runSync();
    await azure.putBlob("orphan.txt");
    const code = await runSync(["--delete", "--max-delete-percent", "0"]);
    expect(code).toBe(1);
    expect(azure.blob("orphan.txt")).toBeDefined();
  });

  test("a dry run changes nothing", async () => {
    await runSync();
    const before = azure.blobs().size;
    const code = await runSync(["--dry-run"]);
    expect(code).toBe(0);
    expect(azure.blobs().size).toBe(before);
  });

  test("a prefix limits the sync to that subtree", async () => {
    await runSync();
    const code = await runSync(["--prefix", "nested/"]);
    expect(code).toBe(0);
    expect(azure.blob("nested/dir/other.txt")).toBeDefined();
  });
});

describe("transient failures", () => {
  // --max-attempts 1 turns off the per-request retry, so the only thing that
  // can save a failing object is the object level retry.
  const noRequestRetry = ["--max-attempts", "1"];

  beforeEach(() => {
    azure.resetCounters();
  });

  afterEach(() => {
    // Objects that could not be copied stay in the source and would be
    // retried by every later run.
    s4.delete("flaky.txt");
    s4.delete("doomed.txt");
    s4.delete("permanent.txt");
    s4.delete("flaky-big.bin");
  });

  test("an object that fails transiently is copied anyway", async () => {
    await runSync();
    s4.put("flaky.txt", "flaky content");
    // The first copy attempt is rejected with a throttled server. The Azure
    // SDK does not retry a 429 on its own, so this exercises our own retry.
    azure.failCopiesOf("flaky.txt", 1, 429, "TooManyRequests");

    const code = await runSync(noRequestRetry);
    expect(code).toBe(0);
    expect(azure.getFailedCopies()).toBe(1);
    expect(azure.blob("flaky.txt")?.content.length).toBe(13);
  }, 15_000);

  test("the retry is bounded", async () => {
    await runSync();
    s4.put("doomed.txt", "doomed");
    // Every attempt fails.
    azure.failCopiesOf("doomed.txt", 50, 429, "TooManyRequests");

    const code = await runSync([...noRequestRetry, "--max-object-retries", "1"]);
    expect(code).toBe(1);
    // One initial attempt plus one retry.
    expect(azure.getFailedCopies()).toBe(2);
    expect(azure.blob("doomed.txt")).toBeUndefined();
  }, 15_000);

  test("a permanent failure is not retried", async () => {
    await runSync();
    s4.put("permanent.txt", "permanent");
    // A 400 is not a temporary condition.
    azure.failCopiesOf("permanent.txt", 50, 400, "InvalidOperation");

    const code = await runSync(noRequestRetry);
    expect(code).toBe(1);
    expect(azure.getFailedCopies()).toBe(1);
    expect(azure.blob("permanent.txt")).toBeUndefined();
  }, 15_000);

  test("a large object that fails transiently is staged again", async () => {
    await runSync();
    s4.put("flaky-big.bin", new Uint8Array(3 * MiB).fill(5));
    // The third block staging call is rejected with a busy server.
    azure.failBlocksOf("flaky-big.bin", 1, 503, "ServerBusy");

    const code = await runSync(noRequestRetry);
    expect(code).toBe(0);
    expect(azure.getFailedBlocks()).toBe(1);
    expect(azure.blob("flaky-big.bin")?.content.length).toBe(3 * MiB);
  }, 15_000);
});

describe("archived destination blobs", () => {
  beforeEach(() => {
    azure.resetCounters();
  });

  afterEach(() => {
    s4.delete("archived.txt");
    s4.delete("archived-big.bin");
  });

  test("--archived-blobs=rehydrate rehydrates the blob first and a later run copies it", async () => {
    s4.put("archived.txt", "old content");
    await runSync();
    s4.put("archived.txt", "new content");
    await azure.archiveBlob("archived.txt");
    azure.resetCounters();

    // The policy asks Azure to rehydrate the blob; it cannot be written yet,
    // so the run reports the object as pending.
    const first = await runSync(["--archived-blobs", "rehydrate"]);
    expect(first).toBe(1);
    expect(azure.tierRequests()).toEqual([
      { name: "archived.txt", tier: "Hot", priority: "Standard" },
    ]);
    expect(azure.blob("archived.txt")?.tier).toBe("Archive");
    expect(azure.blob("archived.txt")?.content.length).toBe(11); // the old content

    // Once the rehydration has finished the next run copies the object.
    azure.completeRehydration("archived.txt");
    const second = await runSync(["--archived-blobs", "rehydrate"]);
    expect(second).toBe(0);
    expect(azure.blob("archived.txt")?.content.length).toBe("new content".length);
    expect(azure.blob("archived.txt")?.metadata.s4etag).toBe(s4.get("archived.txt")?.etag);
  }, 20_000);

  test("a large archived blob is rehydrated too", async () => {
    s4.put("archived-big.bin", new Uint8Array(3 * MiB).fill(4));
    await runSync();
    s4.put("archived-big.bin", new Uint8Array(3 * MiB).fill(3));
    await azure.archiveBlob("archived-big.bin");
    azure.resetCounters();

    const code = await runSync(["--archived-blobs", "rehydrate"]);
    expect(code).toBe(1);
    expect(azure.tierRequests().map((request) => request.name)).toEqual(["archived-big.bin"]);
    // Nothing was staged: Put Block From URL is refused on an archived blob.
    expect(azure.stagedBlockCount("archived-big.bin")).toBe(0);
  }, 20_000);

  test("the default policy deletes the archived blob and copies the source", async () => {
    s4.put("archived.txt", "old content");
    await runSync();
    s4.put("archived.txt", "new content");
    await azure.archiveBlob("archived.txt");
    azure.resetCounters();

    const code = await runSync();
    expect(code).toBe(0);
    expect(azure.tierRequests()).toEqual([]);
    expect(azure.blob("archived.txt")?.content.length).toBe("new content".length);
  }, 20_000);

  test("--archived-blobs=skip leaves the blob alone", async () => {
    s4.put("archived.txt", "old content");
    await runSync();
    s4.put("archived.txt", "new content");
    await azure.archiveBlob("archived.txt");
    azure.resetCounters();

    const code = await runSync(["--archived-blobs", "skip"]);
    expect(code).toBe(1);
    expect(azure.tierRequests()).toEqual([]);
    expect(azure.blob("archived.txt")?.content.length).toBe(11);
  }, 20_000);
});
