/**
 * A small record of the last run, so `s4-to-az status` can tell the user what
 * happened without keeping any sync state around.
 *
 * This is *not* the sync state - that lives in the blob metadata. It is only
 * telemetry: when did we last run, what did we copy, what failed.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { safeProfileName } from "./allprofiles.ts";

export interface RunState {
  ts: string;
  command: string;
  profile?: string;
  bucket: string;
  container: string;
  copiedNew: number;
  copiedChanged: number;
  adopted: number;
  skipped: number;
  deleted: number;
  failed: number;
  /** Objects that wait for an archived destination blob to be rehydrated. */
  pendingRehydration?: number;
  bytes: number;
  elapsedMs: number;
  exitCode: number;
  failedKeys?: Array<{ key: string; reason: string }>;
}

/**
 * Where the state file lives.
 *
 * Without a profile it is the single "last-run.json". A `--all-profiles` run
 * writes one file per profile instead, so that the profiles do not overwrite
 * each other's record.
 */
export function stateFilePath(
  env: Record<string, string | undefined> = process.env,
  profile?: string,
): string {
  const stateHome = env.XDG_STATE_HOME ?? join(homedir(), ".local", "state");
  const dir = join(stateHome, "s4-to-az");
  if (!profile) return join(dir, "last-run.json");
  return join(dir, "profiles", `${safeProfileName(profile)}.json`);
}

export interface WriteRunStateOptions {
  /** Write the per-profile record instead of the global "last-run.json". */
  scoped?: boolean;
}

/**
 * Persist the result of a run. Failures are silently ignored: telemetry must
 * never break a sync.
 */
export function writeRunState(
  state: RunState,
  env: Record<string, string | undefined> = process.env,
  options: WriteRunStateOptions = {},
): void {
  try {
    const path = stateFilePath(env, options.scoped ? state.profile : undefined);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Never let telemetry break a run.
  }
}

function readStateFile(path: string): RunState | undefined {
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as RunState;
}

/**
 * Read the last run, if there is one.
 *
 * When a profile is given, its own record (written by `--all-profiles`) wins
 * over the global one, which is what a single-profile run writes.
 */
export function readRunState(
  env: Record<string, string | undefined> = process.env,
  profile?: string,
): RunState | undefined {
  try {
    if (profile) {
      const scoped = readStateFile(stateFilePath(env, profile));
      if (scoped) return scoped;
    }
    return readStateFile(stateFilePath(env));
  } catch {
    return undefined;
  }
}
