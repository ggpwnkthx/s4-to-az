/**
 * NDJSON logging with redaction.
 *
 * Every action and every error is written as one JSON object per line. The
 * query string of any URL is stripped (it contains the SigV4 signature) and
 * known secret values are masked.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { redactSecrets, redactUrls } from "./encoding.ts";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogFields {
  [key: string]: unknown;
}

export interface LoggerOptions {
  file?: string;
  /** Secret values that must never appear in the log. */
  secrets?: Array<string | undefined>;
  /** Also print to stdout. */
  echo?: boolean;
}

export class Logger {
  private readonly secrets: Array<string | undefined>;
  private filePath: string | undefined;

  constructor(private readonly options: LoggerOptions = {}) {
    this.secrets = options.secrets ?? [];
    if (options.file) {
      mkdirSync(dirname(options.file), { recursive: true });
      this.filePath = options.file;
    }
  }

  private sanitize(value: unknown): unknown {
    if (typeof value === "string") {
      // Strip the query string of every URL in the string: Azure error
      // messages embed the whole request, including the presigned source URL.
      return redactSecrets(redactUrls(value), this.secrets);
    }
    if (Array.isArray(value)) return value.map((item) => this.sanitize(item));
    if (value && typeof value === "object") {
      const out: LogFields = {};
      for (const [key, item] of Object.entries(value as LogFields)) {
        out[key] = this.sanitize(item);
      }
      return out;
    }
    return value;
  }

  write(level: LogLevel, event: string, fields: LogFields = {}): void {
    const record = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(this.sanitize(fields) as LogFields),
    };
    let line: string;
    try {
      line = JSON.stringify(record);
    } catch {
      line = JSON.stringify({ ts: record.ts, level, event, note: "unserializable fields" });
    }
    if (this.filePath !== undefined) {
      try {
        appendFileSync(this.filePath, `${line}\n`);
      } catch {
        // Never let logging break a sync.
      }
    }
    if (this.options.echo) {
      process.stdout.write(`${line}\n`);
    }
  }

  debug(event: string, fields?: LogFields): void {
    this.write("debug", event, fields);
  }
  info(event: string, fields?: LogFields): void {
    this.write("info", event, fields);
  }
  warn(event: string, fields?: LogFields): void {
    this.write("warn", event, fields);
  }
  error(event: string, fields?: LogFields): void {
    this.write("error", event, fields);
  }

  close(): void {
    this.filePath = undefined;
  }
}
