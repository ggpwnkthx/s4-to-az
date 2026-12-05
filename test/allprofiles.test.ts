/**
 * Unit tests for the "--all-profiles" fan-out: which profiles are found, how
 * a command line is rewritten for one profile, where its log goes and how the
 * exit codes are combined.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, parseCommandLine } from "../src/cli.ts";
import {
  ALL_PROFILES_COMMANDS,
  aggregateExitCode,
  argvForProfile,
  perProfileLogFile,
  profileNames,
  resolveProfiles,
} from "../src/allprofiles.ts";

/** An empty directory that no config file lookup can escape from. */
function emptyDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "s4-to-az-allprofiles-"));
  return dir;
}

function configFile(text: string): string {
  const dir = emptyDir();
  const path = join(dir, "s4-to-az.toml");
  writeFileSync(path, text);
  return path;
}

describe("the --all-profiles flag", () => {
  test("is a known boolean flag", () => {
    expect(parseCommandLine(["sync", "--all-profiles"]).flags.get("all-profiles")).toBe(true);
    expect(parseCommandLine(["sync", "--all-profiles=false"]).flags.get("all-profiles")).toBe(false);
    expect(parseCommandLine(["sync"]).flags.get("all-profiles")).toBeUndefined();
  });

  test("works with every command that touches a bucket/container pair", () => {
    expect(ALL_PROFILES_COMMANDS).toEqual(["sync", "plan", "verify", "doctor", "explain"]);
  });
});

describe("profileNames", () => {
  test("keeps the declaration order", () => {
    expect(profileNames({ vrh: {}, fpvr: {}, njoi: {}, vra: {}, "premium-shares": {} })).toEqual([
      "vrh",
      "fpvr",
      "njoi",
      "vra",
      "premium-shares",
    ]);
  });

  test("is empty for a flat config file", () => {
    expect(profileNames({})).toEqual([]);
  });
});

describe("resolveProfiles", () => {
  test("lists the profiles of an explicit config file", () => {
    const path = configFile(`
default_profile = "b"

[profiles.a]
bucket = "bucket-a"
container = "container-a"

[profiles.b]
bucket = "bucket-b"
container = "container-b"
`);
    const resolved = resolveProfiles(path, {}, emptyDir());
    expect(resolved.path).toBe(path);
    expect(resolved.names).toEqual(["a", "b"]);
  });

  test("finds the config file in the working directory", () => {
    const path = configFile(`
[profiles.only]
bucket = "b"
container = "c"
`);
    const resolved = resolveProfiles(undefined, {}, join(path, ".."));
    expect(resolved.names).toEqual(["only"]);
  });

  test("reports a missing config file", () => {
    const dir = emptyDir();
    expect(() => resolveProfiles(undefined, { HOME: dir, XDG_CONFIG_HOME: dir }, dir)).toThrow(
      ConfigError,
    );
  });

  test("reports a config file without profiles", () => {
    const path = configFile('bucket = "b"\ncontainer = "c"\n');
    try {
      resolveProfiles(path, {}, emptyDir());
      throw new Error("expected a ConfigError");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems[0]).toContain("at least one [profiles.<name>]");
    }
  });
});

describe("argvForProfile", () => {
  test("appends the profile and drops --all-profiles", () => {
    expect(argvForProfile(["sync", "--all-profiles", "--tier", "Cool"], "vra")).toEqual([
      "sync",
      "--tier",
      "Cool",
      "--profile",
      "vra",
    ]);
  });

  test("replaces an existing --profile in both spellings", () => {
    expect(argvForProfile(["plan", "--profile", "old", "--prefix", "a/"], "new")).toEqual([
      "plan",
      "--prefix",
      "a/",
      "--profile",
      "new",
    ]);
    expect(argvForProfile(["plan", "--profile=old"], "new")).toEqual([
      "plan",
      "--profile",
      "new",
    ]);
  });

  test("keeps the positionals of explain", () => {
    expect(argvForProfile(["explain", "videos/clip.mp4", "--all-profiles"], "vra")).toEqual([
      "explain",
      "videos/clip.mp4",
      "--profile",
      "vra",
    ]);
  });

  test("produces a command line the parser accepts", () => {
    const parsed = parseCommandLine(argvForProfile(["sync", "--all-profiles"], "vra"));
    expect(parsed.command).toBe("sync");
    expect(parsed.flags.get("profile")).toBe("vra");
    expect(parsed.flags.get("all-profiles")).toBeUndefined();
  });
});

describe("perProfileLogFile", () => {
  test("inserts the profile before the extension", () => {
    expect(perProfileLogFile("/var/log/s4-to-az.ndjson", "vra")).toBe("/var/log/s4-to-az.vra.ndjson");
    expect(perProfileLogFile("s4-to-az.log", "vrh")).toBe("s4-to-az.vrh.log");
  });

  test("appends the profile when there is no extension", () => {
    expect(perProfileLogFile("/var/log/s4-to-az", "vra")).toBe("/var/log/s4-to-az.vra");
  });

  test("keeps a leading dot file usable", () => {
    expect(perProfileLogFile("/var/log/.s4-to-az", "vra")).toBe("/var/log/.s4-to-az.vra");
  });

  test("makes an unsafe profile name safe", () => {
    const derived = perProfileLogFile("s4-to-az.ndjson", "../../etc/passwd");
    expect(derived).toBe("s4-to-az.__.._etc_passwd.ndjson");
    // A profile name must never escape the directory of the log file.
    expect(derived).not.toContain("/");
  });
});

describe("aggregateExitCode", () => {
  test("is 0 only when every profile succeeded", () => {
    expect(aggregateExitCode([])).toBe(0);
    expect(aggregateExitCode([0, 0, 0])).toBe(0);
    expect(aggregateExitCode([0, 1])).toBe(1);
  });

  test("prefers the most severe code: 2 over 3 over 1", () => {
    expect(aggregateExitCode([1, 3])).toBe(3);
    expect(aggregateExitCode([3, 2])).toBe(2);
    expect(aggregateExitCode([1, 3, 2, 0])).toBe(2);
  });
});
