/**
 * Scheduling primitives: a global semaphore, a mixed job ordering and
 * retry/backoff helpers.
 *
 * All of the backoff maths is pure and injectable (clock + RNG) so it can be
 * unit tested deterministically.
 */

export const DEFAULT_RETRY: RetryOptions = {
  attempts: 6,
  baseDelayMs: 500,
  maxDelayMs: 60_000,
  factor: 2,
  jitterRatio: 0.25,
};

export interface RetryOptions {
  /** Total number of attempts (1 = no retry). */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  factor: number;
  /** 0 = deterministic, 0.25 = up to 25% random jitter. */
  jitterRatio: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface RetryHooks {
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
  onAttempt?: (info: { attempt: number; error?: unknown }) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Exponential backoff with symmetric jitter.
 *
 * `attempt` is 1-based: the delay before attempt 2 uses attempt = 1.
 */
export function backoffDelay(attempt: number, options: RetryOptions = DEFAULT_RETRY): number {
  const random = options.random ?? Math.random;
  const exponent = Math.max(0, attempt - 1);
  const raw = options.baseDelayMs * Math.pow(options.factor, exponent);
  const capped = Math.min(raw, options.maxDelayMs);
  const jitter = capped * options.jitterRatio * (random() * 2 - 1);
  return Math.max(0, Math.round(capped + jitter));
}

/**
 * HTTP status codes that describe a temporary condition: the request may
 * succeed later without anybody changing anything.
 */
const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Azure error codes that describe a temporary condition. */
const TRANSIENT_CODES = new Set([
  "ServerBusy",
  "OperationTimedOut",
  "InternalError",
  "InternalServerError",
  "RequestTimeout",
  "Timeout",
  "TooManyRequests",
  "ServiceUnavailable",
  "RequestSendError",
  "OperationCancelled",
]);

/** Network level error codes that describe a temporary condition. */
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** Message fragments that describe a temporary condition. */
const TRANSIENT_MESSAGES = [
  "fetch failed",
  "network",
  "socket",
  "timeout",
  "timed out",
  "temporarily unavailable",
  "service unavailable",
  "internal server error",
  "too many requests",
  "econnreset",
  "econnrefused",
  "etimedout",
  "enotfound",
  "epipe",
];

export interface ErrorLike {
  statusCode?: number;
  errorCode?: string;
  code?: string;
  name?: string;
  message?: string;
  response?: { headers?: { get(name: string): string | null | undefined } };
  cause?: unknown;
}

function asErrorLike(error: unknown): ErrorLike | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  return error as ErrorLike;
}

/**
 * Walk a chain of wrapped errors (`error.cause`) looking for a property.
 */
function findProperty<T>(
  error: unknown,
  pick: (candidate: ErrorLike) => T | undefined,
): T | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const like = asErrorLike(current);
    if (!like) return undefined;
    const value = pick(like);
    if (value !== undefined) return value;
    current = like.cause;
  }
  return undefined;
}

/**
 * Extract the HTTP status code from an Azure RestError, a fetch error or a
 * plain object.
 */
