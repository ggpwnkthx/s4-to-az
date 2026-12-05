/**
 * Configuration file support.
 *
 * A config file lets a user describe a whole environment once instead of
 * repeating eight flags on every invocation. Bun parses TOML natively, so
 * this costs no dependencies.
 *
 * Two shapes are supported:
 *
 *   # s4-to-az.toml - the flat form
 *   bucket = "production-media"
 *   container = "media-backup"
 *
 *   # s4-to-az.toml - the profile form
 *   default_profile = "prod"
 *
 *   [defaults]
 *   tier = "Cool"
 *   concurrency = 64
 *
 *   [profiles.prod]
 *   bucket = "production-media"
 *   container = "media-backup"
 *   s4_secret_key_env = "S4_SECRET_ACCESS_KEY"
 *
 *   [profiles.staging]
 *   bucket = "staging-media"
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const CONFIG_FILE_NAME = "s4-to-az.toml";

/** Keys that may hold a secret and therefore support the "_env" indirection. */
const SECRET_KEYS = ["azure-connection-string", "s4-access-key", "s4-secret-key"];

export interface ParsedConfigFile {
  path: string;
  /** Values that apply to every profile. */
  defaults: Record<string, string>;
  /** Values per profile. */
  profiles: Record<string, Record<string, string>>;
  /** The profile to use when none is requested. */
  defaultProfile?: string;
}

/**
 * Normalise a config file key to the flag name it maps to:
 * "S4_Secret_Key" -> "s4-secret-key", "destPrefix" -> "destprefix".
 */
export function normalizeKey(key: string): string {
  return key.trim().toLowerCase().replace(/[_\s]+/g, "-");
}

/**
 * The candidate locations of a config file, in priority order.
 */
export function configFileCandidates(
  explicit: string | undefined,
  env: Record<string, string | undefined>,
  cwd: string,
): string[] {
  const candidates: string[] = [];
  if (explicit) candidates.push(explicit);
  if (env.S4TOAZ_CONFIG) candidates.push(env.S4TOAZ_CONFIG);
  candidates.push(join(cwd, CONFIG_FILE_NAME));
  const xdgConfig = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  candidates.push(join(xdgConfig, "s4-to-az", "config.toml"));
  candidates.push(join(homedir(), ".config", "s4-to-az", "config.toml"));
  return candidates;
}

/**
 * Find the first config file that exists.
 */
