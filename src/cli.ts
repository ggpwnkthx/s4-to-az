/**
 * Command line parsing, configuration resolution and validation.
 *
 * Precedence, lowest to highest:
 *
 *   built-in defaults
 *     -> config file [defaults]
 *     -> config file [profiles.<profile>]
 *     -> environment variables
 *     -> command line flags
 *
 * Every source funnels into one flat map of values, which is then validated
 * once, so a mistake is reported the same way no matter where it came from.
 */

import { validateContainerName } from "./encoding.ts";
import { MAX_BLOCK_SIZE, MAX_SINGLE_SHOT_SOURCE, MIB } from "./blocks.ts";
import {
  findConfigFile,
  mergeConfigFile,
  plaintextSecrets,
  readConfigFile,
  type ParsedConfigFile,
} from "./configfile.ts";

export const TIERS = ["Hot", "Cool", "Cold", "Archive"] as const;
export type Tier = (typeof TIERS)[number];

/** What to do with a destination blob that is in the Archive tier. */
export const ARCHIVED_POLICIES = ["rehydrate", "delete", "skip"] as const;
export type ArchivedPolicy = (typeof ARCHIVED_POLICIES)[number];

export const REHYDRATE_PRIORITIES = ["Standard", "High"] as const;
export type RehydratePriority = (typeof REHYDRATE_PRIORITIES)[number];

export type CommandName =
  | "sync"
  | "plan"
  | "verify"
  | "status"
  | "doctor"
  | "explain"
  | "init"
  | "completions"
  | "help";

export interface CommandSpec {
  name: CommandName;
  description: string;
  /** Positional argument, if the command takes one. */
  argument?: string;
  /** Extra explanation shown in the command specific help. */
  details?: string;
}

export const COMMANDS: CommandSpec[] = [
  {
    name: "sync",
    description: "Copy changed objects from S4 into the Azure container",
    details:
      "This is the default command. Objects are copied server side: Azure pulls every\n" +
      "object straight from S4 using presigned URLs.",
  },
  {
    name: "plan",
    description: "Show what would change, without changing anything",
    details:
      "Same as 'sync --dry-run'. Prints the plan as a table, or as JSON with\n" +
      "--output json.",
  },
  {
    name: "verify",
    description: "Compare both sides and report mismatches",
    details:
      "Re-lists S4 and Azure and reports every key that is missing, has a\n" +
      "different size or a different s4etag. Exits with 3 on a mismatch.",
  },
  {
    name: "status",
    description: "Show a summary of the last run",
  },
  {
    name: "doctor",
    description: "Check credentials, connectivity and the copy path",
    details:
      "Checks the S4 credentials, the Azure access, ranged GET support on\n" +
      "presigned URLs and the region pairing. Pass --write to also test a real\n" +
      "copy from URL (this creates and deletes a temporary blob).",
  },
  {
    name: "explain",
    description: "Explain what would happen to a single key",
    argument: "<key>",
    details:
      "Shows the source object, the destination blob, the sync metadata and the\n" +
      "decision (copy, adopt or skip) for one key.",
  },
  {
    name: "init",
    description: "Create or update a config file interactively",
  },
  {
    name: "completions",
    description: "Print a shell completion script",
    argument: "<bash|zsh|fish>",
  },
  { name: "help", description: "Show help for a command" },
];

export const COMMAND_NAMES = new Set<string>(COMMANDS.map((c) => c.name));

