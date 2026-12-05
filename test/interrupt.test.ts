/**
 * Interrupt test: the app is started as a real process, killed with SIGINT
 * in the middle of a multi-block copy and then re-run. The second run must
 * reuse the blocks that Azure already staged.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/cli.ts";
import { Logger } from "../src/log.ts";
import { run } from "../src/index.ts";
import { startMockAzure, startMockS4, type MockAzure, type MockS4 } from "./helpers/mock-servers.ts";

const MiB = 1024 * 1024;

let s4: MockS4;
let azure: MockAzure;

function args(extra: string[] = []): string[] {
  return [
    "--azure-connection-string",
    azure.connectionString,
    "--container",
    "dest",
    "--s4-access-key",
    "test-key",
    "--s4-secret-key",
    "test-secret",
    "--s4-endpoint",
    s4.url,
    "--s4-region",
    "eu-central-1",
    "--bucket",
    "test-bucket",
    "--single-shot-max",
    `${MiB}`,
    "--block-size",
    `${MiB}`,
    "--concurrency",
    "2",
    ...extra,
  ];
}

beforeAll(() => {
  s4 = startMockS4({ bucket: "test-bucket" });
  azure = startMockAzure();
  s4.put("huge.bin", new Uint8Array(8 * MiB).fill(3));
});

afterAll(() => {
  s4.close();
  azure.close();
});

describe("interrupting a copy", () => {
  test("SIGINT stops the run and a re-run resumes the copy", async () => {
    // Make every block take a while so we can interrupt in the middle.
    azure.setBlockDelay(400);

    // Run in an empty directory so that no config file is picked up.
    const cwd = mkdtempSync(join(tmpdir(), "s4-to-az-run-"));
    const script = join(process.cwd(), "src", "index.ts");
    const child = Bun.spawn(["bun", "run", script, ...args()], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env },
    });

    // Wait until at least two blocks are staged in Azure.
    const deadline = Date.now() + 20_000;
    while (azure.stagedBlockCount("huge.bin") < 2) {
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(azure.stagedBlockCount("huge.bin")).toBeGreaterThanOrEqual(2);

    child.kill("SIGINT");
    const exitCode = await child.exited;
    const output = await new Response(child.stdout).text();

    expect(output).toContain("Interrupted");
    // An interrupted run is not a successful run.
    expect(exitCode).not.toBe(0);

    // The blob was not committed.
    expect(azure.blob("huge.bin")?.content.length ?? 0).toBe(0);

    // Now re-run without the artificial delay: the staged blocks are reused.
    const staged = azure.stagedBlockCount("huge.bin");
    expect(staged).toBeGreaterThanOrEqual(2);
    azure.setBlockDelay(0);
    azure.resetCounters();
    const code = await run(loadConfig(args(), { env: {}, noConfigFile: true }), new Logger({}));
    expect(code).toBe(0);

    const fetched = azure
      .fetchedSources()
      .filter((entry) => entry.dest === "huge.bin").length;
    // 8 blocks in total, the staged ones are reused, so only the rest is
    // fetched again.
    expect(fetched).toBe(8 - staged);
    expect(azure.blob("huge.bin")?.content.length).toBe(8 * MiB);
  }, 60_000);
});
