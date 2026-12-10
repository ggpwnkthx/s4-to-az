#!/usr/bin/env bun
/**
 * s4-to-az - server-side incremental copy from MEGA S4 to Azure Blob Storage.
 *
 * The bytes never travel through this machine: Azure pulls every object
 * straight from S4 using presigned URLs.
 */

import { randomBytes } from "node:crypto";
import {
  ConfigError,
  commandHelpText,
  helpText,
  loadConfigDetailed,
  parseCommandLine,
  type CommandName,
  type Config,
  type ParsedCommand,
} from "./cli.ts";
import {
  ALL_PROFILES_COMMANDS,
  aggregateExitCode,
  argvForProfile,
  perProfileLogFile,
  resolveProfiles,
} from "./allprofiles.ts";
import {
  confirmDestructive,
  runCompletions,
  runDoctor,
  runExplain,
  runStatus,
} from "./commands.ts";
import { runInit } from "./init.ts";
import { writeRunState } from "./state.ts";
import { Azure, AzureError, isArchivedBlobError } from "./azure.ts";
import { S4, type PayloadHash } from "./s4.ts";
import { EMPTY_PAYLOAD_SHA256, UNSIGNED_PAYLOAD } from "./sigv4.ts";
import {
  blockId,
  computeBlockSize,
  etagHash,
  missingBlocks,
  normalizeEtag,
  planBlocks,
  type BlockPlan,
} from "./blocks.ts";
import {
  blobNameForKey,
  guessContentType,
  normalizeScopePrefix,
  redactUrls,
} from "./encoding.ts";
import { Logger } from "./log.ts";
import {
  diffPlan,
  inDeletionScope,
  summarizePlan,
  syncMetadata,
  type AzureBlobInfo,
  type DiffPlan,
  type S4Object,
} from "./plan.ts";
import { Progress, formatBytes, formatDuration } from "./progress.ts";
import {
  Semaphore,
  buildJobOrder,
  errorCodeOf,
  isTransientError,
  objectRetryDelay,
  statusCodeOf,
  transientReason,
  withRetry,
  type RetryOptions,
} from "./scheduler.ts";

export const EXIT_SUCCESS = 0;
export const EXIT_FAILURES = 1;
export const EXIT_CONFIG = 2;
export const EXIT_VERIFY = 3;

const VERSION = "0.1.0";

/** Raised when the run was interrupted while an object was being copied. */
class AbortError extends Error {
  constructor(message = "interrupted") {
    super(message);
    this.name = "AbortError";
  }
}

/** Raised when the source object changed while we were copying it. */
class SourceChangedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SourceChangedError";
  }
}

/**
 * True once SIGINT/SIGTERM was received.
 *
 * A "--all-profiles" run uses it to stop after the profile that was
 * interrupted instead of starting the next one.
 */
let interrupted = false;

interface PresignEntry {
  url: string;
  expiresAt: number;
}

/**
 * The destination scope this run is allowed to touch.
 *
 * It is the destination prefix plus the source prefix, so that syncing a
 * subtree never sees (or deletes) blobs outside of it.
 */
export function scopePrefix(config: Config): string {
  return `${normalizeScopePrefix(config.destPrefix)}${config.prefix ?? ""}`;
}

export type RunMode = "sync" | "plan" | "verify";

export interface RunOptions {
  /** What the run should do. */
  mode?: RunMode;
  /** Assume "yes" for confirmations. */
  yes?: boolean;
  /** Machine readable output. */
  output?: "text" | "json";
  /** Show the progress line. */
  progress?: boolean;
  /** Print less. */
  quiet?: boolean;
  /** The profile that was used (for the run state). */
  profile?: string;
  /** Write the per-profile run state instead of the global one. */
  scopedState?: boolean;
}

/**
 * Run one bucket/container pair.
 *
 * The signal handlers are registered for the duration of this run only, so
 * that a "--all-profiles" loop does not accumulate one handler per profile.
 */
export async function run(
  config: Config,
  logger: Logger,
  options: RunOptions = {},
): Promise<number> {
  const registered: Array<{ signal: NodeJS.Signals; handler: () => void }> = [];
  const register = (signal: NodeJS.Signals, handler: () => void): void => {
    process.on(signal, handler);
    registered.push({ signal, handler });
  };
  try {
    return await executeRun(config, logger, options, register);
  } finally {
    for (const { signal, handler } of registered) process.off(signal, handler);
  }
}

