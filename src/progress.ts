/**
 * Progress reporting and the final summary.
 *
 * On a TTY the progress line is rewritten in place; otherwise a plain text
 * line is printed every few seconds so log files stay readable.
 */

export interface FormatBytesOptions {
  decimal?: boolean;
}

const BINARY_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
const DECIMAL_UNITS = ["B", "kB", "MB", "GB", "TB", "PB"];

export function formatBytes(bytes: number, options: FormatBytesOptions = {}): string {
  if (!Number.isFinite(bytes)) return "-";
  const units = options.decimal ? DECIMAL_UNITS : BINARY_UNITS;
  const base = options.decimal ? 1000 : 1024;
  const negative = bytes < 0;
  let value = Math.abs(bytes);
  let unit = 0;
  while (value >= base && unit < units.length - 1) {
    value /= base;
    unit++;
  }
  const rendered = unit === 0 ? `${Math.round(value)}` : value.toFixed(value >= 100 ? 0 : 1);
  return `${negative ? "-" : ""}${rendered} ${units[unit]}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "-";
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${secs}s`;
  if (minutes > 0) return `${minutes}m ${secs}s`;
  return `${secs}s`;
}

export interface ProgressOptions {
  totalObjects: number;
  totalBytes: number;
  isTTY: boolean;
  /** Minimum interval between plain-text progress lines. */
  plainIntervalMs?: number;
  stream?: NodeJS.WriteStream;
  /** Current number of in-flight Azure requests. */
  inFlightProvider?: () => number;
}

interface Sample {
  at: number;
  bytes: number;
}

export class Progress {
  private readonly stream: NodeJS.WriteStream;
  private readonly plainIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private lastPlainAt = 0;

  private objectsDone = 0;
  private bytesDone = 0;
  private failures = 0;
  private deferred = 0;
  private retries = 0;
  private inFlight = 0;
  private readonly samples: Sample[] = [];
  private readonly startedAt = Date.now();
  private lastLineLength = 0;

  constructor(private readonly options: ProgressOptions) {
    this.stream = options.stream ?? process.stdout;
    this.plainIntervalMs = options.plainIntervalMs ?? 5000;
    this.samples.push({ at: this.startedAt, bytes: 0 });
  }

  start(): void {
    if (this.options.isTTY) {
      this.timer = setInterval(() => this.render(), 250);
      this.timer.unref?.();
    } else {
      this.timer = setInterval(() => this.renderPlain(), this.plainIntervalMs);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.render(true);
  }

  /** Account for bytes that Azure has moved. */
  addBytes(bytes: number): void {
    if (bytes <= 0) return;
    this.bytesDone += bytes;
    this.samples.push({ at: Date.now(), bytes: this.bytesDone });
    if (this.samples.length > 600) this.samples.splice(0, 300);
  }

  objectDone(): void {
    this.objectsDone++;
  }

  objectFailed(): void {
    this.failures++;
  }

  /** An object that was not copied because it has to wait for something. */
  objectDeferred(): void {
    this.deferred++;
  }

  retry(): void {
    this.retries++;
  }

  setInFlight(value: number): void {
    this.inFlight = value;
  }

  get bytesCopied(): number {
    return this.bytesDone;
  }

  /** Average throughput over the whole run, in bytes per second. */
  averageRate(): number {
    const elapsed = (Date.now() - this.startedAt) / 1000;
    if (elapsed <= 0) return 0;
    return this.bytesDone / elapsed;
  }

  /** Throughput over the recent window, in bytes per second. */
  currentRate(): number {
    if (this.samples.length < 2) return this.averageRate();
    const now = Date.now();
    const windowStart = now - 10_000;
    let base = this.samples[0]!;
    for (const sample of this.samples) {
      if (sample.at >= windowStart) {
        base = sample;
        break;
      }
    }
    const elapsed = (now - base.at) / 1000;
    if (elapsed <= 0) return this.averageRate();
    return (this.bytesDone - base.bytes) / elapsed;
  }

  eta(): number | undefined {
    const remaining = Math.max(0, this.options.totalBytes - this.bytesDone);
    if (remaining === 0) return 0;
    const rate = this.currentRate();
    if (rate <= 0) return undefined;
    return (remaining / rate) * 1000;
  }

  private render(force = false): void {
    if (!this.options.isTTY) return;
    const line = this.line();
    if (!force && line.length === this.lastLineLength) return;
    this.stream.write(`\r${line.padEnd(this.lastLineLength)}`);
    this.lastLineLength = line.length;
    if (force) {
      this.stream.write("\n");
      this.lastLineLength = 0;
    }
  }

  private renderPlain(): void {
    const now = Date.now();
    if (now - this.lastPlainAt < this.plainIntervalMs) return;
    this.lastPlainAt = now;
    this.stream.write(`${this.line()}\n`);
  }

  private line(): string {
    if (this.options.inFlightProvider) {
      this.inFlight = this.options.inFlightProvider();
    }
    const total = this.options.totalObjects;
    const pct = total > 0 ? (this.objectsDone / total) * 100 : 0;
    const rate = this.currentRate();
    const eta = this.eta();
    return (
      `[s4-to-az] ${this.objectsDone}/${total} objects (${pct.toFixed(1)}%) ` +
      `${formatBytes(this.bytesDone)}/${formatBytes(this.options.totalBytes)} ` +
      `at ${formatBytes(rate)}/s` +
      (eta !== undefined ? ` eta ${formatDuration(eta)}` : "") +
      ` inflight=${this.inFlight} retries=${this.retries} failed=${this.failures}` +
      (this.deferred > 0 ? ` pending=${this.deferred}` : "")
    );
  }

  /** The final summary block. */
  summary(input: {
    copiedNew: number;
    copiedChanged: number;
    adopted: number;
    skipped: number;
    deleted: number;
    bytes: number;
    elapsedMs: number;
    failed: number;
    /** Objects that wait for an archived destination blob to be rehydrated. */
    pending?: number;
  }): string {
    const lines = [
      "",
      "Summary",
      "-------",
      `  copied (new):      ${input.copiedNew}`,
      `  copied (changed):  ${input.copiedChanged}`,
      `  adopted:           ${input.adopted}`,
      `  unchanged/skipped: ${input.skipped}`,
      `  deleted:           ${input.deleted}`,
      `  failed:            ${input.failed}`,
      `  bytes copied:      ${formatBytes(input.bytes)}`,
      `  elapsed:           ${formatDuration(input.elapsedMs)}`,
      `  average speed:     ${formatBytes(
        input.elapsedMs > 0 ? (input.bytes / input.elapsedMs) * 1000 : 0,
      )}/s`,
    ];
    if (input.pending && input.pending > 0) {
      lines.splice(7, 0, `  awaiting rehydration: ${input.pending}`);
    }
    return lines.join("\n");
  }
}