export interface Config {
  azureConnectionString: string;
  container: string;
  s4AccessKeyId: string;
  s4SecretAccessKey: string;
  s4Endpoint: string;
  s4Region: string;
  bucket: string;
  prefix?: string;
  destPrefix?: string;
  concurrency: number;
  singleShotMax: number;
  blockSize: number;
  tier: Tier;
  /**
   * What to do when a destination blob that has to be written is in the
   * Archive tier (Azure refuses to overwrite an archived blob).
   */
  archivedBlobs: ArchivedPolicy;
  /** How urgently an archived blob is rehydrated. */
  rehydratePriority: RehydratePriority;
  delete: boolean;
  maxDeletePercent: number;
  dryRun: boolean;
  verify: boolean;
  recopyUnknown: boolean;
  logFile?: string;
  maxAttempts: number;
  /** How often a failed object is retried when the failure looks transient. */
  maxObjectRetries: number;
  presignExpirySeconds: number;
  help: boolean;
  version: boolean;
  /** Assume "yes" for interactive confirmations. */
  yes: boolean;
  /** Output format for machine readable commands. */
  output: "text" | "json";
  /** Suppress the progress line. */
  progress: boolean;
  /** Print less. */
  quiet: boolean;
  /** Allow writes (doctor). */
  write: boolean;
  /** The profile that was used. */
  profile?: string;
  /** How the S4 bucket is addressed. */
  s4Style: "path" | "virtual";
  /** The config file that was used. */
  configFile?: string;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid configuration:\n  - ${problems.join("\n  - ")}`);
    this.name = "ConfigError";
  }
}

export interface FlagSpec {
  name: string;
  env?: string;
  type: "string" | "number" | "size" | "boolean";
  default?: string | number | boolean;
  /** Only valid for certain commands. */
  commands?: CommandName[];
  help?: string;
}

export const FLAGS: FlagSpec[] = [
  {
    name: "azure-connection-string",
    env: "AZURE_STORAGE_CONNECTION_STRING",
    type: "string",
    help: "Azure account-key connection string",
  },
  { name: "container", env: "AZURE_CONTAINER", type: "string", help: "Destination container" },
  { name: "s4-access-key", env: "S4_ACCESS_KEY_ID", type: "string", help: "MEGA S4 access key id" },
  {
    name: "s4-secret-key",
    env: "S4_SECRET_ACCESS_KEY",
    type: "string",
    help: "MEGA S4 secret access key",
  },
  {
    name: "s4-endpoint",
    env: "S4_ENDPOINT",
    type: "string",
    default: "https://s3.eu-central-1.s4.mega.io",
    help: "S4 endpoint",
  },
  { name: "s4-region", env: "S4_REGION", type: "string", default: "eu-central-1", help: "S4 region" },
  {
    name: "s4-style",
    type: "string",
    default: "virtual",
    help: "How the bucket is addressed: virtual (bucket.host) or path (host/bucket)",
  },
  { name: "bucket", env: "S4_BUCKET", type: "string", help: "Source bucket" },
  { name: "prefix", type: "string", help: "Only sync keys under this prefix" },
  { name: "dest-prefix", type: "string", help: "Prefix prepended to the blob names" },
  { name: "concurrency", type: "number", default: 64, help: "Max in-flight Azure requests" },
  {
    name: "single-shot-max",
    type: "size",
    default: 256 * MIB,
    help: "Largest single Put Blob From URL (max 5000 MiB)",
  },
  { name: "block-size", type: "size", default: 256 * MIB, help: "Block size for large objects" },
  { name: "tier", type: "string", default: "Cool", help: "Hot | Cool | Cold | Archive" },
  {
    name: "archived-blobs",
    type: "string",
    default: "delete",
    help: "Destination blob in the Archive tier that must be written: delete | rehydrate | skip",
  },
  {
    name: "rehydrate-priority",
    type: "string",
    default: "Standard",
    help: "Rehydration priority for --archived-blobs=rehydrate: Standard | High",
  },
  { name: "delete", type: "boolean", default: false, help: "Delete destination blobs without a source" },
  {
    name: "max-delete-percent",
    type: "number",
    default: 5,
    help: "Abort deletions above this share of the destination",
  },
  { name: "dry-run", type: "boolean", default: false, help: "Plan only, change nothing" },
  { name: "verify", type: "boolean", default: false, help: "Re-list both sides afterwards" },
  {
    name: "recopy-unknown",
    type: "boolean",
    default: false,
    help: "Recopy blobs that carry no sync metadata",
  },
  { name: "log-file", type: "string", help: "NDJSON log of every action and error" },
  { name: "max-attempts", type: "number", default: 6, help: "Attempts per request" },
  {
    name: "max-object-retries",
    type: "number",
    default: 3,
    help: "Retries for an object whose copy failed transiently",
  },
  {
    name: "presign-expiry",
    type: "number",
    default: 3600,
    help: "Presigned URL lifetime in seconds",
  },
  { name: "config", type: "string", help: "Path to a config file" },
  { name: "profile", env: "S4TOAZ_PROFILE", type: "string", help: "Config file profile to use" },
  {
    name: "all-profiles",
    type: "boolean",
    default: false,
    help: "Run the command once for every [profiles.<name>] in the config file, one after another",
  },
  { name: "yes", type: "boolean", default: false, help: "Assume yes for confirmations" },
  { name: "output", type: "string", default: "text", help: "text | json" },
  { name: "no-progress", type: "boolean", default: false, help: "Disable the progress line" },
  { name: "quiet", type: "boolean", default: false, help: "Print less" },
  { name: "write", type: "boolean", default: false, help: "Allow writes (doctor)" },
  { name: "help", type: "boolean", default: false, help: "Show this help" },
  { name: "version", type: "boolean", default: false, help: "Show the version" },
];

const FLAG_NAMES = new Set(FLAGS.map((f) => f.name));

/**
 * Parse a byte size. Accepts plain bytes or a suffixed size such as
 * "256MiB", "1GiB" or "500MB".
 */
export function parseSize(input: string): number {
  const text = input.trim().toLowerCase();
  const match = /^([0-9]*\.?[0-9]+)\s*([a-z]*)$/.exec(text);
  if (!match) throw new Error(`"${input}" is not a valid size`);
  const value = Number(match[1]);
  if (!Number.isFinite(value)) throw new Error(`"${input}" is not a valid size`);
  const suffix = match[2] ?? "";
  if (suffix === "") return Math.round(value);
  const multiplier = SIZE_SUFFIXES[suffix];
  if (!multiplier) throw new Error(`"${input}" has an unknown size suffix "${suffix}"`);
  return Math.round(value * multiplier);
}

const SIZE_SUFFIXES: Record<string, number> = {
  b: 1,
  k: 1000,
  kb: 1000,
  kib: 1024,
  m: 1000 ** 2,
  mb: 1000 ** 2,
  mib: MIB,
  g: 1000 ** 3,
  gb: 1000 ** 3,
  gib: 1024 ** 3,
  t: 1000 ** 4,
  tb: 1000 ** 4,
  tib: 1024 ** 4,
};

export interface ParsedCommand {
  command: CommandName;
  /** True when the command was named on the command line. */
  explicit: boolean;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

/**
 * Split argv into a command, positional arguments and flags.
 *
 * The legacy invocation (flags only, no subcommand) is still supported.
 */
export function parseCommandLine(argv: string[]): ParsedCommand {
  let command: CommandName | undefined;
  let positionals: string[] = [];
  const flags = new Map<string, string | boolean>();

  const args = [...argv];
  if (args.length > 0 && !args[0]!.startsWith("-")) {
    const candidate = args.shift()!;
    if (!COMMAND_NAMES.has(candidate)) {
      const suggestion = closestCommand(candidate);
      throw new ConfigError([
        `unknown command "${candidate}"${suggestion ? `. Did you mean "${suggestion}"?` : ""}`,
      ]);
    }
    command = candidate as CommandName;
  }

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const body = arg.slice(2);
    const eq = body.indexOf("=");
    const name = eq === -1 ? body : body.slice(0, eq);
    const inlineValue = eq === -1 ? undefined : body.slice(eq + 1);

    if (!FLAG_NAMES.has(name)) {
      throw new ConfigError([`unknown option "--${name}"`]);
    }
    const spec = FLAGS.find((f) => f.name === name)!;
    if (spec.type === "boolean") {
      if (inlineValue !== undefined) {
        const lowered = inlineValue.toLowerCase();
        if (!["true", "false", "1", "0", "yes", "no"].includes(lowered)) {
          throw new ConfigError([`--${name} expects true or false, got "${inlineValue}"`]);
        }
        flags.set(name, ["true", "1", "yes"].includes(lowered));
      } else {
        flags.set(name, true);
      }
      continue;
    }
    let value = inlineValue;
    if (value === undefined) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new ConfigError([`--${name} requires a value`]);
      }
      value = next;
      i++;
    }
    flags.set(name, value);
  }

  // No explicit command: keep the old behaviour. --dry-run is a plan.
  const explicit = command !== undefined;
  if (!command) {
    command = flags.get("dry-run") === true ? "plan" : "sync";
  }

  return { command, explicit, positionals, flags };
}

function closestCommand(input: string): string | undefined {
  let best: string | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const candidate of COMMAND_NAMES) {
    const distance = levenshtein(input, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return bestDistance <= 3 ? best : undefined;
}

function levenshtein(a: string, b: string): number {
  const rows = a.length + 1;
  const cols = b.length + 1;
  const matrix: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i++) matrix[i]![0] = i;
  for (let j = 0; j < cols; j++) matrix[0]![j] = j;
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      matrix[i]![j] = Math.min(
        matrix[i - 1]![j]! + 1,
        matrix[i]![j - 1]! + 1,
        matrix[i - 1]![j - 1]! + cost,
      );
    }
  }
  return matrix[rows - 1]![cols - 1]!;
}

export interface LoadOptions {
  env?: Record<string, string | undefined>;
  cwd?: string;
  /** Ignore config files entirely (used by the tests). */
  noConfigFile?: boolean;
}

export interface LoadedConfig {
  config: Config;
  command: CommandName;
  /** True when the command was named on the command line. */
  explicit: boolean;
  positionals: string[];
  /** The config file that was used, if any. */
  configFile?: string;
  /** Secrets that are stored in plain text in the config file. */
  plaintextSecrets: string[];
}

/**
 * Build a validated configuration from argv, the environment and a config file.
 */
export function loadConfigDetailed(
  argv: string[],
  options: LoadOptions = {},
): LoadedConfig {
  const env = options.env ?? (process.env as Record<string, string | undefined>);
  const cwd = options.cwd ?? process.cwd();
  const parsed = parseCommandLine(argv);

  // 1. The config file.
  let configFile: ParsedConfigFile | undefined;
  let configPath: string | undefined;
  if (!options.noConfigFile) {
    const explicit = typeof parsed.flags.get("config") === "string" ? (parsed.flags.get("config") as string) : undefined;
    configPath = findConfigFile(explicit, env, cwd);
    if (configPath) configFile = readConfigFile(configPath);
  }

  const profileFlag =
    typeof parsed.flags.get("profile") === "string" ? (parsed.flags.get("profile") as string) : undefined;
  const profile = profileFlag ?? configFile?.defaultProfile;

  const fileValues = mergeConfigFile(configFile, profile, env);

  // 2. Flatten everything into one map: defaults < file < env < flags.
  const raw = new Map<string, string | number | boolean>();
  for (const spec of FLAGS) {
    if (spec.default !== undefined) raw.set(spec.name, spec.default);
  }
  for (const [key, value] of Object.entries(fileValues)) {
    raw.set(key, value);
  }
  for (const spec of FLAGS) {
    if (!spec.env) continue;
    const value = env[spec.env];
    if (value !== undefined && value !== "") raw.set(spec.name, value);
  }
  for (const [key, value] of parsed.flags) {
    raw.set(key, value);
  }

  const problems: string[] = [];

  const str = (name: string): string | undefined => {
    const value = raw.get(name);
    if (value === undefined) return undefined;
    if (typeof value === "boolean") return value ? "true" : "false";
    const text = String(value).trim();
    return text === "" ? undefined : text;
  };
  const bool = (name: string): boolean => raw.get(name) === true;
  const num = (name: string): number | undefined => {
    const value = raw.get(name);
    if (value === undefined || typeof value === "boolean") return undefined;
    const parsedValue = Number(value);
    return Number.isFinite(parsedValue) ? parsedValue : undefined;
  };
  const size = (name: string): number | undefined => {
    const value = raw.get(name);
    if (value === undefined || typeof value === "boolean") return undefined;
    try {
      return parseSize(String(value));
    } catch {
      problems.push(`--${name} is not a valid size: "${value}"`);
      return undefined;
    }
  };

  const connectionString = str("azure-connection-string");
  if (!connectionString) {
    problems.push(
      "missing Azure connection string (--azure-connection-string, AZURE_STORAGE_CONNECTION_STRING or the config file)",
    );
  } else if (!/AccountName=/i.test(connectionString) || !/AccountKey=/i.test(connectionString)) {
    problems.push(
      "the Azure connection string must be an account-key connection string containing AccountName= and AccountKey=",
    );
  }

  const container = str("container");
  if (!container) {
    problems.push("missing destination container (--container, AZURE_CONTAINER or the config file)");
  } else {
    const validation = validateContainerName(container);
    if (!validation.ok) problems.push(`invalid container name "${container}": ${validation.reason}`);
  }

  const accessKey = str("s4-access-key");
  if (!accessKey) problems.push("missing S4 access key (--s4-access-key, S4_ACCESS_KEY_ID or the config file)");
  const secretKey = str("s4-secret-key");
  if (!secretKey) problems.push("missing S4 secret key (--s4-secret-key, S4_SECRET_ACCESS_KEY or the config file)");

  const endpoint = str("s4-endpoint") ?? "https://s3.eu-central-1.s4.mega.io";
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      problems.push(`--s4-endpoint must be an http(s) URL, got "${endpoint}"`);
    }
  } catch {
    problems.push(`--s4-endpoint is not a valid URL: "${endpoint}"`);
  }

  const region = str("s4-region") ?? "eu-central-1";
  const bucket = str("bucket");
  if (!bucket) problems.push("missing source bucket (--bucket, S4_BUCKET or the config file)");

  const concurrency = num("concurrency") ?? 64;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 4096) {
    problems.push(`--concurrency must be an integer between 1 and 4096, got ${concurrency}`);
  }

  const singleShotMax = size("single-shot-max") ?? 256 * MIB;
  if (singleShotMax <= 0) problems.push("--single-shot-max must be greater than 0");
  if (singleShotMax > MAX_SINGLE_SHOT_SOURCE) {
    problems.push(
      `--single-shot-max must not exceed 5000 MiB (Azure Put Blob From URL source limit), got ${singleShotMax}`,
    );
  }

  const blockSize = size("block-size") ?? 256 * MIB;
  if (blockSize <= 0) problems.push("--block-size must be greater than 0");
  if (blockSize > MAX_BLOCK_SIZE) problems.push(`--block-size must not exceed 4000 MiB, got ${blockSize}`);

  const tierRaw = str("tier") ?? "Cool";
  const tier = TIERS.find((t) => t.toLowerCase() === tierRaw.toLowerCase());
  if (!tier) problems.push(`--tier must be one of ${TIERS.join(", ")}, got "${tierRaw}"`);

  const archivedRaw = str("archived-blobs") ?? "delete";
  const archivedBlobs = ARCHIVED_POLICIES.find(
    (policy) => policy.toLowerCase() === archivedRaw.toLowerCase(),
  );
  if (!archivedBlobs) {
    problems.push(
      `--archived-blobs must be one of ${ARCHIVED_POLICIES.join(", ")}, got "${archivedRaw}"`,
    );
  }

  const rehydrateRaw = str("rehydrate-priority") ?? "Standard";
  const rehydratePriority = REHYDRATE_PRIORITIES.find(
    (priority) => priority.toLowerCase() === rehydrateRaw.toLowerCase(),
  );
  if (!rehydratePriority) {
    problems.push(
      `--rehydrate-priority must be one of ${REHYDRATE_PRIORITIES.join(", ")}, got "${rehydrateRaw}"`,
    );
  }

  const maxDeletePercent = num("max-delete-percent") ?? 5;
  if (maxDeletePercent < 0 || maxDeletePercent > 100) {
    problems.push(`--max-delete-percent must be between 0 and 100, got ${maxDeletePercent}`);
  }

  const maxAttempts = num("max-attempts") ?? 6;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    problems.push(`--max-attempts must be a positive integer, got ${maxAttempts}`);
  }

  const maxObjectRetries = num("max-object-retries") ?? 3;
  if (!Number.isInteger(maxObjectRetries) || maxObjectRetries < 0) {
    problems.push(
      `--max-object-retries must be a non-negative integer, got ${maxObjectRetries}`,
    );
  }

  const presignExpirySeconds = num("presign-expiry") ?? 3600;
  if (presignExpirySeconds < 60 || presignExpirySeconds > 604800) {
    problems.push(`--presign-expiry must be between 60 and 604800 seconds, got ${presignExpirySeconds}`);
  }

  const outputRaw = (str("output") ?? "text").toLowerCase();
  if (outputRaw !== "text" && outputRaw !== "json") {
    problems.push(`--output must be "text" or "json", got "${outputRaw}"`);
  }

  const styleRaw = (str("s4-style") ?? "virtual").toLowerCase();
  if (styleRaw !== "path" && styleRaw !== "virtual") {
    problems.push(`--s4-style must be "path" or "virtual", got "${styleRaw}"`);
  }

  const prefix = str("prefix");
  const destPrefix = str("dest-prefix");

  // These commands do not need a valid configuration.
  const configurationFree: CommandName[] = ["help", "init", "status", "completions"];
  if (
    bool("help") ||
    bool("version") ||
    configurationFree.includes(parsed.command)
  ) {
    return {
      config: buildConfig({
        connectionString: "",
        container: "",
        accessKey: "",
        secretKey: "",
        endpoint,
        region,
        bucket: "",
        concurrency,
        singleShotMax,
        blockSize,
        tier: tier ?? "Cool",
        archivedBlobs: archivedBlobs ?? "delete",
        rehydratePriority: rehydratePriority ?? "Standard",
        maxDeletePercent,
        maxAttempts,
        maxObjectRetries,
        presignExpirySeconds,
        output: (outputRaw === "json" ? "json" : "text") as "text" | "json",
    s4Style: (styleRaw === "path" ? "path" : "virtual") as "path" | "virtual",
        bools: {
          help: bool("help"),
          version: bool("version"),
          yes: bool("yes"),
          progress: !bool("no-progress"),
          quiet: bool("quiet"),
          write: bool("write"),
          delete: bool("delete"),
          dryRun: bool("dry-run"),
          verify: bool("verify"),
          recopyUnknown: bool("recopy-unknown"),
        },
      }),
      command: parsed.command,
      explicit: parsed.explicit,
      positionals: parsed.positionals,
      plaintextSecrets: [],
    };
  }

  if (problems.length > 0) throw new ConfigError(problems);

  const config = buildConfig({
    connectionString: connectionString!,
    container: container!,
    accessKey: accessKey!,
    secretKey: secretKey!,
    endpoint: endpoint.replace(/\/+$/, ""),
    region,
    bucket: bucket!,
    concurrency,
    singleShotMax,
    blockSize,
    tier: tier!,
    archivedBlobs: archivedBlobs!,
    rehydratePriority: rehydratePriority!,
    maxDeletePercent,
    maxAttempts,
    maxObjectRetries,
    presignExpirySeconds,
    output: outputRaw === "json" ? "json" : "text",
    s4Style: (styleRaw === "path" ? "path" : "virtual") as "path" | "virtual",
    bools: {
      help: false,
      version: false,
      yes: bool("yes"),
      progress: !bool("no-progress"),
      quiet: bool("quiet"),
      write: bool("write"),
      delete: bool("delete"),
      dryRun: bool("dry-run"),
      verify: bool("verify"),
      recopyUnknown: bool("recopy-unknown"),
    },
  });
  if (prefix !== undefined) config.prefix = prefix;
  if (destPrefix !== undefined) config.destPrefix = destPrefix;
  const logFile = str("log-file");
  if (logFile !== undefined) config.logFile = logFile;
  if (profile !== undefined) config.profile = profile;
  if (configPath !== undefined) config.configFile = configPath;

  return {
    config,
    command: parsed.command,
    explicit: parsed.explicit,
    positionals: parsed.positionals,
    plaintextSecrets: plaintextSecrets(configFile),
  };
}

function buildConfig(input: {
  connectionString: string;
  container: string;
  accessKey: string;
  secretKey: string;
  endpoint: string;
  region: string;
  bucket: string;
  concurrency: number;
  singleShotMax: number;
  blockSize: number;
  tier: Tier;
  archivedBlobs: ArchivedPolicy;
  rehydratePriority: RehydratePriority;
  maxDeletePercent: number;
  maxAttempts: number;
  maxObjectRetries: number;
  presignExpirySeconds: number;
  output: "text" | "json";
  s4Style: "path" | "virtual";
  bools: {
    help: boolean;
    version: boolean;
    yes: boolean;
    progress: boolean;
    quiet: boolean;
    write: boolean;
    delete: boolean;
    dryRun: boolean;
    verify: boolean;
    recopyUnknown: boolean;
  };
}): Config {
  return {
    azureConnectionString: input.connectionString,
    container: input.container,
    s4AccessKeyId: input.accessKey,
    s4SecretAccessKey: input.secretKey,
    s4Endpoint: input.endpoint,
    s4Region: input.region,
    bucket: input.bucket,
    concurrency: input.concurrency,
    singleShotMax: input.singleShotMax,
    blockSize: input.blockSize,
    tier: input.tier,
    archivedBlobs: input.archivedBlobs,
    rehydratePriority: input.rehydratePriority,
    delete: input.bools.delete,
    maxDeletePercent: input.maxDeletePercent,
    dryRun: input.bools.dryRun,
    verify: input.bools.verify,
    recopyUnknown: input.bools.recopyUnknown,
    maxAttempts: input.maxAttempts,
    maxObjectRetries: input.maxObjectRetries,
    presignExpirySeconds: input.presignExpirySeconds,
    output: input.output,
    s4Style: input.s4Style,
    help: input.bools.help,
    version: input.bools.version,
    yes: input.bools.yes,
    progress: input.bools.progress,
    quiet: input.bools.quiet,
    write: input.bools.write,
  };
}

/**
 * Backwards compatible helper: just the configuration.
 */
export function loadConfig(argv: string[], options: LoadOptions = {}): Config {
  return loadConfigDetailed(argv, options).config;
}

// ---------------------------------------------------------------------- help

function flagColumn(flag: FlagSpec): string {
  const name = `--${flag.name}`;
  switch (flag.type) {
    case "boolean":
      return name;
    case "number":
    case "size":
      return `${name} <n>`;
    default:
      return `${name} <value>`;
  }
}

function renderFlagTable(flags: FlagSpec[]): string {
  const rows = flags.map((flag) => [flagColumn(flag), flag.help ?? ""] as const);
  const width = Math.max(0, ...rows.map((row) => row[0].length));
  return rows.map((row) => `  ${row[0].padEnd(width)}  ${row[1]}`).join("\n");
}

/**
 * The main help text.
 */
export function helpText(): string {
  const width = Math.max(...COMMANDS.map((c) => c.name.length));
  const commands = COMMANDS.map(
    (command) => `  ${command.name.padEnd(width)}  ${command.description}`,
  ).join("\n");

  return `
s4-to-az - server-side incremental copy from MEGA S4 to Azure Blob Storage

Usage:
  s4-to-az <command> [options]

Commands:
${commands}

Common options:
${renderFlagTable(FLAGS.filter((f) => f.name !== "help" && f.name !== "version"))}