async function executeRun(
  config: Config,
  logger: Logger,
  options: RunOptions,
  register: (signal: NodeJS.Signals, handler: () => void) => void,
): Promise<number> {
  const mode = options.mode ?? "sync";
  const verifyOnly = mode === "verify";
  const dryRun = mode === "plan" || config.dryRun;
  const output = options.output ?? config.output;

  // In JSON mode stdout carries the machine readable document only.
  const say = (text: string): void => {
    if (output === "json") process.stderr.write(text);
    else process.stdout.write(text);
  };
  const startedAt = Date.now();
  const isTTY = Boolean(process.stdout.isTTY);

  const s4 = new S4({
    endpoint: config.s4Endpoint,
    region: config.s4Region,
    bucket: config.bucket,
    accessKeyId: config.s4AccessKeyId,
    secretAccessKey: config.s4SecretAccessKey,
    style: config.s4Style,
  });
  const azure = new Azure({
    connectionString: config.azureConnectionString,
    container: config.container,
  });

  // ---------------------------------------------------------------- preflight
  say("Preflight...\n");
  try {
    const page = await s4.listPage(config.prefix, 1);
    logger.info("preflight.s4_ok", {
      bucket: config.bucket,
      endpoint: config.s4Endpoint,
      sampleCount: page.length,
    });
  } catch (error) {
    const message = `cannot list bucket "${config.bucket}" at ${config.s4Endpoint}: ${describe(error)}`;
    logger.error("preflight.s4_failed", { error: message });
    process.stderr.write(`Error: ${message}\n`);
    return EXIT_CONFIG;
  }

  try {
    if (config.dryRun) {
      // A dry run must not change anything, so only check that the container
      // is reachable instead of creating it.
      const exists = await azure.containerExists();
      if (!exists) {
        const message = `container "${config.container}" does not exist (a dry run does not create it)`;
        logger.error("preflight.azure_failed", { error: message });
        process.stderr.write(`Error: ${message}\n`);
        return EXIT_CONFIG;
      }
      logger.info("preflight.azure_ok", {
        container: config.container,
        account: azure.accountName,
        created: false,
      });
    } else {
      const created = await azure.ensureContainer();
      logger.info("preflight.azure_ok", {
        container: config.container,
        account: azure.accountName,
        created,
      });
    }
  } catch (error) {
    const message = `cannot access Azure container "${config.container}": ${describe(error)}`;
    logger.error("preflight.azure_failed", { error: message });
    process.stderr.write(`Error: ${message}\n`);
    return EXIT_CONFIG;
  }

  let presignPayloadHash: PayloadHash = UNSIGNED_PAYLOAD;
  try {
    const probe = await selfTest(s4, azure, config, logger, !verifyOnly);
    if (probe) presignPayloadHash = probe.payloadHash;
  } catch (error) {
    const message = `preflight self-test failed: ${describe(error)}`;
    logger.error("preflight.selftest_failed", { error: message });
    process.stderr.write(`Error: ${message}\n`);
    return EXIT_CONFIG;
  }

  // ------------------------------------------------------------------ listing
  say("Listing source and destination...\n");
  const destination = new Map<string, AzureBlobInfo>();
  let destinationCount = 0;
  for await (const blob of azure.listBlobs(scopePrefix(config))) {
    destination.set(blob.name, blob);
    destinationCount++;
    if (destinationCount % 50_000 === 0) {
      logger.info("listing.progress", {
        side: "azure",
        count: destinationCount,
        heapUsedMb: heapUsedMb(),
      });
    }
  }

  // The source listing is streamed straight into the diff, so it is never
  // materialised in memory.
  let sourceCount = 0;
  async function* sourceObjects(): AsyncGenerator<S4Object> {
    for await (const object of s4.list(config.prefix)) {
      if (object.key.endsWith("/") && object.size === 0) {
        // Zero byte "folder marker" - Azure has no equivalent, skip it.
        continue;
      }
      sourceCount++;
      if (sourceCount % 50_000 === 0) {
        logger.info("listing.progress", {
          side: "s4",
          count: sourceCount,
          heapUsedMb: heapUsedMb(),
        });
      }
      yield object;
    }
  }

  // ---------------------------------------------------------------- diff/plan
  const plan = await diffPlan(sourceObjects(), destination, {
    destPrefix: config.destPrefix,
    recopyUnknown: config.recopyUnknown,
  });

  logger.info("listing.done", {
    sourceCount,
    destinationCount,
    heapUsedMb: heapUsedMb(),
  });
  // Destination blobs that sit in the Archive tier: Azure refuses to write to
  // them, so they need a rehydration (or a delete) before they can be synced.
  const archivedNames = new Set(
    plan.archived.map((source) => blobNameForKey(source.key, config.destPrefix)),
  );
  say(
    `  source objects: ${sourceCount}, destination blobs: ${destinationCount}, ` +
      `heap ~${heapUsedMb().toFixed(0)} MB\n`,
  );
  const summary = summarizePlan(plan);
  if (output !== "json" && !verifyOnly) printPlanSummary(summary, plan, config);
  if (dryRun) {
    await writePlan(plan, config, logger, output);
    if (output !== "json") say("\nDry run: nothing was changed.\n");
    return EXIT_SUCCESS;
  }

  // -------------------------------------------------------------------- copy
  const semaphore = new Semaphore(config.concurrency);
  const retryOptions: RetryOptions = {
    attempts: config.maxAttempts,
    baseDelayMs: 500,
    maxDelayMs: 60_000,
    factor: 2,
    jitterRatio: 0.25,
  };
  // The backoff for a whole object that is tried again after a transient
  // failure. It starts higher than the per-request backoff, because a failed
  // object usually means the service as a whole is unhappy.
  const objectRetryOptions: RetryOptions = {
    attempts: config.maxObjectRetries + 1,
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
    factor: 2,
    jitterRatio: 0.25,
  };

  const presigns = new Map<string, PresignEntry>();
  // Most S4 implementations want the SHA-256 of the (empty) request body.
  // A few want the URL to state "UNSIGNED-PAYLOAD" instead, so we alternate
  // when the source cannot be read.
  const getPresign = (key: string): PresignEntry => {
    const cached = presigns.get(key);
    if (cached && cached.expiresAt - Date.now() > 10 * 60 * 1000) return cached;
    const fresh = s4.presignGet(key, config.presignExpirySeconds, presignPayloadHash);
    const entry = { url: fresh.url, expiresAt: fresh.expiresAt };
    presigns.set(key, entry);
    return entry;
  };
  const invalidatePresign = (key: string): void => {
    presigns.delete(key);
    // Try the other payload hash next time: some servers only accept one of
    // the two forms for a presigned URL.
    presignPayloadHash =
      presignPayloadHash === UNSIGNED_PAYLOAD ? EMPTY_PAYLOAD_SHA256 : UNSIGNED_PAYLOAD;
    logger.warn("copy.presign_hash_changed", { payloadHash: presignPayloadHash });
  };

  const progress = new Progress({
    totalObjects: plan.added.length + plan.changed.length,
    totalBytes: summary.totalToCopyBytes,
    isTTY,
    inFlightProvider: () => semaphore.inFlight,
  });
  progress.start();

  // Keys that Azure would reject can never be synced: report them as
  // failures so they are not silently dropped.
  const failures: Array<{ key: string; reason: string }> = plan.invalid.map((item) => ({
    key: item.key,
    reason: `cannot be copied: ${item.reason}`,
  }));
  let copiedNew = 0;
  let copiedChanged = 0;
  let adopted = 0;
  let deleted = 0;
  /** Objects that wait for an archived destination blob to be rehydrated. */
  const awaitingRehydration: Array<{ key: string; reason: string }> = [];
  let bytesCompleted = 0;
  let aborted = false;
  const abortedRef = { aborted: false };
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  /** Wakes up idle workers so they notice an interrupt. */
  let wakeWorkers: (() => void) | undefined;

  /** How long we wait for in-flight Azure calls after an interrupt. */
  const shutdownTimeoutMs = 30_000;

  let verifyMismatches = 0;

  const renderSummary = (): void => {
    const elapsed = Date.now() - startedAt;
    if (verifyOnly) {
      process.stdout.write(
        [
          "",
          "Summary",
          "-------",
          `  checked:          ${plan.unchanged.count + plan.added.length + plan.changed.length} objects`,
          `  mismatches:       ${verifyMismatches}`,
          `  elapsed:          ${formatDuration(elapsed)}`,
          "",
        ].join("\n"),
      );
      return;
    }
    process.stdout.write(
      progress.summary({
        copiedNew,
        copiedChanged,
        adopted,
        skipped: plan.unchanged.count,
        deleted,
        bytes: bytesCompleted,
        elapsedMs: elapsed,
        failed: failures.length,
        pending: awaitingRehydration.length,
      }),
    );

    if (awaitingRehydration.length > 0) {
      process.stdout.write(`\nPending rehydration (${awaitingRehydration.length}):\n`);
      for (const item of awaitingRehydration.slice(0, 100)) {
        process.stdout.write(`  ${item.key}: ${item.reason}\n`);
      }
      if (awaitingRehydration.length > 100) {
        process.stdout.write(
          `  ... and ${awaitingRehydration.length - 100} more (see the log file)\n`,
        );
      }
    }

    if (failures.length > 0) {
      process.stdout.write(`\nFailed keys (${failures.length}):\n`);
      for (const failure of failures.slice(0, 100)) {
        process.stdout.write(`  ${failure.key}: ${failure.reason}\n`);
      }
      if (failures.length > 100) {
        process.stdout.write(`  ... and ${failures.length - 100} more (see the log file)\n`);
      }
    }
  };

  const onSignal = () => {
    if (aborted) return;
    aborted = true;
    interrupted = true;
    abortedRef.aborted = true;
    process.stdout.write(
      "\nInterrupted: no new work is scheduled, in-flight requests are given " +
        `${shutdownTimeoutMs / 1000} seconds to finish...\n`,
    );
    logger.warn("run.interrupted", { shutdownTimeoutMs });
    wakeWorkers?.();
    watchdog = setTimeout(() => {
      process.stderr.write(
        "\nTimed out waiting for in-flight Azure requests. " +
          "Uncommitted blocks stay in Azure, so a re-run resumes where this stopped.\n",
      );
      renderSummary();
      process.exit(EXIT_FAILURES);
    }, shutdownTimeoutMs);
    watchdog.unref?.();
  };
  register("SIGINT", onSignal);
  register("SIGTERM", onSignal);

  interface CopyJob {
    source: S4Object;
    kind: "new" | "changed";
    requeues: number;
    /** How often this object was retried after a transient failure. */
    retries: number;
    /** Bytes of this object that are already counted in the progress. */
    countedBytes: number;
    /** Copy without the x-ms-source-if-match condition (last resort). */
    skipSourceCondition?: boolean;
    /** The destination blob is in the Archive tier and cannot be written. */
    archived?: boolean;
  }

  const jobs: CopyJob[] = [
    ...plan.added.map((source) => ({
      source,
      kind: "new" as const,
      requeues: 0,
      retries: 0,
      countedBytes: 0,
    })),
    ...plan.changed.map((source) => ({
      source,
      kind: "changed" as const,
      requeues: 0,
      retries: 0,
      countedBytes: 0,
      archived: archivedNames.has(blobNameForKey(source.key, config.destPrefix)),
    })),
  ];
  const ordered = buildJobOrder(jobs, { largeThreshold: config.singleShotMax }, (job) => job.source.size);

  // A simple FIFO work queue. Requeued objects are appended at the end.
  const queue: CopyJob[] = [...ordered];
  let cursor = 0;
  let pending = 0;
  let closed = false;
  /** Objects that failed transiently and wait for their next attempt. */
  const delayed: Array<{ job: CopyJob; readyAt: number }> = [];
  const waiters = new Set<() => void>();
  const notify = (): void => {
    for (const waiter of [...waiters]) waiter();
  };
  wakeWorkers = notify;

  /**
   * Wait for new work, for a scheduled retry, or for the run to be aborted.
   *
   * `timeoutMs` is the time until the next retry comes due; without it the
   * wait ends when `notify` is called.
   */
  const waitForWork = (timeoutMs: number | undefined): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        waiters.delete(finish);
        resolve();
      };
      timer = timeoutMs === undefined ? undefined : setTimeout(finish, timeoutMs);
      waiters.add(finish);
    });

  /**
   * Put an object back into the queue, to be tried again after `delayMs`.
   *
   * The list stays sorted by due time, so the first entry is always the next
   * one to be tried.
   */
  const scheduleRetry = (job: CopyJob, delayMs: number): void => {
    const readyAt = Date.now() + delayMs;
    let index = delayed.length;
    while (index > 0 && delayed[index - 1]!.readyAt > readyAt) index--;
    delayed.splice(index, 0, { job, readyAt });
    notify();
  };

  const nextJob = async (): Promise<CopyJob | undefined> => {
    for (;;) {
      if (aborted || closed) return undefined;
      const now = Date.now();
      // A retry that is due comes first.
      const due = delayed[0];
      if (due && due.readyAt <= now) {
        delayed.shift();
        pending++;
        return due.job;
      }
      if (cursor < queue.length) {
        const job = queue[cursor]!;
        cursor++;
        pending++;
        return job;
      }
      if (pending === 0 && delayed.length === 0) {
        // Nobody is working on anything and no retry is scheduled, so no more
        // work will ever appear.
        closed = true;
        notify();
        return undefined;
      }
      // Wait for the next retry to come due, or for new work to arrive.
      const waitMs = due ? Math.max(0, due.readyAt - now) : undefined;
      await waitForWork(waitMs);
    }
  };

  /**
   * Deal with a destination blob that is in the Archive tier.
   *
   * Azure rejects every write to an archived blob (Put Blob From URL, Put
   * Block From URL, Put Block List and Set Blob Metadata), so the blob has to
   * be rehydrated to an online tier first - which takes hours - or deleted.
   *
   * Returns true when the write may go ahead.
   */
  const prepareArchivedDestination = async (
    source: S4Object,
    blobName: string,
    intent: "copy" | "adopt",
  ): Promise<boolean> => {
    const policy = config.archivedBlobs;

    // An adopted blob already matches the source, so deleting it would throw
    // away good data: "delete" only applies to a blob that is replaced anyway.
    if (policy === "delete" && intent === "copy") {
      await semaphore.run(() =>
        withRetry(() => azure.deleteBlob(blobName), retryOptions, {
          onRetry: () => progress.retry(),
        }),
      );
      logger.warn("archived.deleted", { key: source.key, blob: blobName });
      return true;
    }

    if (policy === "skip") {
      const reason = "the destination blob is in the Archive tier (--archived-blobs=skip)";
      failures.push({ key: source.key, reason });
      progress.objectFailed();
      logger.error("archived.skipped", { key: source.key, blob: blobName, intent });
      return false;
    }

    const reason =
      `the destination blob is in the Archive tier; rehydration to Hot was requested ` +
      `(${config.rehydratePriority} priority, it can take hours) - re-run sync once it has finished`;
    try {
      await semaphore.run(() =>
        withRetry(
          () => azure.setAccessTier(blobName, "Hot", config.rehydratePriority),
          retryOptions,
          { onRetry: () => progress.retry() },
        ),
      );
      logger.info("archived.rehydrate_requested", {
        key: source.key,
        blob: blobName,
        priority: config.rehydratePriority,
        intent,
      });
    } catch (error) {
      // A rehydration that is already running answers with 409: that is not a
      // failure, the blob simply is not writable yet.
      if (statusCodeOf(error) !== 409) {
        const failure = `cannot start the rehydration of the archived blob: ${describe(error)}`;
        failures.push({ key: source.key, reason: failure });
        progress.objectFailed();
        logger.error("archived.rehydrate_failed", {
          key: source.key,
          blob: blobName,
          reason: describe(error),
        });
        return false;
      }
      logger.info("archived.rehydrate_in_progress", { key: source.key, blob: blobName });
    }
    awaitingRehydration.push({ key: source.key, reason });
    progress.objectDeferred();
    return false;
  };

  const copyOne = async (job: CopyJob): Promise<void> => {
    const { source } = job;
    const blobName = blobNameForKey(source.key, config.destPrefix);
    const metadata = syncMetadata(source);
    const contentType = guessContentType(source.key);
    // Bytes are counted as they move, but never more than the object is big:
    // a retried object must not inflate the progress.
    const countBytes = (bytes: number): void => {
      const room = source.size - job.countedBytes;
      if (room <= 0) return;
      const counted = Math.min(room, bytes);
      job.countedBytes += counted;
      progress.addBytes(counted);
    };

    try {
      if (job.archived) {
        const proceed = await prepareArchivedDestination(source, blobName, "copy");
        if (!proceed) return;
      }
      if (source.size === 0) {
        await semaphore.run(() =>
          withRetry(
            () => azure.putEmptyBlob(blobName, { metadata, tier: config.tier, contentType }),
            retryOptions,
            { onRetry: () => progress.retry() },
          ),
        );
      } else if (source.size <= config.singleShotMax) {
        await copySmall(azure, semaphore, config, progress, logger, {
          source,
          blobName,
          metadata,
          contentType,
          getPresign,
          invalidatePresign,
          retryOptions,
          skipSourceCondition: job.skipSourceCondition === true,
          abortedRef,
          countBytes,
        });
      } else {
        await copyLarge(s4, azure, semaphore, config, progress, logger, {
          source,
          blobName,
          metadata,
          contentType,
          getPresign,
          invalidatePresign,
          retryOptions,
          abortedRef,
          countBytes,
        });
      }

      // Verify the size that Azure actually stored. A throttled or busy Azure
      // must not fail the object, so the read is retried on its own.
      const properties = await semaphore.run(() =>
        withRetry(() => azure.getProperties(blobName), retryOptions, {
          onRetry: () => progress.retry(),
        }),
      );
      if (properties.size !== source.size) {
        throw new Error(
          `size mismatch after copy: expected ${source.size} bytes, Azure reports ${properties.size}`,
        );
      }

      bytesCompleted += source.size;
      progress.objectDone();
      if (job.kind === "new") copiedNew++;
      else copiedChanged++;
      logger.info("copy.ok", {
        key: source.key,
        blob: blobName,
        size: source.size,
        kind: job.kind,
      });
    } catch (error) {
      if (error instanceof AbortError) {
        logger.info("copy.aborted", { key: source.key, blob: blobName });
        return;
      }
      if (error instanceof SourceChangedError) {
        // Re-check the source: it may have been overwritten mid-copy.
        let current: S4Object | undefined;
        try {
          const head = await s4.head(source.key);
          current = {
            key: source.key,
            size: head.size,
            etag: head.etag,
            lastModified: head.lastModified,
          };
        } catch {
          current = undefined;
        }
        if (job.requeues >= 5) {
          failures.push({
            key: source.key,
            reason: "source kept changing during the copy (5 requeues exhausted)",
          });
          progress.objectFailed();
          logger.error("copy.failed", { key: source.key, reason: "source kept changing" });
          return;
        }
        if (current && normalizeEtag(current.etag) !== normalizeEtag(source.etag)) {
          logger.warn("copy.requeue", {
            key: source.key,
            reason: "source changed during copy",
            previousEtag: normalizeEtag(source.etag),
            currentEtag: normalizeEtag(current.etag),
          });
          queue.push({
            source: current,
            kind: job.kind,
            requeues: job.requeues + 1,
            retries: job.retries,
            // The source is different content, so the bytes counted for the
            // old attempt do not belong to this object any more.
            countedBytes: 0,
          });
          notify();
          return;
        }
        // The source did not actually change: Azure refused the copy for
        // another reason (a stale condition, for example). Try again without
        // the source condition.
        logger.warn("copy.requeue", {
          key: source.key,
          reason: "source condition rejected, retrying without it",
        });
        queue.push({
          source,
          kind: job.kind,
          requeues: job.requeues + 1,
          retries: job.retries,
          countedBytes: job.countedBytes,
          skipSourceCondition: true,
        });
        notify();
        return;
      }

      // The blob was archived between the listing and the copy: deal with it
      // the same way as a blob that was archived when we listed it.
      if (!job.archived && isArchivedBlobError(error)) {
        logger.warn("copy.requeue", {
          key: source.key,
          blob: blobName,
          reason: "the destination blob is in the Archive tier",
        });
        queue.push({ ...job, archived: true });
        notify();
        return;
      }

      // A transient failure (throttling, a busy server, a dropped
      // connection) may well succeed a moment later, so the whole object is
      // tried again after a backoff. A permanent failure (a bad name, a
      // missing source, a rejected condition) is not worth retrying.
      if (isTransientError(error) && job.retries < config.maxObjectRetries) {
        const attempt = job.retries + 1;
        const delay = objectRetryDelay(attempt, error, objectRetryOptions);
        logger.warn("copy.retry", {
          key: source.key,
          blob: blobName,
          attempt,
          maxAttempts: config.maxObjectRetries,
          delayMs: delay,
          reason: describe(error),
          transient: transientReason(error),
        });
        progress.retry();
        scheduleRetry({ ...job, retries: attempt }, delay);
        return;
      }

      const reason = describe(error);
      failures.push({ key: source.key, reason });
      progress.objectFailed();
      logger.error("copy.failed", { key: source.key, blob: blobName, reason });
    }
  };

  // Worker pool. The global semaphore bounds the actual Azure requests.
  const worker = async (): Promise<void> => {
    for (;;) {
      const job = await nextJob();
      if (!job) return;
      try {
        await copyOne(job);
      } finally {
        pending--;
        notify();
      }
    }
  };
  const workerCount = Math.max(1, Math.min(config.concurrency, ordered.length || 1));
  if (!verifyOnly) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }
  if (watchdog) {
    clearTimeout(watchdog);
    watchdog = undefined;
  }

  // ---------------------------------------------------------------- adopt
  if (!dryRun && !verifyOnly && plan.adopted.length > 0) {
    for (const source of plan.adopted) {
      const blobName = blobNameForKey(source.key, config.destPrefix);
      try {
        if (archivedNames.has(blobName)) {
          // Set Blob Metadata is not permitted on an archived blob either.
          const proceed = await prepareArchivedDestination(source, blobName, "adopt");
          if (!proceed) continue;
        }
        await semaphore.run(() =>
          withRetry(
            () => azure.setMetadata(blobName, syncMetadata(source)),
            retryOptions,
            { onRetry: () => progress.retry() },
          ),
        );
        adopted++;
        logger.info("adopt.ok", { key: source.key, blob: blobName });
      } catch (error) {
        const reason = describe(error);
        failures.push({ key: source.key, reason: `adopt failed: ${reason}` });
        progress.objectFailed();
        logger.error("adopt.failed", { key: source.key, reason });
      }
    }
  }

  progress.stop();

  // -------------------------------------------------------------- deletions
  if (config.delete) {
    const scope = scopePrefix(config);
    const inScope = [...destination.values()].filter((blob) =>
      inDeletionScope(blob.name, scope),
    );
    const extrasToDelete = plan.extras.filter((blob) => inDeletionScope(blob.name, scope));
    const percent = inScope.length > 0 ? (extrasToDelete.length / inScope.length) * 100 : 0;

    if (extrasToDelete.length > 0 && percent > config.maxDeletePercent) {
      const message =
        `refusing to delete ${extrasToDelete.length} destination blob(s): ` +
        `${percent.toFixed(2)}% of the destination exceeds --max-delete-percent=${config.maxDeletePercent}. ` +
        `Re-run with a higher --max-delete-percent if this is intentional.`;
      process.stderr.write(`Error: ${message}\n`);
      logger.error("delete.aborted", {
        count: extrasToDelete.length,
        percent,
        limit: config.maxDeletePercent,
      });
      failures.push({ key: "(deletions)", reason: message });
    } else {
      const confirmed = await confirmDestructive(
        `About to delete ${extrasToDelete.length} destination blob(s) (${formatBytes(
          extrasToDelete.reduce((sum, blob) => sum + blob.size, 0),
        )}) that have no source object.`,
        [
          ...extrasToDelete.slice(0, 10).map((blob) => blob.name),
          ...(extrasToDelete.length > 10 ? [`... and ${extrasToDelete.length - 10} more`] : []),
        ],
        options.yes ?? config.yes,
        Boolean(process.stdin.isTTY),
      );
      if (!confirmed) {
        const message = "deletion cancelled";
        process.stderr.write(`Error: ${message}\n`);
        failures.push({ key: "(deletions)", reason: message });
      }
      for (const blob of extrasToDelete) {
        if (!confirmed) break;
        try {
          await semaphore.run(() =>
            withRetry(() => azure.deleteBlob(blob.name), retryOptions, {
              onRetry: () => progress.retry(),
            }),
          );
          deleted++;
          logger.info("delete.ok", { blob: blob.name });
        } catch (error) {
          const reason = describe(error);
          failures.push({ key: blob.name, reason: `delete failed: ${reason}` });
          logger.error("delete.failed", { blob: blob.name, reason });
        }
      }
    }
  }

  // ----------------------------------------------------------------- verify
  if (config.verify || verifyOnly) {
    if (output !== "json") say("Verifying...\n");
    const verified = await verifyRun(s4, azure, config, logger);
    verifyMismatches = verified.mismatches;
    if (output === "json") {
      process.stdout.write(`${JSON.stringify({ mismatches: verified.details }, null, 2)}\n`);
    } else if (verifyMismatches > 0) {
      process.stderr.write(
        `Verification found ${verifyMismatches} mismatch(es); see the log for details.\n`,
      );
    } else {
      say("Verification passed: both sides match.\n");
    }
  }

  // ---------------------------------------------------------------- summary
  const elapsed = Date.now() - startedAt;
  renderSummary();

  logger.info("run.summary", {
    copiedNew,
    copiedChanged,
    adopted,
    skipped: plan.unchanged.count,
    deleted,
    failed: failures.length,
    pendingRehydration: awaitingRehydration.length,
    elapsedMs: elapsed,
    verifyMismatches,
    interrupted: aborted,
  });

  const exitCode = ((): number => {
    if (verifyMismatches > 0) return EXIT_VERIFY;
    if (failures.length > 0) return EXIT_FAILURES;
    // Objects that wait for a rehydration are not synced yet either.
    if (awaitingRehydration.length > 0) return EXIT_FAILURES;
    // An interrupted run is not a successful run.
    if (aborted) return EXIT_FAILURES;
    return EXIT_SUCCESS;
  })();

  // Telemetry only: the sync state itself lives in the blob metadata.
  writeRunState(
    {
      ts: new Date().toISOString(),
      command: mode,
      bucket: config.bucket,
      container: config.container,
      copiedNew,
      copiedChanged,
      adopted,
      skipped: plan.unchanged.count,
      deleted,
      failed: failures.length,
      pendingRehydration: awaitingRehydration.length,
      bytes: bytesCompleted,
      elapsedMs: elapsed,
      exitCode,
      failedKeys: failures.slice(0, 50),
      ...(options.profile ? { profile: options.profile } : {}),
    },
    process.env,
    { scoped: options.scopedState === true },
  );

  return exitCode;
}

