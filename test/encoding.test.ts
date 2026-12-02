import { describe, expect, test } from "bun:test";
import {
  blobNameForKey,
  decodeKeyPath,
  encodeKeyPath,
  guessContentType,
  normalizeScopePrefix,
  redactSecrets,
  redactUrl,
  validateAzureBlobName,
  validateContainerName,
} from "../src/encoding.ts";

describe("encodeKeyPath", () => {
  test("encodes spaces", () => {
    expect(encodeKeyPath("my file.txt")).toBe("my%20file.txt");
  });

  test("encodes plus, percent and hash", () => {
    expect(encodeKeyPath("a+b%c#d.txt")).toBe("a%2Bb%25c%23d.txt");
  });

  test("encodes question marks", () => {
    expect(encodeKeyPath("what?.txt")).toBe("what%3F.txt");
  });

  test("keeps path separators", () => {
    expect(encodeKeyPath("dir/sub/file.txt")).toBe("dir/sub/file.txt");
  });

  test("encodes unicode as utf-8", () => {
    expect(encodeKeyPath("vidéo 🎬.mp4")).toBe("vid%C3%A9o%20%F0%9F%8E%AC.mp4");
  });

  test("round trips", () => {
    for (const key of [
      "my file.txt",
      "a+b%c#d.txt",
      "what?.txt",
      "dir/sub/vidéo 🎬.mp4",
      "weird\\name",
    ]) {
      expect(decodeKeyPath(encodeKeyPath(key))).toBe(key);
    }
  });
});

describe("validateAzureBlobName", () => {
  test("accepts a normal name", () => {
    expect(validateAzureBlobName("videos/clip.mp4").ok).toBe(true);
  });

  test("accepts names with spaces, unicode and reserved URL characters", () => {
    expect(validateAzureBlobName("my file (1)+%#?.txt").ok).toBe(true);
    expect(validateAzureBlobName("vidéo 🎬.mp4").ok).toBe(true);
  });

  test("rejects an empty name", () => {
    expect(validateAzureBlobName("").ok).toBe(false);
  });

  test("rejects names longer than 1024 characters", () => {
    expect(validateAzureBlobName("a".repeat(1025)).ok).toBe(false);
    expect(validateAzureBlobName("a".repeat(1024)).ok).toBe(true);
  });

  test("rejects a trailing dot in a path segment", () => {
    expect(validateAzureBlobName("dir./file.txt").ok).toBe(false);
    expect(validateAzureBlobName("dir/file.txt.").ok).toBe(false);
  });

  test("rejects empty path segments", () => {
    expect(validateAzureBlobName("dir//file.txt").ok).toBe(false);
  });

  test("rejects backslashes", () => {
    expect(validateAzureBlobName("dir\\file.txt").ok).toBe(false);
  });

  test("rejects control characters", () => {
    expect(validateAzureBlobName("dir/\u0001file.txt").ok).toBe(false);
  });

  test("explains why", () => {
    const result = validateAzureBlobName("bad./name");
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("dot");
  });
});

describe("validateContainerName", () => {
  test("accepts a normal name", () => {
    expect(validateContainerName("my-container").ok).toBe(true);
  });

  test("rejects short and long names", () => {
    expect(validateContainerName("ab").ok).toBe(false);
    expect(validateContainerName("a".repeat(64)).ok).toBe(false);
  });

  test("rejects uppercase and underscores", () => {
    expect(validateContainerName("MyContainer").ok).toBe(false);
    expect(validateContainerName("my_container").ok).toBe(false);
  });

  test("rejects consecutive hyphens", () => {
    expect(validateContainerName("my--container").ok).toBe(false);
  });

  test("rejects leading or trailing hyphens", () => {
    expect(validateContainerName("-container").ok).toBe(false);
    expect(validateContainerName("container-").ok).toBe(false);
  });

  test("rejects IPv4 lookalikes", () => {
    expect(validateContainerName("192.168.0.1").ok).toBe(false);
  });
});

describe("redactUrl", () => {
  test("strips the query string", () => {
    const url =
      "https://s3.eu-central-1.s4.mega.io/bucket/key?X-Amz-Signature=deadbeef&X-Amz-Expires=3600";
    const redacted = redactUrl(url);
    expect(redacted).not.toContain("deadbeef");
    expect(redacted.startsWith("https://s3.eu-central-1.s4.mega.io/bucket/key")).toBe(true);
  });

  test("leaves URLs without a query alone", () => {
    expect(redactUrl("https://example.com/a")).toBe("https://example.com/a");
  });
});

describe("redactSecrets", () => {
  test("masks secret values", () => {
    expect(redactSecrets("key=supersecretvalue", ["supersecretvalue"])).toBe("key=[redacted]");
  });

  test("ignores short or missing secrets", () => {
    expect(redactSecrets("abc", ["ab", undefined])).toBe("abc");
  });
});

describe("guessContentType", () => {
  test("knows common media types", () => {
    expect(guessContentType("videos/clip.mp4")).toBe("video/mp4");
    expect(guessContentType("photo.JPEG")).toBe("image/jpeg");
    expect(guessContentType("notes.txt")).toBe("text/plain");
    expect(guessContentType("data.json")).toBe("application/json");
  });

  test("falls back to octet-stream", () => {
    expect(guessContentType("mystery.qqq")).toBe("application/octet-stream");
    expect(guessContentType("noextension")).toBe("application/octet-stream");
  });
});

describe("blobNameForKey", () => {
  test("returns the key unchanged without a prefix", () => {
    expect(blobNameForKey("a/b.txt")).toBe("a/b.txt");
  });

  test("prepends the prefix", () => {
    expect(blobNameForKey("a/b.txt", "backup")).toBe("backup/a/b.txt");
  });

  test("does not double the separator", () => {
    expect(blobNameForKey("a/b.txt", "backup/")).toBe("backup/a/b.txt");
  });
});

describe("normalizeScopePrefix", () => {
  test("adds a trailing slash", () => {
    expect(normalizeScopePrefix("backup")).toBe("backup/");
    expect(normalizeScopePrefix("backup/")).toBe("backup/");
    expect(normalizeScopePrefix(undefined)).toBe("");
  });
});
