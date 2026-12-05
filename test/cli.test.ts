import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMANDS,
  ConfigError,
  commandHelpText,
  helpText,
  loadConfig,
  loadConfigDetailed,
  parseCommandLine,
  parseSize,
} from "../src/cli.ts";

const ENV = {
  AZURE_STORAGE_CONNECTION_STRING: "DefaultEndpointsProtocol=https;AccountName=a;AccountKey=b",
  AZURE_CONTAINER: "dest",
  S4_ACCESS_KEY_ID: "key",
  S4_SECRET_ACCESS_KEY: "secret",
  S4_BUCKET: "bucket",
};

/** Only the connection string, so a config file can provide the rest. */
const MINIMAL_ENV = {
  AZURE_STORAGE_CONNECTION_STRING: ENV.AZURE_STORAGE_CONNECTION_STRING,
};

/** The environment without the bucket, so a config file can provide it. */
const ENV_WITHOUT_BUCKET = {
  AZURE_STORAGE_CONNECTION_STRING: ENV.AZURE_STORAGE_CONNECTION_STRING,
  AZURE_CONTAINER: ENV.AZURE_CONTAINER,
  S4_ACCESS_KEY_ID: ENV.S4_ACCESS_KEY_ID,
  S4_SECRET_ACCESS_KEY: ENV.S4_SECRET_ACCESS_KEY,
};

describe("parseCommandLine", () => {
  test("recognises the commands", () => {
    for (const command of COMMANDS) {
      expect(parseCommandLine([command.name]).command).toBe(command.name);
    }
  });

  test("keeps the legacy behaviour when there is no command", () => {
    expect(parseCommandLine(["--bucket", "b"]).command).toBe("sync");
    expect(parseCommandLine(["--bucket", "b", "--dry-run"]).command).toBe("plan");
  });

  test("knows whether the command was named", () => {
    expect(parseCommandLine(["sync"]).explicit).toBe(true);
    expect(parseCommandLine(["--bucket", "b"]).explicit).toBe(false);
  });

  test("collects positionals", () => {
    const parsed = parseCommandLine(["explain", "videos/clip.mp4"]);
    expect(parsed.command).toBe("explain");
    expect(parsed.positionals).toEqual(["videos/clip.mp4"]);
  });

  test("supports --flag=value and --flag value", () => {
    const parsed = parseCommandLine(["sync", "--bucket=b", "--tier", "Hot"]);
    expect(parsed.flags.get("bucket")).toBe("b");
    expect(parsed.flags.get("tier")).toBe("Hot");
  });

  test("rejects unknown commands with a suggestion", () => {
    expect(() => parseCommandLine(["synk"])).toThrow(ConfigError);
    try {
      parseCommandLine(["synk"]);
    } catch (error) {
      expect((error as ConfigError).problems[0]).toContain("sync");
    }
  });

  test("rejects unknown options", () => {
    expect(() => parseCommandLine(["--nope"])).toThrow(ConfigError);
  });

  test("rejects a missing value", () => {
    expect(() => parseCommandLine(["--bucket"])).toThrow(ConfigError);
  });
});

describe("parseSize", () => {
  test("parses plain bytes", () => {
    expect(parseSize("1024")).toBe(1024);
  });

  test("parses binary and decimal suffixes", () => {
    expect(parseSize("256MiB")).toBe(256 * 1024 * 1024);
    expect(parseSize("1GiB")).toBe(1024 ** 3);
    expect(parseSize("500MB")).toBe(500 * 1000 ** 2);
  });

  test("rejects nonsense", () => {
    expect(() => parseSize("abc")).toThrow();
    expect(() => parseSize("10ZB")).toThrow();
  });
});

describe("loadConfig", () => {
  test("takes the values from the environment", () => {
    const config = loadConfig([], { env: ENV, noConfigFile: true });
    expect(config.bucket).toBe("bucket");
    expect(config.container).toBe("dest");
    expect(config.tier).toBe("Cool");
    expect(config.concurrency).toBe(64);
  });

  test("flags beat the environment", () => {
    const config = loadConfig(["--bucket", "other"], { env: ENV, noConfigFile: true });
    expect(config.bucket).toBe("other");
  });

  test("reports every problem at once", () => {
    try {
      loadConfig([], { env: {}, noConfigFile: true });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems.length).toBeGreaterThan(3);
    }
  });

  test("validates the container name", () => {
    expect(() => loadConfig(["--container", "Bad_Name"], { env: ENV, noConfigFile: true })).toThrow(
      ConfigError,
    );
  });

  test("--help does not need a valid configuration", () => {
    const config = loadConfig(["--help"], { env: {}, noConfigFile: true });
    expect(config.help).toBe(true);
  });

  test("the object retry budget can be set and is validated", () => {
    const config = loadConfig(["--max-object-retries", "5"], { env: ENV, noConfigFile: true });
    expect(config.maxObjectRetries).toBe(5);

    const fallback = loadConfig([], { env: ENV, noConfigFile: true });
    expect(fallback.maxObjectRetries).toBe(3);

    expect(() =>
      loadConfig(["--max-object-retries", "-1"], { env: ENV, noConfigFile: true }),
    ).toThrow(ConfigError);
  });
});