// --------------------------------------------------------------------- helpers

interface CopyContext {
  source: S4Object;
  blobName: string;
  metadata: Record<string, string>;
  contentType: string;
  getPresign: (key: string) => PresignEntry;
  invalidatePresign: (key: string) => void;
  retryOptions: RetryOptions;
  skipSourceCondition?: boolean;
  abortedRef: { aborted: boolean };
  /** Report bytes that have moved, so a retry cannot count them twice. */
  countBytes: (bytes: number) => void;
}

/**
 * Copy an object that fits in a single Put Blob From URL request.
 */
async function copySmall(
  azure: Azure,
  semaphore: Semaphore,
  config: Config,
  progress: Progress,
  logger: Logger,
  context: CopyContext,
): Promise<void> {
  const { source, blobName, metadata, contentType, getPresign, invalidatePresign, retryOptions } =
    context;

  let attempt = 0;
  let useSourceCondition = context.skipSourceCondition !== true;
  let lastError: unknown;

  while (attempt < config.maxAttempts) {
    attempt++;
    const presign = getPresign(source.key);
    try {
      await semaphore.run(() =>
        withRetry(
          () =>
            azure.putBlobFromUrl(blobName, presign.url, source.size, {
              metadata,
              tier: config.tier,
              contentType,
              sourceIfMatch: useSourceCondition ? normalizeEtag(source.etag) : undefined,
            }),
          retryOptions,
          {
            onRetry: () => progress.retry(),
            onAttempt: () => {
              logger.debug("copy.attempt", {
                key: source.key,
                blob: blobName,
                attempt,
              });
            },
          },
        ),
      );
      context.countBytes(source.size);
      return;
    } catch (error) {
      lastError = error;
      if (isSourceUnreadable(error)) {
        // Azure could not read the source (expired or rejected URL): refresh it
        // and try again.
        invalidatePresign(source.key);
        logger.warn("copy.source_unreadable", { key: source.key, attempt });
        await sleep(backoffFor(attempt, retryOptions));
        continue;
      }
      if (isSourceChanged(error)) {
        throw new SourceChangedError(`source "${source.key}" changed during the copy`);
      }
      throw error;
    }
  }
  throw new Error(`could not copy "${source.key}" after ${attempt} attempts`, {
    cause: lastError,
  });
}

