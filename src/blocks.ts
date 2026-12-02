/**
 * Block planning and deterministic block IDs.
 *
 * All functions here are pure (no I/O) so they can be unit tested.
 *
 * Azure limits a block blob to 50,000 blocks and a single block to 4,000 MiB.
 * Block IDs must all have the same length and be valid base64, which is why
 * they are derived from a fixed-width "<hash>-<index>" string.
 */

import { createHash } from "node:crypto";

export const MAX_BLOCKS = 50_000;
export const MAX_BLOCK_SIZE = 4000 * 1024 * 1024; // 4,000 MiB
export const DEFAULT_BLOCK_SIZE = 256 * 1024 * 1024; // 256 MiB
export const MIB = 1024 * 1024;

/** Azure's hard limit for a single Put Blob From URL source (5,000 MiB). */
export const MAX_SINGLE_SHOT_SOURCE = 5000 * MIB;

export interface BlockPlan {
  index: number;
  offset: number;
  count: number;
}

/**
 * Normalise an ETag for comparison and hashing: strip the weak marker and the
 * surrounding quotes. Multipart ETags ("abc-3") are kept verbatim.
 */
export function normalizeEtag(etag: string): string {
  let value = etag.trim();
  if (value.startsWith("W/")) value = value.slice(2);
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    value = value.slice(1, -1);
  }
  return value;
}

/**
 * A short, stable, 8 character hash of an ETag. Used to namespace block IDs
 * so that a changed source produces a different set of block IDs and stale
 * staged blocks are never reused.
 */
export function etagHash(etag: string): string {
  return createHash("sha256").update(normalizeEtag(etag), "utf8").digest("hex").slice(0, 8);
}

/**
 * The number of characters used for the index part of a block ID. Must be wide
 * enough for MAX_BLOCKS (5 digits) - we use 6 for headroom.
 */
export const BLOCK_INDEX_WIDTH = 6;

/**
 * Build a deterministic, equal-length block ID.
 *
 * The raw ID is "<8 char hash>-<6 digit index>" (15 ASCII bytes), base64
 * encoded to 20 characters with no padding.
 */
export function blockId(hash: string, index: number): string {
  const raw = `${hash}-${String(index).padStart(BLOCK_INDEX_WIDTH, "0")}`;
  return Buffer.from(raw, "utf8").toString("base64");
}

/** Convenience wrapper: block ID for an ETag + index. */
export function blockIdForEtag(etag: string, index: number): string {
  return blockId(etagHash(etag), index);
}

/**
 * Compute the effective block size for an object.
 *
 * Starts from the requested size and grows it if the object would need more
 * than MAX_BLOCKS blocks. The result is always a whole number of MiB and never
 * exceeds MAX_BLOCK_SIZE.
 */
export function computeBlockSize(size: number, requested: number = DEFAULT_BLOCK_SIZE): number {
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error(`invalid block size: ${requested}`);
  }
  if (size <= 0) return requested;

  const needed = Math.ceil(size / MAX_BLOCKS);
  let blockSize = Math.max(requested, needed);
  // Round up to a whole MiB so block boundaries stay tidy.
  blockSize = Math.ceil(blockSize / MIB) * MIB;

  if (blockSize > MAX_BLOCK_SIZE) {
    throw new Error(
      `object of ${size} bytes needs blocks larger than the ${MAX_BLOCK_SIZE} byte Azure limit`,
    );
  }
  return blockSize;
}

/**
 * Split an object into fixed-size block ranges. The final block is partial
 * when the size is not a multiple of the block size.
 */
export function planBlocks(size: number, blockSize: number): BlockPlan[] {
  if (size <= 0) return [];
  if (blockSize <= 0) throw new Error(`invalid block size: ${blockSize}`);

  const blocks: BlockPlan[] = [];
  const count = Math.ceil(size / blockSize);
  if (count > MAX_BLOCKS) {
    throw new Error(
      `object of ${size} bytes needs ${count} blocks, more than the Azure limit of ${MAX_BLOCKS}`,
    );
  }
  for (let index = 0; index < count; index++) {
    const offset = index * blockSize;
    const length = Math.min(blockSize, size - offset);
    blocks.push({ index, offset, count: length });
  }
  return blocks;
}

/**
 * Return the subset of blocks that still need to be staged, given the set of
 * block IDs that are already staged (uncommitted) for the blob.
 */
export function missingBlocks(
  blocks: BlockPlan[],
  ids: string[],
  alreadyStaged: ReadonlySet<string>,
): Array<{ block: BlockPlan; id: string }> {
  const out: Array<{ block: BlockPlan; id: string }> = [];
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i]!;
    const id = ids[i]!;
    if (!alreadyStaged.has(id)) out.push({ block, id });
  }
  return out;
}
