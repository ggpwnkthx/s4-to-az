/**
 * "--all-profiles" against the in-process mock S4 and mock Azure servers.
 *
 * The app is started as a real process, so this covers the fan-out loop, the
 * per-profile log files, the per-profile run state and the aggregated exit
 * code.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startMockAzure, startMockS4, type MockAzure, type MockS4 } from "./helpers/mock-servers.ts";

const MiB = 1024 * 1024;

let s4: MockS4;
let azure: MockAzure;

beforeAll(() => {
  s4 = startMockS4({ bucket: "test-bucket" });
  azure = startMockAzure();
  s4.put("small.txt", "hello world");
});

afterAll(() => {
  s4.close();
  azure.close();
});

interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Start the app in a scratch directory with a clean environment. */
function spawnApp(args: string[], dir: string): Promise<RunResult> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: dir,
    XDG_STATE_HOME: join(dir, "state"),
    XDG_CONFIG_HOME: join(dir, "config"),
  };
  // The environment beats the config file, so no stray S4/AZURE variable may
  // leak into the test.
  for (const key of Object.keys(env)) {
    if (/^(S4_|AZURE_|S4TOAZ_)/.test(key)) delete env[key];
  }

  const script = join(process.cwd(), "src", "index.ts");
  const child = Bun.spawn(["bun", "run", script, ...args], {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  return Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
}

function writeConfig(dir: string): string {
  const path = join(dir, "s4-to-az.toml");
  writeFileSync(
    path,
    `
[defaults]
s4_endpoint = "${s4.url}"
s4_region = "eu-central-1"
s4_access_key = "test-key"
s4_secret_key = "test-secret"
azure_connection_string = "${azure.connectionString}"
single_shot_max = "${MiB}"
block_size = "${MiB}"
concurrency = 2

[profiles.alpha]
bucket = "test-bucket"
container = "alpha"
dest_prefix = "alpha/"

[profiles.beta]
bucket = "test-bucket"
container = "beta"
dest_prefix = "beta/"

# An invalid container name: this profile must fail with a configuration
# error without stopping the others.
[profiles.broken]
bucket = "test-bucket"
container = "Not_A_Valid_Name"
`,
  );
  return path;
}

describe("--all-profiles", () => {
  test("runs every profile, keeps going after a failure and aggregates the exit code", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-all-run-"));
    const config = writeConfig(dir);
    const logFile = join(dir, "s4-to-az.ndjson");

    const result = await spawnApp(
      [
        "sync",
        "--all-profiles",
        "--config",
        config,
        "--no-progress",
        "--log-file",
        logFile,
      ],
      dir,
    );

    // The broken profile makes the run exit with a configuration error.
    expect(result.exitCode).toBe(2);

    // Every profile was visited, in declaration order.
    expect(result.stdout).toContain('profile "alpha"');
    expect(result.stdout).toContain('profile "beta"');
    expect(result.stdout).toContain('profile "broken"');
    expect(result.stdout.indexOf('profile "alpha"')).toBeLessThan(
      result.stdout.indexOf('profile "beta"'),
    );
    expect(result.stdout).toContain("All profiles");

    // The good profiles really copied, each into its own container and scope.
    expect(azure.blob("alpha/small.txt")?.content.length).toBe(11);
    expect(azure.blob("beta/small.txt")?.content.length).toBe(11);

    // Every profile got its own log file.
    expect(existsSync(join(dir, "s4-to-az.alpha.ndjson"))).toBe(true);
    expect(existsSync(join(dir, "s4-to-az.beta.ndjson"))).toBe(true);
    expect(existsSync(logFile)).toBe(false);

    // ... and its own run state, so "status --profile" stays meaningful.
    expect(existsSync(join(dir, "state", "s4-to-az", "profiles", "alpha.json"))).toBe(true);
    expect(existsSync(join(dir, "state", "s4-to-az", "profiles", "beta.json"))).toBe(true);
    expect(existsSync(join(dir, "state", "s4-to-az", "last-run.json"))).toBe(false);
  }, 60_000);

  test("refuses to be combined with --profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-all-run-"));
    const config = writeConfig(dir);
    const result = await spawnApp(
      ["sync", "--all-profiles", "--profile", "alpha", "--config", config],
      dir,
    );
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--all-profiles cannot be combined with --profile");
  }, 30_000);

  test("refuses a command that does not touch a bucket/container pair", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-all-run-"));
    const config = writeConfig(dir);
    const result = await spawnApp(["status", "--all-profiles", "--config", config], dir);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('--all-profiles cannot be used with "status"');
  }, 30_000);

  test("needs a config file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-all-run-"));
    const result = await spawnApp(["sync", "--all-profiles"], dir);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("--all-profiles needs a config file");
  }, 30_000);
});