/**
 * Copy a large object by staging blocks from the source and committing them.
 */
async function copyLarge(
  s4: S4,
  azure: Azure,
  semaphore: Semaphore,
  config: Config,
  progress: Progress,
  logger: Logger,
  context: CopyContext,
): Promise<void> {
  const { source, blobName, metadata, contentType, retryOptions, abortedRef } = context;

  const hash = etagHash(source.etag);
  const blockSize = computeBlockSize(source.size, config.blockSize);
  const blocks = planBlocks(source.size, blockSize);
  const ids = blocks.map((block) => blockId(hash, block.index));

  const alreadyStaged = await semaphore.run(() =>
    withRetry(() => azure.getUncommittedBlockIds(blobName), retryOptions, {
      onRetry: () => progress.retry(),
    }),
  );
  const todo = missingBlocks(blocks, ids, alreadyStaged);
  logger.info("copy.blocks", {
    key: source.key,
    blob: blobName,
    blocks: blocks.length,
    reused: alreadyStaged.size > 0 ? blocks.length - todo.length : 0,
    blockSize,
  });

  if (todo.length > 0) {
    const perFile = Math.max(1, Math.min(8, Math.floor(config.concurrency / 4)));
    let index = 0;
    const stageNext = async (): Promise<void> => {
      while (index < todo.length) {
        if (abortedRef.aborted) {
          // Stop staging new blocks. The blocks that are already staged stay
          // in Azure, so a re-run resumes where we stopped.
          throw new AbortError();
        }
        const item = todo[index]!;
        index++;
        await stageBlockWithRetry(
          azure,
          semaphore,
          config,
          progress,
          logger,
          context,
          item.block,
          item.id,
        );
        context.countBytes(item.block.count);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(perFile, todo.length) }, () => stageNext()),
    );
  }

  // The source may have been overwritten while we were staging blocks.
  let head: { size: number; etag: string; lastModified: string };
  try {
    head = await withRetry(() => s4.head(source.key), retryOptions, {
      onRetry: () => progress.retry(),
    });
  } catch (error) {
    // The cause is kept, so the caller can tell a temporary failure from a
    // permanent one.
    throw new Error(
      `cannot verify the source "${source.key}" before committing: ${describe(error)}`,
      { cause: error },
    );
  }
  if (normalizeEtag(head.etag) !== normalizeEtag(source.etag)) {
    throw new SourceChangedError(`source "${source.key}" changed while blocks were staged`);
  }

  await semaphore.run(() =>
    withRetry(
      () => azure.commitBlockList(blobName, ids, { metadata, tier: config.tier, contentType }),
      retryOptions,
      { onRetry: () => progress.retry() },
    ),
  );
}

