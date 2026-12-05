/**
 * "--all-profiles": run one command once for every profile in the config file.
 *
 * The profile is resolved once per process, so a single invocation normally
 * handles exactly one bucket/container pair. This module holds the pure
 * pieces of the fan-out: which profiles exist, how a command line is rewritten
 * for one profile, where its log goes and how the exit codes are combined.
 *
 * The profiles run one after another, never in parallel: every run holds the
 * whole Azure container listing in memory and keeps `--concurrency` requests
 * in flight, so N pairs at once would multiply the load on both clouds.
 */

import { findConfigFile, readConfigFile } from "./configfile.ts";
import { ConfigError, type CommandName } from "./cli.ts";

/** The commands that operate on a bucket/container pair. */
export const ALL_PROFILES_COMMANDS: CommandName[] = [
  "sync",
  "plan",
  "verify",
  "doctor",
  "explain",
];

/**
 * The profile names of a config file, in the order they are declared.
 */
export function profileNames(profiles: Record<string, unknown>): string[] {
  return Object.keys(profiles);
}

/**
 * Find the config file for a command line and list its profiles.
 *
 * Throws a ConfigError when there is no config file or it declares no
 * profile: without profiles there is nothing to fan out over.
 */
export function resolveProfiles(
  explicitConfigPath: string | undefined,
  env: Record<string, string | undefined>,
  cwd: string,
): { path: string; names: string[] } {
  const path = findConfigFile(explicitConfigPath, env, cwd);
  if (!path) {
    throw new ConfigError([
      "--all-profiles needs a config file with [profiles.<name>] tables, but none was found " +
        "(looked at --config, $S4TOAZ_CONFIG, ./s4-to-az.toml, $XDG_CONFIG_HOME/s4-to-az/config.toml " +
        "and ~/.config/s4-to-az/config.toml)",
    ]);
  }

  const file = readConfigFile(path);
  const names = profileNames(file.profiles);
  if (names.length === 0) {
    throw new ConfigError([
      `--all-profiles needs at least one [profiles.<name>] table in ${path}`,
    ]);
  }
  return { path, names };
}

/**
 * Rewrite a command line for one profile.
 *
 * `--all-profiles` and any `--profile` (in both spellings, with or without
 * "=") are dropped and `--profile <name>` is appended, so the normal
 * precedence rules (flags > env > profile > defaults) apply unchanged.
 */
export function argvForProfile(argv: string[], profile: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--all-profiles" || arg.startsWith("--all-profiles=")) continue;
    if (arg === "--profile") {
      // Skip the flag and its value.
      i++;
      continue;
    }
    if (arg.startsWith("--profile=")) continue;
    out.push(arg);
  }
  out.push("--profile", profile);
  return out;
}

/**
 * A file name that is safe to use for a profile.
 */
export function safeProfileName(profile: string): string {
  // Every path separator and every other unsafe character becomes "_", so the
  // result is always a single, harmless path segment.
  const safe = profile.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_");
  return safe === "" ? "profile" : safe;
}

/**
 * Derive the log file of one profile, so that the profiles of a single
 * `--all-profiles` run do not all append to the same NDJSON file:
 * "/var/log/s4-to-az.ndjson" + "vra" -> "/var/log/s4-to-az.vra.ndjson".
 */
export function perProfileLogFile(logFile: string, profile: string): string {
  const safe = safeProfileName(profile);
  const slash = Math.max(logFile.lastIndexOf("/"), logFile.lastIndexOf("\\"));
  const dir = slash === -1 ? "" : logFile.slice(0, slash + 1);
  const base = logFile.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return `${dir}${base}.${safe}`;
  return `${dir}${base.slice(0, dot)}.${safe}${base.slice(dot)}`;
}

/**
 * Severity order of the exit codes, lowest to highest:
 * success < object failures < verify mismatch < configuration error.
 *
 * A configuration or preflight error is the most severe one, because it is
 * the root cause the operator has to fix first.
 */
const SEVERITY: Record<number, number> = {
  0: 0,
  1: 1,
  3: 2,
  2: 3,
};

/**
 * Combine the exit codes of several profiles into one.
 *
 * Returns 0 only when every profile succeeded; otherwise the most severe code
 * wins (2 over 3 over 1).
 */
export function aggregateExitCode(codes: number[]): number {
  let worst = 0;
  let worstRank = 0;
  for (const code of codes) {
    const rank = SEVERITY[code] ?? 1;
    if (rank > worstRank) {
      worst = code;
      worstRank = rank;
    }
  }
  return worst;
}
