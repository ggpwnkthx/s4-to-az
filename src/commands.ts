/**
 * The commands that do not copy anything: doctor, status, explain and
 * completions, plus the confirmation prompt used before deletions.
 */

import { confirm, isCancel } from "@clack/prompts";
import { Azure } from "./azure.ts";
import { S4 } from "./s4.ts";
import type { Config } from "./cli.ts";
import { COMMANDS, FLAGS } from "./cli.ts";
import { blobNameForKey, guessContentType } from "./encoding.ts";
import { computeBlockSize, normalizeEtag, planBlocks } from "./blocks.ts";
import { EMPTY_PAYLOAD_SHA256, UNSIGNED_PAYLOAD } from "./sigv4.ts";
import { classify, isArchivedBlob, type AzureBlobInfo, type S4Object } from "./plan.ts";
import { readRunState } from "./state.ts";
import { formatBytes, formatDuration } from "./progress.ts";
import type { Logger } from "./log.ts";

export const EXIT_SUCCESS = 0;
export const EXIT_FAILURES = 1;
export const EXIT_CONFIG = 2;

interface Check {
  name: string;
  ok: boolean;
  detail: string;
  hint?: string;
}

/**
 * The Azure region that pairs best with an S4 region.
 */
const REGION_HINTS: Record<string, string> = {
  "eu-central-1": "westeurope",
  "eu-central-2": "westeurope",
  "ca-central-1": "canadacentral",
  "ca-west-1": "canadawest",
};

export function suggestedAzureRegion(s4Region: string): string | undefined {
  const normalized = s4Region.toLowerCase();
  return REGION_HINTS[normalized];
}

/**
 * `s4-to-az doctor` - check the setup without changing anything.
 */