async function stageBlockWithRetry(
  azure: Azure,
  semaphore: Semaphore,
  config: Config,
  progress: Progress,
  logger: Logger,
  context: CopyContext,
  block: BlockPlan,
  id: string,
): Promise<void> {
  const { source, blobName, getPresign, invalidatePresign, retryOptions } = context;
  let attempt = 0;
  let lastError: unknown;

  while (attempt < config.maxAttempts) {
    attempt++;
    const presign = getPresign(source.key);
    try {
      await semaphore.run(() =>
        withRetry(
          () => azure.stageBlockFromUrl(blobName, id, presign.url, block.offset, block.count),
          retryOptions,
          { onRetry: () => progress.retry() },
        ),
      );
      return;
    } catch (error) {
      lastError = error;
      if (isSourceUnreadable(error)) {
        invalidatePresign(source.key);
        logger.warn("copy.block_source_unreadable", {
          key: source.key,
          block: id,
          attempt,
        });
        await sleep(backoffFor(attempt, retryOptions));
        continue;
      }
      throw error;
    }
  }
  throw new Error(`could not stage block ${id} of "${source.key}" after ${attempt} attempts`, {
    cause: lastError,
  });
}

/**
 * Verify both sides after the run.
 */
export interface VerifyMismatch {
  kind: string;
  key: string;
  blob?: string;
  detail?: string;
}

