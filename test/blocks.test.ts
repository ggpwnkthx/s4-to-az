import { describe, expect, test } from "bun:test";
import {
  BLOCK_INDEX_WIDTH,
  DEFAULT_BLOCK_SIZE,
  MAX_BLOCKS,
  MAX_BLOCK_SIZE,
  MIB,
  blockId,
  blockIdForEtag,
  computeBlockSize,
  etagHash,
  missingBlocks,
  normalizeEtag,
  planBlocks,
} from "../src/blocks.ts";

describe("etagHash", () => {
  test("is stable for the same etag", () => {
    expect(etagHash('"abc"')).toBe(etagHash("abc"));
  });

  test("is 8 characters long", () => {
    expect(etagHash("abc")).toHaveLength(8);
  });

  test("differs for different etags", () => {
    expect(etagHash("abc")).not.toBe(etagHash("abd"));
  });

  test("multipart etags hash differently from their prefix", () => {
    expect(etagHash("abc-3")).not.toBe(etagHash("abc"));
  });
});

describe("blockId", () => {
  test("is deterministic", () => {
    expect(blockId("deadbeef", 3)).toBe(blockId("deadbeef", 3));
  });

  test("is valid base64", () => {
    const id = blockId("deadbeef", 7);
    expect(id).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(id, "base64").toString("utf8")).toBe(
      `deadbeef-${String(7).padStart(BLOCK_INDEX_WIDTH, "0")}`,
    );
  });

  test("all ids have the same length", () => {
    const lengths = new Set(
      Array.from({ length: 1000 }, (_, index) => blockId("deadbeef", index).length),
    );
    expect(lengths.size).toBe(1);
  });

  test("changes with the source etag", () => {
    expect(blockIdForEtag("abc", 0)).not.toBe(blockIdForEtag("abd", 0));
  });
});

describe("computeBlockSize", () => {
  test("keeps the requested size for small objects", () => {
    expect(computeBlockSize(10 * MIB, DEFAULT_BLOCK_SIZE)).toBe(DEFAULT_BLOCK_SIZE);
  });

  test("grows so that no object needs more than 50,000 blocks", () => {
    const size = 60 * 1024 ** 4; // 60 TiB
    const blockSize = computeBlockSize(size, DEFAULT_BLOCK_SIZE);
    expect(Math.ceil(size / blockSize)).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test("grows for a very large object", () => {
    const size = 20 * 1024 ** 4; // 20 TiB
    const blockSize = computeBlockSize(size, DEFAULT_BLOCK_SIZE);
    expect(blockSize).toBeGreaterThan(DEFAULT_BLOCK_SIZE);
    expect(Math.ceil(size / blockSize)).toBeLessThanOrEqual(MAX_BLOCKS);
  });

  test("refuses objects that cannot fit into 50,000 blocks", () => {
    const size = 500 * 1024 ** 4; // 500 TiB - beyond what Azure can store
    expect(() => computeBlockSize(size, DEFAULT_BLOCK_SIZE)).toThrow();
  });

  test("never exceeds the Azure block limit", () => {
    const blockSize = computeBlockSize(1024 * 1024 * MIB, MAX_BLOCK_SIZE);
    expect(blockSize).toBeLessThanOrEqual(MAX_BLOCK_SIZE);
  });

  test("rejects a nonsensical request", () => {
    expect(() => computeBlockSize(100, 0)).toThrow();
  });
});

describe("planBlocks", () => {
  test("splits into fixed size blocks", () => {
    const blocks = planBlocks(10 * MIB, 4 * MIB);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]).toEqual({ index: 0, offset: 0, count: 4 * MIB });
    expect(blocks[1]).toEqual({ index: 1, offset: 4 * MIB, count: 4 * MIB });
  });

  test("the last block is partial", () => {
    const blocks = planBlocks(10 * MIB, 4 * MIB);
    expect(blocks[2]).toEqual({ index: 2, offset: 8 * MIB, count: 2 * MIB });
  });

  test("covers the whole object exactly once", () => {
    const size = 12_345_678;
    const blocks = planBlocks(size, 1_000_000);
    const covered = blocks.reduce((sum, block) => sum + block.count, 0);
    expect(covered).toBe(size);
    expect(blocks[blocks.length - 1]!.offset + blocks[blocks.length - 1]!.count).toBe(size);
  });

  test("an exact multiple has no partial block", () => {
    const blocks = planBlocks(4000, 1000);
    expect(blocks).toHaveLength(4);
    expect(blocks.every((block) => block.count === 1000)).toBe(true);
  });

  test("an empty object has no blocks", () => {
    expect(planBlocks(0, 1000)).toEqual([]);
  });

  test("refuses more than 50,000 blocks", () => {
    expect(() => planBlocks(MAX_BLOCKS * 1000 + 1, 1000)).toThrow();
  });
});

describe("missingBlocks", () => {
  test("reuses blocks that are already staged", () => {
    const blocks = planBlocks(4 * 1000, 1000);
    const ids = blocks.map((block) => blockIdForEtag("etag", block.index));
    const staged = new Set([ids[0]!, ids[2]!]);
    const todo = missingBlocks(blocks, ids, staged);
    expect(todo.map((item) => item.block.index)).toEqual([1, 3]);
  });

  test("staged blocks from another etag are not reused", () => {
    const blocks = planBlocks(4 * 1000, 1000);
    const ids = blocks.map((block) => blockIdForEtag("etag-new", block.index));
    const staged = new Set(blocks.map((block) => blockIdForEtag("etag-old", block.index)));
    const todo = missingBlocks(blocks, ids, staged);
    expect(todo).toHaveLength(4);
  });

  test("everything is missing when nothing is staged", () => {
    const blocks = planBlocks(2 * 1000, 1000);
    const ids = blocks.map((block) => blockIdForEtag("etag", block.index));
    expect(missingBlocks(blocks, ids, new Set())).toHaveLength(2);
  });
});

describe("normalizeEtag", () => {
  test("removes quotes and weak markers", () => {
    expect(normalizeEtag('W/"abc"')).toBe("abc");
  });
});