export async function runDoctor(config: Config, logger: Logger): Promise<number> {
  const checks: Check[] = [];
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

  // 0. A secret that is the access key id is always a paste error.
  if (config.s4SecretAccessKey === config.s4AccessKeyId) {
    checks.push({
      name: "S4 secret",
      ok: false,
      detail: "the secret access key is identical to the access key id",
      hint: "The secret is a different value - it was probably pasted into both fields.",
    });
  }

  // 1. S4 credentials.
  try {
    const page = await s4.listPage(config.prefix, 1);
    checks.push({
      name: "S4 credentials",
      ok: true,
      detail: `listed bucket "${config.bucket}" at ${config.s4Endpoint}`,
    });
    void page;
  } catch (error) {
    checks.push({
      name: "S4 credentials",
      ok: false,
      detail: `cannot list bucket "${config.bucket}": ${describe(error)}`,
      hint: "Check --s4-access-key, --s4-secret-key and --s4-endpoint.",
    });
  }

  // 2. Azure access.
  let azureRegion: string | undefined;
  try {
    const exists = await azure.containerExists();
    checks.push({
      name: "Azure access",
      ok: true,
      detail: exists
        ? `container "${config.container}" exists in account ${azure.accountName}`
        : `container "${config.container}" does not exist yet, it would be created`,
    });
  } catch (error) {
    checks.push({
      name: "Azure access",
      ok: false,
      detail: `cannot reach account ${azure.accountName}: ${describe(error)}`,
      hint: "Check --azure-connection-string and the container name.",
    });
  }

  // 3. Region pairing.
  const suggestion = suggestedAzureRegion(config.s4Region);
  if (suggestion) {
    checks.push({
      name: "Region pairing",
      ok: true,
      detail: `S4 is in ${config.s4Region}, an Azure storage account in ${suggestion} is closest`,
      hint: `Put the storage account in ${suggestion} to keep the transfer fast and cheap.`,
    });
  }
  void azureRegion;

  // 4. Ranged GET support on presigned URLs (read only).
  try {
    const page = await s4.listPage(config.prefix, 10);
    const candidates = page.filter((object) => object.size > 0);
    if (candidates.length === 0) {
      checks.push({
        name: "Ranged GET",
        ok: true,
        detail: "skipped, the bucket has no object to test with",
      });
    } else {
      candidates.sort((a, b) => a.size - b.size);
      const probe = candidates[0]!;
      let ok = false;
      let detail = "";
      const variants = [UNSIGNED_PAYLOAD, EMPTY_PAYLOAD_SHA256] as const;
      for (const payloadHash of variants) {
        const presign = s4.presignGet(probe.key, 600, payloadHash);
        const response = await fetch(presign.url, { headers: { Range: "bytes=0-0" } });
        const body = response.status === 206 ? "" : await response.text().catch(() => "");
        const contentRange = response.headers.get("content-range");
        if (response.status === 206 && contentRange?.startsWith("bytes 0-0/")) {
          ok = true;
          detail = `S4 answers ranged GETs on presigned URLs (${probe.key})`;
          break;
        }
        const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
        detail = `the presigned URL was rejected: HTTP ${response.status} ${code ?? response.statusText}`;
      }
      checks.push(
        ok
          ? { name: "Ranged GET", ok: true, detail }
          : {
              name: "Ranged GET",
              ok: false,
              detail,
              hint: "Azure fetches the objects with such a URL, so the copy would fail too. Check the secret access key and that --s4-region matches --s4-endpoint.",
            },
      );
    }
  } catch (error) {
    checks.push({
      name: "Ranged GET",
      ok: false,
      detail: describe(error),
      hint: "Check that the S4 access key can read objects.",
    });
  }

  // 5. The copy path itself (optional, it writes).
  if (config.write) {
    try {
      const page = await s4.listPage(config.prefix, 10);
      const candidates = page.filter((object) => object.size > 0 && object.size <= 64 * 1024 * 1024);
      if (candidates.length === 0) {
        checks.push({
          name: "Copy from URL",
          ok: true,
          detail: "skipped, no small object to test with",
        });
      } else {
        candidates.sort((a, b) => a.size - b.size);
        const probe = candidates[0]!;
        const presign = s4.presignGet(probe.key, 600, UNSIGNED_PAYLOAD);
        const temp = `s4-to-az-doctor/${probe.key}`;
        try {
          await azure.putBlobFromUrl(temp, presign.url, probe.size, {
            metadata: { s4etag: normalizeEtag(probe.etag) },
            tier: config.tier,
          });
          const properties = await azure.getProperties(temp);
          checks.push({
            name: "Copy from URL",
            ok: properties.size === probe.size,
            detail:
              properties.size === probe.size
                ? `Azure pulled ${probe.size} bytes from S4 directly`
                : `expected ${probe.size} bytes, Azure stored ${properties.size}`,
            hint:
              properties.size === probe.size
                ? undefined
                : "The source did not report a usable Content-Length.",
          });
        } finally {
          await azure.deleteBlob(temp).catch(() => undefined);
        }
      }
    } catch (error) {
      checks.push({
        name: "Copy from URL",
        ok: false,
        detail: describe(error),
        hint: "Azure could not reach the presigned URL.",
      });
    }
  } else {
    checks.push({
      name: "Copy from URL",
      ok: true,
      detail: "not tested (run 's4-to-az doctor --write' to test it)",
    });
  }

  const failed = checks.filter((check) => !check.ok);
  if (config.output === "json") {
    process.stdout.write(`${JSON.stringify({ checks }, null, 2)}\n`);
  } else {
    const lines = ["", "Doctor", "------"];
    for (const check of checks) {
      lines.push(`  ${check.ok ? "✓" : "✗"} ${check.name}: ${check.detail}`);
      if (!check.ok && check.hint) lines.push(`      → ${check.hint}`);
      else if (check.hint) lines.push(`      → ${check.hint}`);
    }
    lines.push("");
    lines.push(failed.length === 0 ? "  Everything looks good." : `  ${failed.length} check(s) failed.`);
    lines.push("");
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  logger.info("doctor.done", { checks: checks.length, failed: failed.length });
  return failed.length === 0 ? EXIT_SUCCESS : EXIT_FAILURES;
}

/**
 * `s4-to-az status` - what happened the last time.
 */
export async function runStatus(
  config: Config,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  // A "--all-profiles" run keeps one record per profile; fall back to the
  // global record written by a single-profile run.
  const state = readRunState(env, config.profile);
  if (!state) {
    if (config.output === "json") {
      process.stdout.write(`${JSON.stringify({ lastRun: null }, null, 2)}\n`);
    } else {
      process.stdout.write("No previous run was recorded.\n");
    }
    return EXIT_SUCCESS;
  }

  if (config.output === "json") {
    process.stdout.write(`${JSON.stringify({ lastRun: state }, null, 2)}\n`);
    return EXIT_SUCCESS;
  }

  const lines = [
    "",
    "Last run",
    "--------",
    `  when:          ${new Date(state.ts).toLocaleString()}`,
    `  command:       ${state.command}`,
    `  profile:       ${state.profile ?? "(none)"}`,
    `  bucket:        ${state.bucket}`,
    `  container:     ${state.container}`,
    `  copied:        ${state.copiedNew} new, ${state.copiedChanged} changed`,
    `  adopted:       ${state.adopted}`,
    `  unchanged:     ${state.skipped}`,
    `  deleted:       ${state.deleted}`,
    `  failed:        ${state.failed}`,
    ...(state.pendingRehydration
      ? [`  awaiting rehydration: ${state.pendingRehydration}`]
      : []),
    `  bytes:         ${formatBytes(state.bytes)}`,
    `  elapsed:       ${formatDuration(state.elapsedMs)}`,
    `  exit code:     ${state.exitCode}`,
  ];
  if (state.failedKeys?.length) {
    lines.push("  failed keys:");
    for (const failure of state.failedKeys.slice(0, 20)) {
      lines.push(`    ${failure.key}: ${failure.reason}`);
    }
  }
  lines.push("");
  process.stdout.write(`${lines.join("\n")}\n`);
  return EXIT_SUCCESS;
}

/**
 * `s4-to-az explain <key>` - what would happen to one key.
 */
export async function runExplain(config: Config, key: string | undefined): Promise<number> {
  if (!key) {
    process.stderr.write("Error: explain needs a key: s4-to-az explain <key>\n");
    return EXIT_CONFIG;
  }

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

  // The key may be given with or without the prefix.
  const candidates = config.prefix ? [key, `${config.prefix}${key}`] : [key];
  let source: S4Object | undefined;
  let sourceKey: string | undefined;
  for (const candidate of candidates) {
    try {
      const head = await s4.head(candidate);
      source = { key: candidate, size: head.size, etag: head.etag, lastModified: head.lastModified };
      sourceKey = candidate;
      break;
    } catch {
      continue;
    }
  }

  const blobName = sourceKey
    ? blobNameForKey(sourceKey, config.destPrefix)
    : blobNameForKey(key, config.destPrefix);

  let blob: AzureBlobInfo | undefined;
  try {
    blob = await azure.getProperties(blobName);
  } catch {
    blob = undefined;
  }

  const decision = source ? classify(source, blob) : undefined;
  const action =
    decision === "new"
      ? "copy (the blob does not exist yet)"
      : decision === "changed"
        ? "copy (the content differs)"
        : decision === "adopt"
          ? "adopt (record the sync metadata, do not copy)"
          : decision === "unchanged"
            ? "skip (already in sync)"
            : "unknown";

  const copyMethod =
    source && source.size <= config.singleShotMax
      ? `one Put Blob From URL (${formatBytes(source.size)})`
      : source
        ? `${planBlocks(source.size, computeBlockSize(source.size, config.blockSize)).length} blocks of ${formatBytes(
            computeBlockSize(source.size, config.blockSize),
          )} (Put Block From URL + Put Block List)`
        : "-";

  const lines = [
    "",
    `Explain: ${key}`,
    "-------------------",
    `  source key:       ${sourceKey ?? "(not found in the bucket)"}`,
  ];
  if (source) {
    lines.push(`  size:             ${formatBytes(source.size)} (${source.size} bytes)`);
    lines.push(`  etag:             ${normalizeEtag(source.etag)}`);
    lines.push(`  last modified:    ${source.lastModified}`);
    lines.push(`  content type:     ${guessContentType(source.key)}`);
  }
  lines.push(`  destination blob: ${blobName}`);
  if (blob) {
    lines.push(`  blob size:        ${formatBytes(blob.size)} (${blob.size} bytes)`);
    lines.push(`  blob tier:        ${blob.accessTier ?? "(unknown)"}`);
    lines.push(`  blob etag meta:   ${blob.metadata?.s4etag ?? "(none)"}`);
    lines.push(`  blob size meta:   ${blob.metadata?.s4size ?? "(none)"}`);
    lines.push(`  blob modified:    ${blob.metadata?.s4lastmodified ?? "(none)"}`);
  } else {
    lines.push("  blob size:        (the blob does not exist)");
  }
  lines.push(`  decision:         ${action}`);
  if (blob && isArchivedBlob(blob) && (decision === "changed" || decision === "adopt")) {
    lines.push(
      "  note:             Azure cannot write to an archived blob. It is handled by" +
        ` --archived-blobs=${config.archivedBlobs} (delete | rehydrate | skip).`,
    );
  }
  lines.push(`  copy method:      ${copyMethod}`);
  lines.push("");
  process.stdout.write(`${lines.join("\n")}\n`);
  return EXIT_SUCCESS;
}

/**
 * `s4-to-az completions <shell>` - a completion script for the shell.
 */
export function runCompletions(shell: string | undefined): number {
  const commands = COMMANDS.map((command) => command.name);
  const flags = FLAGS.map((flag) => `--${flag.name}`);

  if (shell === "bash") {
    const script = `# s4-to-az bash completion
_s4_to_az_completions() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  if [ "\$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "${commands.join(" ")}" -- "\$cur") )
    return 0
  fi
  case "\$prev" in
    completions) COMPREPLY=( $(compgen -W "bash zsh fish" -- "\$cur") ); return 0 ;;
    explain) COMPREPLY=( $(compgen -f -- "\$cur") ); return 0 ;;
  esac
  if [[ "\$cur" == -* ]]; then
    COMPREPLY=( $(compgen -W "${flags.join(" ")}" -- "\$cur") )
  fi
  return 0
}
complete -F _s4_to_az_completions s4-to-az
`;
    process.stdout.write(script);
    return EXIT_SUCCESS;
  }

  if (shell === "zsh") {
    const script = `#compdef s4-to-az
_s4_to_az() {
  local -a commands flags
  commands=(${commands.join(" ")})
  flags=(${flags.join(" ")})
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case "\${words[2]}" in
    completions) _values 'shell' bash zsh fish ;;
    *) _describe 'option' flags ;;
  esac
}
compdef _s4_to_az s4-to-az
`;
    process.stdout.write(script);
    return EXIT_SUCCESS;
  }

  if (shell === "fish") {
    const lines = [
      "complete -c s4-to-az -f",
      ...commands.map((command) => `complete -c s4-to-az -n "__fish_use_subcommand" -a ${command}`),
      ...flags.map((flag) => `complete -c s4-to-az -l ${flag.replace(/^--/, "")}`),
      'complete -c s4-to-az -n "__fish_seen_subcommand_from completions" -a "bash zsh fish"',
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
    return EXIT_SUCCESS;
  }

  process.stderr.write("Error: completions needs a shell: bash, zsh or fish\n");
  return EXIT_CONFIG;
}

/**
 * Ask the user to confirm a destructive operation.
 *
 * Returns true when the operation may proceed. Non interactive runs and
 * --yes always proceed.
 */
export async function confirmDestructive(
  question: string,
  details: string[],
  assumeYes: boolean,
  interactive: boolean,
): Promise<boolean> {
  if (assumeYes) return true;
  if (!interactive) {
    process.stderr.write(
      `Refusing to continue: ${question}\n${details.join("\n")}\n` +
        "Re-run with --yes to confirm (or run it from an interactive terminal).\n",
    );
    return false;
  }

  process.stdout.write(`\n${question}\n`);
  for (const detail of details) process.stdout.write(`  ${detail}\n`);
  const answer = await confirm({ message: "Continue?" });
  if (isCancel(answer)) return false;
  return answer;
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