export async function verifyRun(
  s4: S4,
  azure: Azure,
  config: Config,
  logger: Logger,
): Promise<{ mismatches: number; details: VerifyMismatch[] }> {
  const scope = scopePrefix(config);
  const destination = new Map<string, AzureBlobInfo>();
  for await (const blob of azure.listBlobs(scope)) {
    destination.set(blob.name, blob);
  }

  const sourceKeys = new Map<string, S4Object>();
  for await (const object of s4.list(config.prefix)) {
    if (object.key.endsWith("/") && object.size === 0) continue;
    sourceKeys.set(object.key, object);
  }

  const details: VerifyMismatch[] = [];
  let mismatches = 0;
  for (const [key, source] of sourceKeys) {
    const name = blobNameForKey(key, config.destPrefix);
    const blob = destination.get(name);
    if (!blob) {
      mismatches++;
      details.push({ kind: "missing", key, blob: name });
      logger.error("verify.missing", { key, blob: name });
      continue;
    }
    if (blob.size !== source.size) {
      mismatches++;
      details.push({
        kind: "size",
        key,
        blob: name,
        detail: `s4=${source.size} azure=${blob.size}`,
      });
      logger.error("verify.size_mismatch", { key, blob: name, s4: source.size, azure: blob.size });
      continue;
    }
    const recorded = blob.metadata?.s4etag;
    if (!recorded) {
      mismatches++;
      details.push({ kind: "metadata", key, blob: name, detail: "no s4etag metadata" });
      logger.error("verify.missing_metadata", { key, blob: name });
      continue;
    }
    if (normalizeEtag(recorded) !== normalizeEtag(source.etag)) {
      mismatches++;
      details.push({
        kind: "etag",
        key,
        blob: name,
        detail: `s4=${normalizeEtag(source.etag)} azure=${normalizeEtag(recorded)}`,
      });
      logger.error("verify.etag_mismatch", {
        key,
        blob: name,
        s4: normalizeEtag(source.etag),
        azure: normalizeEtag(recorded),
      });
    }
  }

  for (const [name, blob] of destination) {
    const key = scope && name.startsWith(scope) ? name.slice(scope.length) : name;
    if (sourceKeys.has(key)) continue;
    if (config.delete) {
      // With --delete these blobs should have been removed.
      mismatches++;
      details.push({ kind: "extra", key, blob: name, detail: `${blob.size} bytes` });
      logger.error("verify.extra_blob", { blob: name, key, size: blob.size });
    } else {
      logger.info("verify.extra_blob_ignored", { blob: name, key, size: blob.size });
    }
  }

  return { mismatches, details };
}

/**
 * Self-test the pull path: presign a small object, check that a ranged GET
 * works, and (unless this is a dry run) copy it to a temporary blob and delete
 * it again.
 */