describe("config files", () => {
  function withConfigFile(contents: string): string {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-config-"));
    const path = join(dir, "s4-to-az.toml");
    writeFileSync(path, contents);
    return path;
  }

  test("a flat config file fills in the values", () => {
    const path = withConfigFile(
      [
        'bucket = "file-bucket"',
        'container = "file-container"',
        's4_access_key = "file-key"',
        's4_secret_key = "file-secret"',
        'tier = "Hot"',
      ].join("\n"),
    );
    const config = loadConfig(["--config", path], { env: MINIMAL_ENV });
    expect(config.bucket).toBe("file-bucket");
    expect(config.container).toBe("file-container");
    expect(config.s4AccessKeyId).toBe("file-key");
    expect(config.tier).toBe("Hot");
  });

  test("profiles are selected with --profile", () => {
    const path = withConfigFile(
      [
        'default_profile = "prod"',
        "",
        "[profiles.prod]",
        'bucket = "prod-bucket"',
        "",
        "[profiles.staging]",
        'bucket = "staging-bucket"',
      ].join("\n"),
    );
    const prod = loadConfig(["--config", path], { env: ENV_WITHOUT_BUCKET });
    expect(prod.bucket).toBe("prod-bucket");
    expect(prod.profile).toBe("prod");

    const staging = loadConfig(["--config", path, "--profile", "staging"], {
      env: ENV_WITHOUT_BUCKET,
    });
    expect(staging.bucket).toBe("staging-bucket");
  });

  test("an unknown profile is an error", () => {
    const path = withConfigFile('[profiles.prod]\nbucket = "b"');
    expect(() => loadConfig(["--config", path, "--profile", "nope"], { env: {} })).toThrow(
      /profile "nope" not found/,
    );
  });

  test("the environment beats the config file", () => {
    const path = withConfigFile('bucket = "file-bucket"');
    const config = loadConfig(["--config", path], { env: ENV });
    expect(config.bucket).toBe("bucket");
  });

  test("a flag beats the config file and the environment", () => {
    const path = withConfigFile('bucket = "file-bucket"');
    const config = loadConfig(["--config", path, "--bucket", "flag-bucket"], { env: ENV });
    expect(config.bucket).toBe("flag-bucket");
  });

  test("secrets can be read from an environment variable", () => {
    const path = withConfigFile(
      [
        'bucket = "b"',
        'container = "dest"',
        's4_access_key = "file-key"',
        's4_secret_key_env = "MY_S4_SECRET"',
      ].join("\n"),
    );
    const config = loadConfig(["--config", path], {
      env: { ...MINIMAL_ENV, MY_S4_SECRET: "from-env" },
    });
    expect(config.s4SecretAccessKey).toBe("from-env");
  });

  test("a missing environment variable is reported", () => {
    const path = withConfigFile('bucket = "b"\ns4_secret_key_env = "NOT_SET"');
    expect(() => loadConfig(["--config", path], { env: MINIMAL_ENV })).toThrow(/NOT_SET/);
  });

  test("a credentials file holds the secrets", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-config-"));
    const credentials = join(dir, "credentials");
    writeFileSync(credentials, "# a comment\ns4_access_key = file-key\ns4_secret_key = file-secret\n");
    const path = join(dir, "s4-to-az.toml");
    writeFileSync(
      path,
      'bucket = "b"\ncontainer = "dest"\ncredentials_file = "' + credentials + '"\n',
    );

    const config = loadConfig(["--config", path], { env: MINIMAL_ENV });
    expect(config.s4AccessKeyId).toBe("file-key");
    expect(config.s4SecretAccessKey).toBe("file-secret");
  });

  test("a broken config file is reported with the path", () => {
    const path = withConfigFile("this is not toml {{{");
    expect(() => loadConfig(["--config", path], { env: {} })).toThrow(/cannot parse config file/);
  });

  test("plaintext secrets are reported so the CLI can warn", () => {
    const path = withConfigFile('bucket = "b"\ns4_secret_key = "hunter2"');
    const loaded = loadConfigDetailed(["--config", path], { env: ENV_WITHOUT_BUCKET });
    expect(loaded.plaintextSecrets).toContain("hunter2");
  });

  test("the config file is found in the working directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-config-"));
    writeFileSync(join(dir, "s4-to-az.toml"), 'bucket = "cwd-bucket"');
    const config = loadConfig([], { env: ENV_WITHOUT_BUCKET, cwd: dir });
    expect(config.bucket).toBe("cwd-bucket");
  });

  test("no config file is read when it is switched off", () => {
    const dir = mkdtempSync(join(tmpdir(), "s4-to-az-config-"));
    writeFileSync(join(dir, "s4-to-az.toml"), 'bucket = "cwd-bucket"');
    const config = loadConfig([], { env: ENV, cwd: dir, noConfigFile: true });
    expect(config.bucket).toBe("bucket");
  });
});

describe("help", () => {
  test("the overview lists every command", () => {
    const text = helpText();
    for (const command of COMMANDS) {
      expect(text).toContain(command.name);
    }
    expect(text).toContain("--profile");
    expect(text).toContain("s4-to-az.toml");
  });

  test("a command has its own help", () => {
    const text = commandHelpText("explain");
    expect(text).toContain("s4-to-az explain");
    expect(text).toContain("<key>");
  });
});
