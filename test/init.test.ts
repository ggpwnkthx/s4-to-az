/**
 * The interactive wizard, tested with a mocked prompt module so the flow can
 * be driven without a terminal.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The answers the mocked prompts give, in order. */
let answers: unknown[] = [];

mock.module("@clack/prompts", () => {
  const next = (): unknown => answers.shift();
  return {
    intro: () => {},
    outro: () => {},
    note: () => {},
    spinner: () => ({ start: () => {}, stop: () => {}, message: () => {} }),
    isCancel: (value: unknown) => value === Symbol.for("clack:cancel"),
    cancel: () => {},
    text: async () => next(),
    password: async () => next(),
    confirm: async () => next(),
    select: async () => next(),
    multiselect: async () => next(),
  };
});

afterEach(() => {
  answers = [];
});

describe("s4-to-az init", () => {
  test("writes a config file from the answers", async () => {
    const { runInit } = await import("../src/init.ts");
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-init-"));
    const path = join(dir, "s4-to-az.toml");

    answers = [
      "eu-central-1", // region
      "production-media", // bucket
      "access-key", // access key id
      "super-secret", // secret
      "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=abc", // connection string
      "media-backup", // container
      "all", // scope
      "Cool", // tier
      true, // keep the secret out of the file
      true, // write
    ];

    const result = await runInit({} as never, {
      path,
      interactive: true,
      checkCredentials: async () => ({ ok: true, message: "ok" }),
    });

    expect(result.written).toBe(true);
    expect(existsSync(path)).toBe(true);

    const toml = readFileSync(path, "utf8");
    expect(toml).toContain('bucket = "production-media"');
    expect(toml).toContain('container = "media-backup"');
    expect(toml).toContain('s4_region = "eu-central-1"');
    expect(toml).toContain('s4_endpoint = "https://s3.eu-central-1.s4.mega.io"');
    expect(toml).toContain('s4_secret_key_env = "S4_SECRET_ACCESS_KEY"');
    expect(toml).not.toContain("super-secret");

    // The generated file is valid TOML and the CLI can read it back.
    const parsed = Bun.TOML.parse(toml) as {
      profiles: Record<string, Record<string, string>>;
    };
    expect(parsed.profiles.default!.bucket).toBe("production-media");
  });

  test("can store the secret in the file", async () => {
    const { runInit } = await import("../src/init.ts");
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-init-"));
    const path = join(dir, "s4-to-az.toml");

    answers = [
      "ca-central-1",
      "media-bucket",
      "access-key",
      "super-secret",
      "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=abc",
      "backup",
      "prefix",
      "videos/2024/",
      "Hot",
      false, // store the secret in the file
      "project",
      true,
    ];

    await runInit({} as never, {
      path,
      interactive: true,
      checkCredentials: async () => ({ ok: true, message: "ok" }),
    });
    const toml = readFileSync(path, "utf8");
    expect(toml).toContain('s4_secret_key = "super-secret"');
    expect(toml).toContain('prefix = "videos/2024/"');
    expect(toml).toContain('s4_endpoint = "https://s3.ca-central-1.s4.mega.io"');
  });

  test("cancelling writes nothing", async () => {
    const { runInit } = await import("../src/init.ts");
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-init-"));
    const path = join(dir, "s4-to-az.toml");

    answers = [Symbol.for("clack:cancel")];

    const result = await runInit({} as never, {
      path,
      interactive: true,
      checkCredentials: async () => ({ ok: true, message: "ok" }),
    });
    expect(result.written).toBe(false);
    expect(existsSync(path)).toBe(false);
  });

  test("declining the write leaves the file alone", async () => {
    const { runInit } = await import("../src/init.ts");
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-init-"));
    const path = join(dir, "s4-to-az.toml");

    answers = [
      "eu-central-1",
      "media-bucket",
      "access-key",
      "super-secret",
      "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=abc",
      "backup",
      "all",
      "Cool",
      true,
      false, // do not write
    ];

    const result = await runInit({} as never, {
      path,
      interactive: true,
      checkCredentials: async () => ({ ok: true, message: "ok" }),
    });
    expect(result.written).toBe(false);
    expect(existsSync(path)).toBe(false);
  });
});