export function findConfigFile(
  explicit: string | undefined,
  env: Record<string, string | undefined>,
  cwd: string,
): string | undefined {
  for (const candidate of configFileCandidates(explicit, env, cwd)) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function stringify(value: unknown, key: string, path: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  throw new Error(
    `invalid value for "${key}" in ${path}: expected a string, number or boolean`,
  );
}

/**
 * Read and parse a config file.
 */
export function readConfigFile(path: string): ParsedConfigFile {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read config file "${path}": ${(error as Error).message}`);
  }

  let raw: Record<string, unknown>;
  try {
    raw = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (error) {
    throw new Error(`cannot parse config file "${path}": ${(error as Error).message}`);
  }

  const defaults: Record<string, string> = {};
  const profiles: Record<string, Record<string, string>> = {};
  let defaultProfile: string | undefined;

  for (const [key, value] of Object.entries(raw)) {
    const normalized = normalizeKey(key);

    if (normalized === "default-profile") {
      defaultProfile = String(value);
      continue;
    }
    if (normalized === "profile") {
      defaultProfile = String(value);
      continue;
    }

    if (key === "profiles" || key === "Profiles" || normalized === "profiles") {
      if (typeof value !== "object" || value === null) {
        throw new Error(`invalid "profiles" table in ${path}`);
      }
      for (const [profileName, profileValues] of Object.entries(value as Record<string, unknown>)) {
        if (typeof profileValues !== "object" || profileValues === null) {
          throw new Error(`invalid profile "${profileName}" in ${path}`);
        }
        const profile: Record<string, string> = {};
        for (const [optionKey, optionValue] of Object.entries(profileValues as Record<string, unknown>)) {
          profile[normalizeKey(optionKey)] = stringify(optionValue, optionKey, path);
        }
        profiles[profileName] = profile;
      }
      continue;
    }

    if (normalized === "defaults") {
      if (typeof value !== "object" || value === null) {
        throw new Error(`invalid "defaults" table in ${path}`);
      }
      for (const [optionKey, optionValue] of Object.entries(value as Record<string, unknown>)) {
        defaults[normalizeKey(optionKey)] = stringify(optionValue, optionKey, path);
      }
      continue;
    }

    // A flat top level key: it is a default that every profile inherits.
    defaults[normalized] = stringify(value, key, path);
  }

  return { path, defaults, profiles, defaultProfile };
}

/**
 * Parse a credentials file: one "key = value" pair per line.
 * The keys are the same as the config file keys.
 */
export function readCredentialsFile(path: string): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`cannot read credentials file "${path}": ${(error as Error).message}`);
  }
  const values: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = normalizeKey(trimmed.slice(0, eq));
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

/**
 * Merge a config file into a flat map of option values.
 *
 * The "profile" is chosen by the caller (an explicit --profile wins over the
 * file's default_profile).
 */
export function mergeConfigFile(
  file: ParsedConfigFile | undefined,
  profile: string | undefined,
  env: Record<string, string | undefined>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (!file) return merged;

  Object.assign(merged, file.defaults);

  const profileName =
    profile ?? file.defaultProfile ?? (file.profiles.default ? "default" : undefined);
  if (profileName) {
    const values = file.profiles[profileName];
    if (!values) {
      const known = Object.keys(file.profiles).join(", ") || "none";
      throw new Error(
        `profile "${profileName}" not found in ${file.path} (known profiles: ${known})`,
      );
    }
    Object.assign(merged, values);
  }

  // "<option>_env" reads the value from an environment variable, so secrets do
  // not have to be written to disk.
  for (const [key, value] of Object.entries({ ...merged })) {
    if (!key.endsWith("-env")) continue;
    const base = key.slice(0, -"-env".length);
    const fromEnv = env[value];
    if (fromEnv === undefined || fromEnv === "") {
      throw new Error(
        `${base} is set to read from the environment variable "${value}", but it is not set`,
      );
    }
    delete merged[key];
    merged[base] = fromEnv;
  }

  // A credentials file holds the secrets, so they stay out of the config file.
  const credentialsFile = merged["credentials-file"] ?? merged["credentials_file"];
  if (credentialsFile) {
    delete merged["credentials-file"];
    delete merged["credentials_file"];
    const credentials = readCredentialsFile(credentialsFile);
    for (const [key, value] of Object.entries(credentials)) {
      merged[key] = value;
    }
  }

  // A secret that is still in the config file is worth a warning, but that is
  // handled by the caller.
  return merged;
}

/**
 * The secret values that are stored in plain text in a config file.
 */
export function plaintextSecrets(file: ParsedConfigFile | undefined): string[] {
  if (!file) return [];
  const found: string[] = [];
  const check = (values: Record<string, string>): void => {
    for (const key of SECRET_KEYS) {
      const value = values[key];
      if (value) found.push(value);
    }
  };
  check(file.defaults);
  for (const profile of Object.values(file.profiles)) check(profile);
  return found;
}

/**
 * Where a config file would be written by `s4-to-az init`.
 */
export function defaultConfigPath(env: Record<string, string | undefined>): string {
  if (env.S4TOAZ_CONFIG) return env.S4TOAZ_CONFIG;
  const xdgConfig = env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
  return join(xdgConfig, "s4-to-az", "config.toml");
}

/**
 * Create the directory of a config file if needed.
 */
export function ensureConfigDir(path: string): void {
  const dir = dirname(path);
  if (dir && !existsSync(dir)) {
    Bun.spawnSync(["mkdir", "-p", dir]);
  }
}