async function selfTest(
  s4: S4,
  azure: Azure,
  config: Config,
  logger: Logger,
  allowWrites = true,
): Promise<{ payloadHash: PayloadHash } | undefined> {
  const page = await s4.listPage(config.prefix, 10);
  const candidates = page.filter((object) => object.size > 0);
  if (candidates.length === 0) {
    logger.warn("selftest.skipped", { reason: "no object found in the bucket" });
    return undefined;
  }
  candidates.sort((a, b) => a.size - b.size);
  const probe = candidates[0]!;

  // A presigned URL is fetched by Azure, so the payload hash it was signed
  // with has to be stated in the URL. MEGA S4 accepts "UNSIGNED-PAYLOAD",
  // other implementations want the hash of the empty body - try both.
  const variants: PayloadHash[] = [UNSIGNED_PAYLOAD, EMPTY_PAYLOAD_SHA256];
  let working: PayloadHash | undefined;
  let lastStatus = 0;
  let lastBody = "";

  for (const payloadHash of variants) {
    const presign = s4.presignGet(probe.key, 600, payloadHash);
    const response = await fetch(presign.url, { headers: { Range: "bytes=0-0" } });
    const body = response.status === 206 ? "" : await response.text().catch(() => "");
    if (response.status === 206) {
      const contentRange = response.headers.get("content-range");
      await response.arrayBuffer().catch(() => undefined);
      if (!contentRange || !contentRange.startsWith("bytes 0-0/")) {
        throw new Error(
          `S4 returned an unexpected Content-Range for a ranged GET ("${contentRange ?? "none"}")`,
        );
      }
      working = payloadHash;
      break;
    }
    lastStatus = response.status;
    lastBody = body;
  }

  if (!working) {
    const code = /<Code>([^<]*)<\/Code>/.exec(lastBody)?.[1];
    const detail = code ? `${code}: ` : "";
    throw new Error(
      `S4 rejected the presigned URL (HTTP ${lastStatus} ${detail.trim()}). ` +
        "Azure fetches the objects with such a URL, so the copy would fail as well. " +
        "Check the secret access key and that --s4-region matches --s4-endpoint.",
    );
  }

  logger.info("selftest.ranged_get_ok", { key: probe.key, payloadHash: working });

  if (config.dryRun || !allowWrites) {
    return { payloadHash: working };
  }

  if (probe.size > 64 * 1024 * 1024) {
    logger.warn("selftest.put_skipped", {
      reason: "smallest object is larger than 64 MiB",
      key: probe.key,
      size: probe.size,
    });
    return;
  }

  const tempName = `s4-to-az-selftest/${randomBytes(8).toString("hex")}`;
  const presign = s4.presignGet(probe.key, 600, working);
  try {
    await azure.putBlobFromUrl(tempName, presign.url, probe.size, {
      metadata: { s4etag: normalizeEtag(probe.etag) },
      tier: config.tier,
    });
    const properties = await azure.getProperties(tempName);
    if (properties.size !== probe.size) {
      throw new Error(
        `Azure copied ${properties.size} bytes instead of ${probe.size}; the source content length looks wrong`,
      );
    }
    logger.info("selftest.put_ok", { key: probe.key, size: probe.size });
  } finally {
    await azure.deleteBlob(tempName).catch(() => undefined);
  }

  return { payloadHash: working };
}

