import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "../src/log.ts";

const PRESIGNED =
  "https://s3.eu-central-1.s4.mega.io/bucket/video.mp4?X-Amz-Algorithm=AWS4-HMAC-SHA256" +
  "&X-Amz-Credential=AKIA%2F20240101%2Feu-central-1%2Fs3%2Faws4_request&X-Amz-Signature=deadbeef";

describe("Logger", () => {
  test("never writes a presigned URL with its signature", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-log-"));
    const file = join(dir, "run.ndjson");
    const logger = new Logger({ file, secrets: ["topsecret"] });

    logger.info("copy.attempt", { url: PRESIGNED });
    logger.error("copy.failed", {
      reason: `Put Blob From URL failed: ${PRESIGNED}`,
    });

    const contents = readFileSync(file, "utf8");
    expect(contents).not.toContain("X-Amz-Signature=deadbeef");
    expect(contents).not.toContain("deadbeef");
    expect(contents).toContain("copy.attempt");
  });

  test("masks secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-log-"));
    const file = join(dir, "run.ndjson");
    const logger = new Logger({ file, secrets: ["topsecret"] });
    logger.info("config", { note: "the key is topsecret" });
    const contents = readFileSync(file, "utf8");
    expect(contents).not.toContain("topsecret");
    expect(contents).toContain("[redacted]");
  });

  test("writes one JSON object per line", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-log-"));
    const file = join(dir, "run.ndjson");
    const logger = new Logger({ file });
    logger.info("one", { a: 1 });
    logger.warn("two", { b: 2 });
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!).event).toBe("one");
    expect(JSON.parse(lines[1]!).level).toBe("warn");
  });
});