  --help                 Show this help
  --version              Show the version

Examples:
  s4-to-az init                      Create a config file interactively
  s4-to-az plan --profile prod       Show what would change
  s4-to-az sync --profile prod       Copy the changed objects
  s4-to-az sync --all-profiles       Copy the changed objects of every profile
  s4-to-az doctor                    Check the setup
  s4-to-az explain videos/clip.mp4   Why would this key be copied?


Configuration:
  Flags beat environment variables, which beat the config file, which beats
  the built-in defaults. The config file is looked up in this order:

    1. --config <path>
    2. $S4TOAZ_CONFIG
    3. ./s4-to-az.toml
    4. $XDG_CONFIG_HOME/s4-to-az/config.toml
    5. ~/.config/s4-to-az/config.toml

  A config file can hold several profiles:

    default_profile = "prod"

    [profiles.prod]
    bucket = "production-media"
    container = "media-backup"
    s4_secret_key_env = "S4_SECRET_ACCESS_KEY"

  Secrets can be kept out of the config file with "<option>_env" (read from an
  environment variable) or with "credentials_file" (a file with key = value
  lines).

  --all-profiles runs the command once per profile, in the order the profiles
  are declared, one after another. It works with sync, plan, verify, doctor
  and explain, cannot be combined with --profile, and needs a config file.
  A profile that fails does not stop the others; the exit code is the most
  severe one (2 over 3 over 1). With --log-file every profile gets its own
  file ("s4-to-az.ndjson" -> "s4-to-az.<profile>.ndjson").

Exit codes:
  0 success, 1 some objects failed, 2 configuration or preflight error,
  3 verify mismatch.

Archived destination blobs:
  Azure refuses to overwrite (or to re-tag) a blob in the Archive tier, so a
  changed object whose destination blob is archived needs a decision:

