import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/cli.ts";
import { Logger } from "../src/log.ts";
import { runCompletions, runDoctor, runExplain, runStatus } from "../src/commands.ts";
import { writeRunState } from "../src/state.ts";
import { startMockAzure, startMockS4, type MockAzure, type MockS4 } from "./helpers/mock-servers.ts";

let s4: MockS4;
let azure: MockAzure;

/** Capture what a function writes to stdout. */
async function capture(fn: () => Promise<number> | number): Promise<{ code: number; output: string }> {
  const original = process.stdout.write.bind(process.stdout);
  let output = "";
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
    return true;
  }) as typeof process.stdout.write;
  try {
    const code = await fn();
    return { code, output };
  } finally {
    process.stdout.write = original;
  }
}

function makeConfig(): ReturnType<typeof loadConfig> {
  return loadConfig(
    [
      "--azure-connection-string",
      azure.connectionString,
      "--container",
      "dest",
      "--s4-access-key",
      "key",
      "--s4-secret-key",
      "secret",
      "--s4-endpoint",
      s4.url,
      "--s4-region",
      "eu-central-1",
      "--bucket",
      "test-bucket",
    ],
    { env: {}, noConfigFile: true },
  );
}

beforeAll(() => {
  s4 = startMockS4({ bucket: "test-bucket" });
  azure = startMockAzure();
  s4.put("a.txt", "hello");
});

afterAll(() => {
  s4.close();
  azure.close();
});

describe("s4-to-az doctor", () => {
  test("reports the checks and succeeds", async () => {
    const { code, output } = await capture(() => runDoctor(makeConfig(), new Logger({})));
    expect(code).toBe(0);
    expect(output).toContain("S4 credentials");
    expect(output).toContain("Ranged GET");
    expect(output).toContain("Everything looks good.");
  });

  test("can produce JSON", async () => {
    const config = makeConfig();
    config.output = "json";
    const { output } = await capture(() => runDoctor(config, new Logger({})));
    const parsed = JSON.parse(output);
    expect(Array.isArray(parsed.checks)).toBe(true);
    expect(parsed.checks.length).toBeGreaterThan(3);
  });
});

describe("s4-to-az status", () => {
  test("says so when there is no previous run", async () => {
    const env = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "s4-to-az-state-")) };
    const { code, output } = await capture(() => runStatus(makeConfig(), env));
    expect(code).toBe(0);
    expect(output).toContain("No previous run");
  });

  test("shows the last run", async () => {
    const env = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "s4-to-az-state-")) };
    writeRunState(
      {
        ts: new Date().toISOString(),
        command: "sync",
        bucket: "test-bucket",
        container: "dest",
        copiedNew: 3,
        copiedChanged: 1,
        adopted: 0,
        skipped: 10,
        deleted: 0,
        failed: 0,
        bytes: 1234,
        elapsedMs: 5000,
        exitCode: 0,
      },
      env,
    );
    const { output } = await capture(() => runStatus(makeConfig(), env));
    expect(output).toContain("copied:");
    expect(output).toContain("3 new");
  });
});

describe("s4-to-az explain", () => {
  test("explains a key that does not exist yet", async () => {
    const { code, output } = await capture(() => runExplain(makeConfig(), "a.txt"));
    expect(code).toBe(0);
    expect(output).toContain("Explain: a.txt");
    expect(output).toContain("copy");
  });

  test("needs a key", async () => {
    const { code } = await capture(() => runExplain(makeConfig(), undefined));
    expect(code).toBe(2);
  });
});

describe("s4-to-az completions", () => {
  test("prints a script for every supported shell", async () => {
    for (const shell of ["bash", "zsh", "fish"]) {
      const { code, output } = await capture(() => runCompletions(shell));
      expect(code).toBe(0);
      expect(output.length).toBeGreaterThan(50);
      expect(output).toContain("s4-to-az");
    }
  });

  test("lists the commands", async () => {
    const { output } = await capture(() => runCompletions("bash"));
    expect(output).toContain("sync");
    expect(output).toContain("doctor");
    expect(output).toContain("--bucket");
  });

  test("rejects an unknown shell", async () => {
    const { code } = await capture(() => runCompletions("tcsh"));
    expect(code).toBe(2);
  });
});

describe("s4-to-az init", () => {
  test("renders a config file", async () => {
    const { buildConfigToml } = await import("../src/init.ts");
    const toml = buildConfigToml({
      bucket: "media",
      container: "backup",
      s4Endpoint: "https://s3.eu-central-1.s4.mega.io",
      s4Region: "eu-central-1",
      s4AccessKey: "key",
      s4SecretKeyEnv: "S4_SECRET_ACCESS_KEY",
      azureConnectionString: "DefaultEndpointsProtocol=https;AccountName=a;AccountKey=b",
      tier: "Cool",
    });
    expect(toml).toContain('bucket = "media"');
    expect(toml).toContain('s4_secret_key_env = "S4_SECRET_ACCESS_KEY"');
    expect(toml).not.toContain("s4_secret_key =");
    // The generated file must be valid TOML that the CLI can read back.
    const parsed = Bun.TOML.parse(toml) as {
      profiles: Record<string, Record<string, string>>;
    };
    expect(parsed.profiles.default!.bucket).toBe("media");
    expect(parsed.profiles.default!.tier).toBe("Cool");
  });

  test("can store the secret in the file", async () => {
    const { buildConfigToml } = await import("../src/init.ts");
    const toml = buildConfigToml({
      bucket: "media",
      container: "backup",
      s4Endpoint: "https://s3.eu-central-1.s4.mega.io",
      s4Region: "eu-central-1",
      s4AccessKey: "key",
      s4SecretKey: "secret",
      azureConnectionString: "DefaultEndpointsProtocol=https;AccountName=a;AccountKey=b",
      prefix: "videos/",
      tier: "Hot",
    });
    expect(toml).toContain('s4_secret_key = "secret"');
    expect(toml).toContain('prefix = "videos/"');
    const parsed = Bun.TOML.parse(toml) as {
      profiles: Record<string, Record<string, string>>;
    };
    expect(parsed.profiles.default!.prefix).toBe("videos/");
  });
});