function printPlanSummary(
  summary: ReturnType<typeof summarizePlan>,
  plan: DiffPlan,
  config: Config,
): void {
  const lines = [
    "",
    "Plan",
    "----",
    `  new:         ${summary.new.count} objects, ${formatBytes(summary.new.bytes)}`,
    `  changed:     ${summary.changed.count} objects, ${formatBytes(summary.changed.bytes)}`,
    `  adopt:       ${summary.adopt.count} objects, ${formatBytes(summary.adopt.bytes)}`,
    `  unchanged:   ${summary.unchanged.count} objects, ${formatBytes(summary.unchanged.bytes)}`,
    `  extra:       ${summary.extra.count} objects, ${formatBytes(summary.extra.bytes)}`,
  ];
  if (summary.invalid.count > 0) {
    lines.push(`  invalid:     ${summary.invalid.count} keys (Azure rejects these names)`);
  }
  if (summary.archived.count > 0) {
    lines.push(
      `  archived:    ${summary.archived.count} objects, ${formatBytes(summary.archived.bytes)} ` +
        "(the destination blob is in the Archive tier)",
    );
  }
  lines.push(`  to copy:     ${formatBytes(summary.totalToCopyBytes)}`);
  if (summary.largest.length > 0) {
    lines.push("  largest objects:");
    for (const item of summary.largest) {
      lines.push(`    ${formatBytes(item.size).padStart(10)}  ${item.key}`);
    }
  }
  if (plan.extras.length > 0) {
    lines.push(
      `  note: ${plan.extras.length} destination blob(s) have no source key.` +
        (config.delete ? " They will be deleted (subject to --max-delete-percent)." : " Use --delete to remove them."),
    );
  }
  if (summary.archived.count > 0) {
    lines.push(
      "  note: Azure cannot overwrite an archived blob. With --archived-blobs=delete" +
        " (the default) the blob is deleted and the source is copied over it right away" +
        " (the old blob is only kept if the container has versioning or soft delete;" +
        " early deletion fees may apply); --archived-blobs=rehydrate rehydrates it to Hot" +
        " and re-copies it on a later run; --archived-blobs=skip leaves it alone.",
    );
  }
  if (plan.invalid.length > 0) {
    lines.push("  invalid keys:");
    for (const item of plan.invalid.slice(0, 20)) {
      lines.push(`    ${item.key}: ${item.reason}`);
    }
    if (plan.invalid.length > 20) {
      lines.push(`    ... and ${plan.invalid.length - 20} more`);
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function writePlan(
  plan: DiffPlan,
  config: Config,
  logger: Logger,
  output: "text" | "json" = "text",
): Promise<void> {
  const entries: Array<Record<string, unknown>> = [];
  for (const source of plan.added) {
    entries.push({ action: "new", key: source.key, size: source.size, etag: normalizeEtag(source.etag) });
  }
  for (const source of plan.changed) {
    entries.push({
      action: "changed",
      key: source.key,
      size: source.size,
      etag: normalizeEtag(source.etag),
    });
  }
  for (const source of plan.adopted) {
    entries.push({ action: "adopt", key: source.key, size: source.size });
  }
  for (const source of plan.archived) {
    entries.push({ action: "archived", key: source.key, size: source.size });
  }
  for (const blob of plan.extras) {
    entries.push({ action: "extra", blob: blob.name, size: blob.size });
  }
  for (const invalid of plan.invalid) {
    entries.push({ action: "invalid", key: invalid.key, reason: invalid.reason });
  }
  if (output === "json") {
    process.stdout.write(
      `${JSON.stringify({ summary: summarizePlan(plan), entries }, null, 2)}\n`,
    );
    return;
  }

  for (const entry of entries) {
    logger.write("info", "plan.entry", entry);
  }
  if (!config.logFile) {
    for (const entry of entries) {
      process.stdout.write(`${JSON.stringify(entry)}\n`);
    }
  }
}

/**
 * Azure could not read the source URL.
 */
function isSourceUnreadable(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code === "CannotVerifyCopySource" || code === "SourceNotFound") return true;
  const status = statusCodeOf(error);
  if (status === 403 || status === 404) return true;
  return false;
}

/**
 * The source object no longer matches what we are copying (HTTP 412).
 */
function isSourceChanged(error: unknown): boolean {
  const status = statusCodeOf(error);
  if (status === 412) return true;
  const code = errorCodeOf(error);
  return code === "SourceConditionNotMet" || code === "ConditionNotMet";
}

function backoffFor(attempt: number, options: RetryOptions): number {
  const base = options.baseDelayMs * Math.pow(options.factor, Math.max(0, attempt - 1));
  return Math.min(base, options.maxDelayMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function heapUsedMb(): number {
  return process.memoryUsage().heapUsed / (1024 * 1024);
}

/**
 * A human readable, safe error description. Presigned URLs (which carry a
 * signature) never survive this function.
 */
function describe(error: unknown): string {
  const message =
    error instanceof AzureError || error instanceof Error ? error.message : String(error);
  return redactUrls(message);
}

interface SingleRunOptions {
  /** Part of a "--all-profiles" run: per-profile log file and run state. */
  allProfiles?: boolean;
}

/**
 * Run one command for one profile and return its exit code.
 *
 * Throws a ConfigError when the command line or the resolved configuration is
 * invalid; everything else is reported and turned into an exit code.
 */
async function runSingle(argv: string[], options: SingleRunOptions = {}): Promise<number> {
  const loaded = loadConfigDetailed(argv);
  const { config, command, positionals, explicit } = loaded;

  if (config.version) {
    process.stdout.write(`s4-to-az ${VERSION}\n`);
    return EXIT_SUCCESS;
  }
  if (command === "help") {
    const topic = positionals[0];
    process.stdout.write(
      topic && topic !== "help" ? commandHelpText(topic as CommandName) : helpText(),
    );
    return EXIT_SUCCESS;
  }
  if (config.help) {
    // "s4-to-az --help" shows the overview, "s4-to-az sync --help" the command.
    process.stdout.write(explicit ? commandHelpText(command) : helpText());
    return EXIT_SUCCESS;
  }

  // In a "--all-profiles" run every profile gets its own log file, so that
  // the profiles do not all append to the same NDJSON file.
  if (options.allProfiles && config.logFile && config.profile) {
    config.logFile = perProfileLogFile(config.logFile, config.profile);
  }

  const logger = new Logger({
    file: config.logFile,
    secrets: [config.azureConnectionString, config.s4SecretAccessKey, config.s4AccessKeyId],
  });

  // A secret in plain text in the config file is worth a warning.
  if (loaded.plaintextSecrets.length > 0 && !config.quiet) {
    process.stderr.write(
      "Warning: the config file stores a secret in plain text. " +
        'Use "<option>_env" or "credentials_file" instead.\n',
    );
  }

  const runOptions: RunOptions = {
    mode: command === "plan" ? "plan" : command === "verify" ? "verify" : "sync",
    yes: config.yes,
    output: config.output,
    progress: config.progress,
    quiet: config.quiet,
    profile: config.profile,
    scopedState: options.allProfiles === true,
  };

  try {
    let code: number;
    switch (command) {
      case "init":
        code = await runInit(config, { current: config }).then((result) => {
          if (result.written) {
            process.stdout.write(
              `\nNext: run "s4-to-az plan" to see what would change, then "s4-to-az sync".\n`,
            );
          }
          return EXIT_SUCCESS;
        });
        break;
      case "completions":
        code = runCompletions(positionals[0]);
        break;
      case "doctor":
        code = await runDoctor(config, logger);
        break;
      case "status":
        code = await runStatus(config);
        break;
      case "explain":
        code = await runExplain(config, positionals[0]);
        break;
      default:
        code = await run(config, logger, runOptions);
        break;
    }
    logger.close();
    return code;
  } catch (error) {
    logger.error("run.crashed", { error: describe(error) });
    logger.close();
    process.stderr.write(`Error: ${describe(error)}\n`);
    return EXIT_CONFIG;
  }
}

const EXIT_CODE_NAMES: Record<number, string> = {
  [EXIT_SUCCESS]: "ok",
  [EXIT_FAILURES]: "failed objects or interrupted",
  [EXIT_CONFIG]: "configuration or preflight error",
  [EXIT_VERIFY]: "verify mismatch",
};

/**
 * Run one command for every profile of the config file, one after another.
 *
 * A profile that fails does not stop the others; the exit code is the most
 * severe one. An interrupt stops the loop after the current profile.
 */
async function runAllProfiles(argv: string[], parsed: ParsedCommand): Promise<number> {
  if (typeof parsed.flags.get("profile") === "string") {
    throw new ConfigError(["--all-profiles cannot be combined with --profile"]);
  }
  if (!ALL_PROFILES_COMMANDS.includes(parsed.command)) {
    throw new ConfigError([
      `--all-profiles cannot be used with "${parsed.command}" ` +
        `(it works with ${ALL_PROFILES_COMMANDS.join(", ")})`,
    ]);
  }

  const explicitConfig =
    typeof parsed.flags.get("config") === "string"
      ? (parsed.flags.get("config") as string)
      : undefined;
  const { path, names } = resolveProfiles(explicitConfig, process.env, process.cwd());

  // With --output json, stdout carries the machine readable documents only.
  const jsonOutput = parsed.flags.get("output") === "json";
  const say = (text: string): void => {
    if (jsonOutput) process.stderr.write(text);
    else process.stdout.write(text);
  };

  say(`\nRunning "${parsed.command}" for ${names.length} profile(s) from ${path}\n`);

  const results: Array<{ profile: string; exitCode: number }> = [];
  let skipped = 0;

  for (let index = 0; index < names.length; index++) {
    if (interrupted) {
      skipped = names.length - index;
      break;
    }
    const profile = names[index]!;
    say(`\n=== [${index + 1}/${names.length}] profile "${profile}" ===\n`);
    let code: number;
    try {
      code = await runSingle(argvForProfile(argv, profile), { allProfiles: true });
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      process.stderr.write(`Error in profile "${profile}": ${error.message}\n`);
      code = EXIT_CONFIG;
    }
    results.push({ profile, exitCode: code });
  }

  const exitCode =
    results.length === 0 ? EXIT_FAILURES : aggregateExitCode(results.map((r) => r.exitCode));
  const width = Math.max(...names.map((name) => name.length), "profile".length);
  const lines = [
    "",
    "All profiles",
    "------------",
    ...results.map(
      (result) =>
        `  ${result.profile.padEnd(width)}  ${result.exitCode} (${EXIT_CODE_NAMES[result.exitCode] ?? "unknown"})`,
    ),
  ];
  if (skipped > 0) {
    lines.push(`  ${skipped} profile(s) not started (interrupted)`);
  }
  lines.push(`  exit code: ${exitCode}`, "");
  say(lines.join("\n"));

  return exitCode;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);

  let code: number;
  try {
    const parsed = parseCommandLine(argv);
    const wantsAll = parsed.flags.get("all-profiles") === true;
    // Help and version never fan out.
    const trivial =
      parsed.command === "help" ||
      parsed.flags.get("help") === true ||
      parsed.flags.get("version") === true;
    code = wantsAll && !trivial ? await runAllProfiles(argv, parsed) : await runSingle(argv);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n\nRun s4-to-az --help for usage.\n`);
      process.exit(EXIT_CONFIG);
    }
    process.stderr.write(`Error: ${describe(error)}\n`);
    process.exit(EXIT_CONFIG);
  }

  process.exit(code);
}

if (import.meta.main) {
  await main();
}