export function statusCodeOf(error: unknown): number | undefined {
  const direct = findProperty(error, (e) => {
    if (typeof e.statusCode === "number") return e.statusCode;
    if (typeof e.code === "number") return e.code;
    return undefined;
  });
  if (direct !== undefined) return direct;
  const message = findProperty(error, (e) => e.message);
  const match = /(?:status|statusCode)["\s:=]+(\d{3})/i.exec(message ?? "");
  if (match?.[1]) return Number(match[1]);
  return undefined;
}

/**
 * Extract the Azure error code (e.g. "ServerBusy") from an error.
 */
export function errorCodeOf(error: unknown): string | undefined {
  const direct = findProperty(error, (e) => {
    if (typeof e.errorCode === "string" && e.errorCode) return e.errorCode;
    if (typeof e.code === "string" && e.code) return e.code;
    return undefined;
  });
  if (direct) return direct;
  const message = findProperty(error, (e) => e.message);
  const match = /ErrorCode["\s:]+([A-Za-z]+)/.exec(message ?? "");
  return match?.[1];
}

/**
 * The error code Azure reported for the *source* of a copy.
 *
 * When Azure cannot read the source of a copy it answers with a plain 4xx
 * and puts the real reason into the "x-ms-copy-source-error-code" header.
 * Those codes describe the source, not the request, so they are worth a
 * separate look.
 */
export function copySourceErrorCode(error: unknown): string | undefined {
  const headers = findProperty(error, (e) => e.response?.headers);
  const raw = headers?.get("x-ms-copy-source-error-code");
  return raw && raw.length > 0 ? raw : undefined;
}

/**
 * Parse a Retry-After header (seconds or HTTP date) into milliseconds.
 *
 * Azure also sends "x-ms-retry-after-ms" when it throttles a request; that
 * one is already in milliseconds.
 */
export function retryAfterMs(error: unknown, now: number = Date.now()): number | undefined {
  const headers = findProperty(error, (e) => e.response?.headers);
  if (!headers) return undefined;
  const raw = headers.get("retry-after");
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  const millis = headers.get("x-ms-retry-after-ms");
  if (millis) {
    const value = Number(millis);
    if (Number.isFinite(value)) return Math.max(0, value);
  }
  return undefined;
}

/**
 * Decide whether an error is worth retrying.
 *
 * The error is *transient* when the same request may succeed later without
 * anybody changing anything: throttling, a server side error or a broken
 * connection. Everything else (a bad key, a missing source, a condition
 * that was not met) is permanent and retrying it only wastes time.
 *
 * The order follows the Azure SDK's own retry policy: a failing *source* is
 * transient even when the status code is a plain 4xx (Azure reports the
 * source error in a header of its own), an error code that names a temporary
 * condition wins over the status code, and only a response without either
 * falls back to the message.
 */
export function isTransientError(error: unknown): boolean {
  // Azure reports a broken source in a header of its own.
  const copySourceCode = copySourceErrorCode(error);
  if (copySourceCode && TRANSIENT_CODES.has(copySourceCode)) return true;

  // A code that names a temporary condition is more specific than the
  // status code, which Azure pairs with it.
  const code = errorCodeOf(error);
  if (code) {
    if (TRANSIENT_CODES.has(code)) return true;
    if (TRANSIENT_NETWORK_CODES.has(code.toUpperCase())) return true;
  }

  const status = statusCodeOf(error);
  if (status !== undefined) return TRANSIENT_STATUS.has(status);

  // Network level failures (DNS, connection reset, timeouts).
  const message = (findProperty(error, (x) => x.message) ?? "").toLowerCase();
  return TRANSIENT_MESSAGES.some((fragment) => message.includes(fragment));
}

/**
 * A short, log friendly description of why an error is transient.
 */
export function transientReason(error: unknown): string | undefined {
  if (!isTransientError(error)) return undefined;
  const status = statusCodeOf(error);
  const code = errorCodeOf(error);
  if (status !== undefined && code) return `HTTP ${status} (${code})`;
  if (status !== undefined) return `HTTP ${status}`;
  if (code) return code;
  return "network error";
}

/**
 * How long to wait before the next attempt of an object whose copy failed.
 *
 * A "Retry-After" header from the server wins over the computed backoff, so
 * a throttled service dictates its own pace.
 *
 * `attempt` is 1-based: the delay before the second attempt uses attempt = 1.
 */
export function objectRetryDelay(
  attempt: number,
  error: unknown,
  options: RetryOptions = DEFAULT_RETRY,
): number {
  const server = retryAfterMs(error);
  if (server !== undefined) return Math.min(server, options.maxDelayMs);
  return backoffDelay(attempt, options);
}

/**
 * Run `fn` with retries and exponential backoff.
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = DEFAULT_RETRY,
  hooks: RetryHooks = {},
): Promise<T> {
  const attempts = Math.max(1, options.attempts);
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      hooks.onAttempt?.({ attempt });
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= attempts || !isTransientError(error)) throw error;
      const serverDelay = retryAfterMs(error);
      const delay = serverDelay ?? backoffDelay(attempt, options);
      hooks.onRetry?.({ attempt, delayMs: delay, error });
      await sleep(delay);
    }
  }
  throw lastError;
}

/**
 * A counting semaphore used to bound the number of in-flight Azure requests.
 */
export class Semaphore {
  private available: number;
  private readonly waiters: Array<() => void> = [];
  private inFlightCount = 0;

  constructor(public readonly permits: number) {
    if (!Number.isInteger(permits) || permits < 1) {
      throw new Error(`semaphore permits must be a positive integer, got ${permits}`);
    }
    this.available = permits;
  }

  get inFlight(): number {
    return this.inFlightCount;
  }

  get queued(): number {
    return this.waiters.length;
  }

  async acquire(): Promise<() => void> {
    this.inFlightCount++;
    if (this.available > 0) {
      this.available--;
      return this.makeRelease();
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    return this.makeRelease();
  }

  private makeRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlightCount--;
      const next = this.waiters.shift();
      if (next) next();
      else this.available++;
    };
  }

  /** Run `fn` while holding a permit. */
  async run<T>(fn: () => Promise<T>): Promise<T> {
    const release = await this.acquire();
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export interface SizedJob {
  size: number;
}

export interface OrderOptions {
  /** Jobs at or above this size are considered "large" and started first. */
  largeThreshold: number;
  /** How many small jobs to release after each large job. */
  smallPerLarge?: number;
}

/**
 * Build an execution order that starts the biggest objects early (so the run
 * does not end up waiting on one giant file) while keeping a steady mix of
 * small jobs in flight.
 */
export function buildJobOrder<T>(
  jobs: readonly T[],
  options: OrderOptions,
  getSize: (job: T) => number,
): T[] {
  const smallPerLarge = options.smallPerLarge ?? 4;
  const large: T[] = [];
  const small: T[] = [];
  for (const job of jobs) {
    if (getSize(job) >= options.largeThreshold) large.push(job);
    else small.push(job);
  }
  large.sort((a, b) => getSize(b) - getSize(a));
  small.sort((a, b) => getSize(a) - getSize(b));

  const out: T[] = [];
  let i = 0;
  let j = 0;
  while (i < large.length || j < small.length) {
    if (i < large.length) out.push(large[i++]!);
    for (let k = 0; k < smallPerLarge && j < small.length; k++) {
      out.push(small[j++]!);
    }
  }
  return out;
}