    --archived-blobs=delete     (default) delete the archived blob and copy the
                                source over it right away. Fast, but the old
                                blob is gone unless the container has blob
                                versioning or soft delete, and Azure may charge
                                an early deletion fee.
    --archived-blobs=rehydrate  ask Azure to rehydrate the blob to Hot and
                                re-copy it on a later run. Nothing is lost, but
                                rehydration can take hours.
    --archived-blobs=skip       leave the blob alone and report the object as
                                failed.

  --rehydrate-priority=High asks for a faster (more expensive) rehydration.
`;
}

/**
 * The help text of a single command.
 */
export function commandHelpText(command: CommandName): string {
  const spec = COMMANDS.find((c) => c.name === command);
  if (!spec) return helpText();
  const lines = [
    "",
    `s4-to-az ${spec.name} - ${spec.description}`,
    "",
  ];
  if (spec.details) {
    lines.push(spec.details, "");
  }
  if (spec.argument) {
    lines.push("Usage:", `  s4-to-az ${spec.name} ${spec.argument} [options]`, "");
  }
  lines.push("Options:", renderFlagTable(FLAGS.filter((f) => f.name !== "help" && f.name !== "version")), "");
  lines.push("Run 's4-to-az --help' for the full command list.");
  return lines.join("\n");
}
