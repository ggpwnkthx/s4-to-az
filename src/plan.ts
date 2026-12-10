/**
 * Diff / plan computation. Pure functions only - no I/O, no clock, no randomness.
 *
 * The sync state lives entirely in Azure blob metadata:
 *   s4etag        - the normalised ETag of the source object
 *   s4size        - the size of the source object in bytes
 *   s4lastmodified- the ISO timestamp of the source object
 *
 * There is no local state file, so the app is stateless and can be run from
 * any machine at any time.
 */

import { blobNameForKey, validateAzureBlobName } from "./encoding.ts";
import { normalizeEtag } from "./blocks.ts";

export const METADATA_ETAG = "s4etag";
export const METADATA_SIZE = "s4size";
export const METADATA_LAST_MODIFIED = "s4lastmodified";

export interface S4Object {
  key: string;
  size: number;
  etag: string;
  lastModified: string;
}

export interface AzureBlobInfo {
  name: string;
  size: number;
  metadata?: Record<string, string>;
  /** The access tier Azure reports for the blob ("Hot", "Cool", "Cold", "Archive"). */
  accessTier?: string;
}

/**
 * True when the destination blob sits in the Archive tier.
 *
 * Azure refuses to read, overwrite or re-tag an archived blob: it has to be
 * rehydrated to an online tier first (or deleted).
 */
export function isArchivedBlob(blob: AzureBlobInfo | undefined): boolean {
  return blob?.accessTier?.toLowerCase() === "archive";
}

export type DiffClass = "new" | "changed" | "adopt" | "unchanged";

export interface ClassifyOptions {
  /** Force a copy for blobs that carry no s4etag metadata. */
  recopyUnknown?: boolean;
}

/**
 * Classify a single source object against its (possibly missing) destination
 * blob.
 */
export function classify(
  source: S4Object,
  blob: AzureBlobInfo | undefined,
  options: ClassifyOptions = {},
): DiffClass {
  if (!blob) return "new";

  const recordedEtag = blob.metadata?.[METADATA_ETAG];
  if (recordedEtag === undefined || recordedEtag === "") {
    // Written by another tool (e.g. an earlier rclone run).
    if (blob.size !== source.size) return "changed";
    return options.recopyUnknown ? "changed" : "adopt";
  }

  if (blob.size !== source.size) return "changed";
  if (normalizeEtag(recordedEtag) !== normalizeEtag(source.etag)) return "changed";
  return "unchanged";
}

export interface InvalidName {
  key: string;
  reason: string;
}

export interface DiffPlan {
  /** Source objects with no destination blob. */
  added: S4Object[];
  /** Source objects whose destination blob has different content. */
  changed: S4Object[];
  /** Destination blobs that exist, match in size, but carry no sync metadata. */
  adopted: S4Object[];
  /**
   * Source objects whose destination blob is archived and has to be written
   * (it changed, or it needs its sync metadata). Azure rejects every write to
   * an archived blob, so these need a rehydration (or a delete) first.
   *
   * They are also listed in `changed` / `adopted`.
   */
  archived: S4Object[];
  /**
   * Source objects that are already in sync.
   *
   * Only the counters are kept: on a re-run of a bucket with millions of
   * objects, holding every unchanged object in memory would be wasteful.
   */
  unchanged: { count: number; bytes: number };
  /** Destination blobs with no matching source key. */
  extras: AzureBlobInfo[];
  /** Source keys that cannot be represented as an Azure blob name. */
  invalid: InvalidName[];
}

export interface DiffOptions extends ClassifyOptions {
  /** Destination prefix prepended to every key. */
  destPrefix?: string;
}

/**
 * Compute the full diff between the source listing and the destination listing.
 *
 * The destination listing is passed as a Map keyed by blob name; the source
 * listing is consumed as a (possibly async) stream, so the source side is
 * never materialised in memory.
 */
export async function diffPlan(
  sources: Iterable<S4Object> | AsyncIterable<S4Object>,
  destination: ReadonlyMap<string, AzureBlobInfo>,
  options: DiffOptions = {},
): Promise<DiffPlan> {
  const plan: DiffPlan = {
    added: [],
    changed: [],
    adopted: [],
    archived: [],
    unchanged: { count: 0, bytes: 0 },
    extras: [],
    invalid: [],
  };

  const matched = new Set<string>();

  for await (const source of sources) {
    const name = blobNameForKey(source.key, options.destPrefix);
    const validation = validateAzureBlobName(name);
    if (!validation.ok) {
      plan.invalid.push({ key: source.key, reason: validation.reason ?? "invalid blob name" });
      continue;
    }
    const blob = destination.get(name);
    if (blob) matched.add(name);
    const klass = classify(source, blob, options);
    if ((klass === "changed" || klass === "adopt") && isArchivedBlob(blob)) {
      plan.archived.push(source);
    }
    switch (klass) {
      case "new":
        plan.added.push(source);
        break;
      case "changed":
        plan.changed.push(source);
        break;
      case "adopt":
        plan.adopted.push(source);
        break;
      case "unchanged":
        plan.unchanged.count++;
        plan.unchanged.bytes += source.size;
        break;
    }
  }

  // Destination blobs that no source key maps to.
  for (const [name, blob] of destination) {
    if (!matched.has(name)) plan.extras.push(blob);
  }

  return plan;
}

export interface ClassStats {
  count: number;
  bytes: number;
}

export interface PlanSummary {
  new: ClassStats;
  changed: ClassStats;
  adopt: ClassStats;
  unchanged: ClassStats;
  extra: ClassStats;
  invalid: ClassStats;
  /** Destination blobs that are archived and need a write. */
  archived: ClassStats;
  totalSourceBytes: number;
  totalToCopyBytes: number;
  largest: Array<{ key: string; size: number }>;
}

function stats(items: Array<{ size: number }>): ClassStats {
  let bytes = 0;
  for (const item of items) bytes += item.size;
  return { count: items.length, bytes };
}

/**
 * Summarise a plan for the console output.
 */
export function summarizePlan(plan: DiffPlan, largestCount = 10): PlanSummary {
  const all = [...plan.added, ...plan.changed];
  all.sort((a, b) => b.size - a.size);

  const totalSourceBytes =
    stats(plan.added).bytes +
    stats(plan.changed).bytes +
    stats(plan.adopted).bytes +
    plan.unchanged.bytes;

  return {
    new: stats(plan.added),
    changed: stats(plan.changed),
    adopt: stats(plan.adopted),
    unchanged: plan.unchanged,
    extra: stats(plan.extras),
    invalid: { count: plan.invalid.length, bytes: 0 },
    archived: stats(plan.archived),
    totalSourceBytes,
    totalToCopyBytes: stats(plan.added).bytes + stats(plan.changed).bytes,
    largest: all.slice(0, largestCount).map((s) => ({ key: s.key, size: s.size })),
  };
}

/**
 * The metadata that this app writes on every blob it copies.
 */
export function syncMetadata(source: S4Object): Record<string, string> {
  return {
    [METADATA_ETAG]: normalizeEtag(source.etag),
    [METADATA_SIZE]: String(source.size),
    [METADATA_LAST_MODIFIED]: source.lastModified,
  };
}

/**
 * Check whether a destination blob is inside the scope we are allowed to
 * delete from. The scope is either empty (the whole container) or a prefix
 * that ends with "/".
 */
export function inDeletionScope(blobName: string, scope: string): boolean {
  if (!scope) return true;
  return blobName.startsWith(scope);
}
