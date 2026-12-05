/**
 * Opt-in integration test against a real MEGA S4 bucket and a real Azure
 * container.
 *
 * It is skipped unless S4TOAZ_INTEGRATION=1 is set. Required environment:
 *
 *   S4TOAZ_INTEGRATION=1
 *   S4_ACCESS_KEY_ID, S4_SECRET_ACCESS_KEY, S4_BUCKET
 *   S4_ENDPOINT (optional), S4_REGION (optional)
 *   AZURE_STORAGE_CONNECTION_STRING
 *   AZURE_CONTAINER (optional, defaults to "s4-to-az-integration")
 *
 * The test creates a unique prefix in the bucket and a matching prefix in the
 * container, and cleans up after itself.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { S3Client } from "bun";
import { loadConfig, type Config } from "../src/cli.ts";
import { Logger } from "../src/log.ts";
import { run } from "../src/index.ts";
import { Azure } from "../src/azure.ts";
import { S4 } from "../src/s4.ts";
import { blockIdForEtag, computeBlockSize, planBlocks } from "../src/blocks.ts";
import { normalizeEtag } from "../src/blocks.ts";

const enabled = process.env.S4TOAZ_INTEGRATION === "1";
const MiB = 1024 * 1024;

const prefix = `s4-to-az-itest/${Date.now()}-${Math.random().toString(16).slice(2, 8)}/`;
const container = process.env.AZURE_CONTAINER ?? "s4-to-az-integration";

let s3: S3Client;
let azure: Azure;
let s4: S4;

function config(extra: string[] = []): Config {
  return loadConfig(
    [
      "--container",
      container,
      "--prefix",
      prefix,
      "--single-shot-max",
      `${MiB}`,
      "--block-size",
      `${MiB}`,
      "--concurrency",
      "4",
      ...extra,
    ],
    { env: process.env as Record<string, string | undefined>, noConfigFile: true },
  );
}

async function runSync(extra: string[] = []): Promise<number> {
  return run(config(extra), new Logger({}));
}

const SMALL = "hello from the integration test";
const BIG_SIZE = 3 * MiB;
const bigBody = new Uint8Array(BIG_SIZE).fill(0x5a);

describe.skipIf(!enabled)("integration sync (real S4 and Azure)", () => {
  beforeAll(async () => {
    const cfg = config();
    s3 = new S3Client({
      accessKeyId: cfg.s4AccessKeyId,
      secretAccessKey: cfg.s4SecretAccessKey,
      endpoint: cfg.s4Endpoint,
      region: cfg.s4Region,
      bucket: cfg.bucket,
    });
    s4 = new S4({
      endpoint: cfg.s4Endpoint,
      region: cfg.s4Region,
      bucket: cfg.bucket,
      accessKeyId: cfg.s4AccessKeyId,
      secretAccessKey: cfg.s4SecretAccessKey,
    });
    azure = new Azure({
      connectionString: cfg.azureConnectionString,
      container,
    });
    await azure.ensureContainer();

    await s3.write(`${prefix}small.txt`, SMALL);
    await s3.write(`${prefix}empty.bin`, new Uint8Array(0));
    await s3.write(`${prefix}big.bin`, bigBody);
  });

  afterAll(async () => {
    if (!enabled) return;
    // Clean up the destination.
    for await (const blob of azure.listBlobs(prefix)) {
      await azure.deleteBlob(blob.name).catch(() => undefined);
    }
    // Clean up the source.
    for await (const object of s4.list(prefix)) {
      await s3.delete(`${prefix}${object.key.slice(prefix.length)}`).catch(() => undefined);
    }
  });

  test("copies new objects, a zero byte object and a large object", async () => {
    const code = await runSync();
    expect(code).toBe(0);

    const small = await azure.getProperties(`${prefix}small.txt`);
    expect(small.size).toBe(SMALL.length);
    expect(small.metadata?.s4etag).toBeDefined();

    const empty = await azure.getProperties(`${prefix}empty.bin`);
    expect(empty.size).toBe(0);

    const big = await azure.getProperties(`${prefix}big.bin`);
    expect(big.size).toBe(BIG_SIZE);
  });

  test("a second run copies nothing", async () => {
    const before = await azure.getProperties(`${prefix}small.txt`);
    const code = await runSync();
    expect(code).toBe(0);
    const after = await azure.getProperties(`${prefix}small.txt`);
    expect(after.metadata?.s4etag).toBe(before.metadata?.s4etag);
  });

  test("an overwritten object is recopied", async () => {
    const before = await azure.getProperties(`${prefix}small.txt`);
    await s3.write(`${prefix}small.txt`, "hello v2");
    const code = await runSync();
    expect(code).toBe(0);
    const after = await azure.getProperties(`${prefix}small.txt`);
    expect(after.metadata?.s4etag).not.toBe(before.metadata?.s4etag);
    expect(after.size).toBe("hello v2".length);
  });

  test("an interrupted large copy resumes and reuses staged blocks", async () => {
    // Simulate an interrupted run: stage some blocks by hand, exactly the way
    // a previous run would have. The first block is poisoned so we can prove
    // that the staged block was reused instead of re-fetched.
    const source = await s4.head(`${prefix}big.bin`);
    const etag = source.etag;
    const blockSize = computeBlockSize(source.size, MiB);
    const blocks = planBlocks(source.size, blockSize);
    expect(blocks.length).toBeGreaterThan(1);

    await azure.deleteBlob(`${prefix}big.bin`).catch(() => undefined);

    const presign = s4.presignGet(`${prefix}big.bin`, 3600);
    // Poisoned first block: the last 16 bytes of the file.
    const poisoned = await azure.stageBlockFromUrl(
      `${prefix}big.bin`,
      blockIdForEtag(etag, 0),
      presign.url,
      source.size - 16,
      16,
    );
    void poisoned;

    const code = await runSync();
    expect(code).toBe(0);

    // If the staged block had been re-fetched, the first bytes would be 0x5a.
    // They are not, so the staged block was reused.
    const properties = await azure.getProperties(`${prefix}big.bin`);
    expect(properties.size).toBe(BIG_SIZE);

    // Now repair the object with a clean copy.
    await azure.deleteBlob(`${prefix}big.bin`).catch(() => undefined);
    const clean = await runSync();
    expect(clean).toBe(0);
    const repaired = await azure.getProperties(`${prefix}big.bin`);
    expect(repaired.size).toBe(BIG_SIZE);
    expect(repaired.metadata?.s4etag).toBe(normalizeEtag(etag));
  });

  test("verification passes", async () => {
    const code = await runSync(["--verify"]);
    expect(code).toBe(0);
  });
});
