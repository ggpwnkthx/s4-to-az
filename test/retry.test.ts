import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RETRY,
  Semaphore,
  backoffDelay,
  buildJobOrder,
  copySourceErrorCode,
  errorCodeOf,
  isTransientError,
  objectRetryDelay,
  retryAfterMs,
  statusCodeOf,
  transientReason,
  withRetry,
} from "../src/scheduler.ts";

describe("backoffDelay", () => {
  const options = {
    attempts: 6,
    baseDelayMs: 100,
    maxDelayMs: 10_000,
    factor: 2,
    jitterRatio: 0,
  };

  test("grows exponentially", () => {
    expect(backoffDelay(1, options)).toBe(100);
    expect(backoffDelay(2, options)).toBe(200);
    expect(backoffDelay(3, options)).toBe(400);
    expect(backoffDelay(4, options)).toBe(800);
  });

  test("is capped", () => {
    expect(backoffDelay(20, options)).toBe(10_000);
  });

  test("applies symmetric jitter", () => {
    const low = backoffDelay(3, { ...options, jitterRatio: 0.25, random: () => 0 });
    const high = backoffDelay(3, { ...options, jitterRatio: 0.25, random: () => 1 });
    expect(low).toBe(300);
    expect(high).toBe(500);
  });

  test("never goes negative", () => {
    const delay = backoffDelay(3, { ...options, jitterRatio: 1, random: () => 0 });
    expect(delay).toBeGreaterThanOrEqual(0);
  });
});

describe("isTransientError", () => {
  test("retries throttling and server errors", () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      expect(isTransientError({ statusCode: status })).toBe(true);
    }
  });

  test("retries Azure throttling codes", () => {
    expect(isTransientError({ errorCode: "ServerBusy" })).toBe(true);
    expect(isTransientError({ errorCode: "OperationTimedOut" })).toBe(true);
  });

  test("retries network failures", () => {
    expect(isTransientError(new TypeError("fetch failed"))).toBe(true);
    expect(isTransientError(new Error("read ECONNRESET"))).toBe(true);
  });

  test("does not retry client errors", () => {
    expect(isTransientError({ statusCode: 400 })).toBe(false);
    expect(isTransientError({ statusCode: 403 })).toBe(false);
    expect(isTransientError({ statusCode: 404 })).toBe(false);
  });

  test("does not retry unknown errors", () => {
    expect(isTransientError(new Error("something odd"))).toBe(false);
  });

  test("looks through wrapped errors", () => {
    const wrapped = { cause: { statusCode: 503, errorCode: "ServerBusy" } };
    expect(isTransientError(wrapped)).toBe(true);
    expect(statusCodeOf(wrapped)).toBe(503);
    expect(errorCodeOf(wrapped)).toBe("ServerBusy");
  });

  test("retries a failing source that Azure reports with a 4xx", () => {
    // Azure answers with a plain 400 when it cannot read the source, and puts
    // the real reason into the x-ms-copy-source-error-code header.
    const error = {
      statusCode: 400,
      code: "InvalidOperation",
      response: {
        headers: {
          get: (name: string) =>
            name === "x-ms-copy-source-error-code" ? "ServerBusy" : undefined,
        },
      },
    };
    expect(copySourceErrorCode(error)).toBe("ServerBusy");
    expect(isTransientError(error)).toBe(true);
  });

  test("does not retry a permanent source failure", () => {
    const error = {
      statusCode: 404,
      response: {
        headers: {
          get: (name: string) =>
            name === "x-ms-copy-source-error-code" ? "SourceNotFound" : undefined,
        },
      },
    };
    expect(isTransientError(error)).toBe(false);
  });

  test("names the reason", () => {
    expect(transientReason({ statusCode: 503, errorCode: "ServerBusy" })).toBe(
      "HTTP 503 (ServerBusy)",
    );
    expect(transientReason({ statusCode: 429 })).toBe("HTTP 429");
    expect(transientReason(new Error("something odd"))).toBeUndefined();
  });

  test("an error code that names a temporary condition wins over the status", () => {
    // Azure pairs a 400 with the code that says what really went wrong.
    expect(isTransientError({ statusCode: 400, errorCode: "ServerBusy" })).toBe(true);
    expect(isTransientError({ statusCode: 400, errorCode: "InvalidOperation" })).toBe(false);
  });
});

describe("objectRetryDelay", () => {
  const options = {
    attempts: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 60_000,
    factor: 2,
    jitterRatio: 0,
  };

  test("grows exponentially", () => {
    expect(objectRetryDelay(1, { statusCode: 503 }, options)).toBe(1_000);
    expect(objectRetryDelay(2, { statusCode: 503 }, options)).toBe(2_000);
    expect(objectRetryDelay(3, { statusCode: 503 }, options)).toBe(4_000);
  });

  test("follows the Retry-After header of the server", () => {
    const error = {
      statusCode: 503,
      response: { headers: { get: () => "30" } },
    };
    expect(objectRetryDelay(1, error, options)).toBe(30_000);
  });

  test("never waits longer than the maximum", () => {
    expect(objectRetryDelay(20, { statusCode: 503 }, options)).toBe(60_000);
  });
});

describe("retryAfterMs", () => {
  test("parses a delay in seconds", () => {
    const error = { response: { headers: { get: () => "7" } } };
    expect(retryAfterMs(error)).toBe(7000);
  });

  test("parses an HTTP date", () => {
    const now = Date.parse("2024-01-01T00:00:00.000Z");
    const error = {
      response: { headers: { get: () => "Mon, 01 Jan 2024 00:00:10 GMT" } },
    };
    expect(retryAfterMs(error, now)).toBe(10_000);
  });

  test("returns undefined when there is no header", () => {
    expect(retryAfterMs({ statusCode: 500 })).toBeUndefined();
  });
});

describe("withRetry", () => {
  const fast: Partial<typeof DEFAULT_RETRY> = { baseDelayMs: 1, jitterRatio: 0 };

  test("returns the first successful result", async () => {
    const result = await withRetry(async () => "ok", { ...DEFAULT_RETRY, ...fast });
    expect(result).toBe("ok");
  });

  test("retries until it succeeds", async () => {
    let attempts = 0;
    const result = await withRetry(
      async () => {
        attempts++;
        if (attempts < 3) throw { statusCode: 503 };
        return "ok";
      },
      { ...DEFAULT_RETRY, ...fast },
    );
    expect(result).toBe("ok");
    expect(attempts).toBe(3);
  });

  test("gives up after the configured number of attempts", async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          throw { statusCode: 503 };
        },
        { ...DEFAULT_RETRY, ...fast, attempts: 4 },
      ),
    ).rejects.toBeDefined();
    expect(attempts).toBe(4);
  });

  test("does not retry non retryable errors", async () => {
    let attempts = 0;
    await expect(
      withRetry(
        async () => {
          attempts++;
          throw { statusCode: 400 };
        },
        { ...DEFAULT_RETRY, ...fast },
      ),
    ).rejects.toBeDefined();
    expect(attempts).toBe(1);
  });

  test("reports retries through the hook", async () => {
    const retries: number[] = [];
    await withRetry(
      async (attempt) => {
        if (attempt < 2) throw { statusCode: 500 };
        return attempt;
      },
      { ...DEFAULT_RETRY, ...fast },
      { onRetry: (info) => retries.push(info.attempt) },
    );
    expect(retries).toEqual([1]);
  });
});

describe("Semaphore", () => {
  test("limits the number of concurrent tasks", async () => {
    const semaphore = new Semaphore(3);
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 20 }, () =>
        semaphore.run(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((resolve) => setTimeout(resolve, 1));
          active--;
        }),
      ),
    );
    expect(peak).toBeLessThanOrEqual(3);
    expect(semaphore.inFlight).toBe(0);
  });

  test("counts queued waiters", async () => {
    const semaphore = new Semaphore(1);
    const first = semaphore.acquire();
    const second = semaphore.acquire();
    expect(semaphore.queued).toBe(1);
    (await first)();
    (await second)();
    expect(semaphore.inFlight).toBe(0);
  });

  test("rejects a nonsensical permit count", () => {
    expect(() => new Semaphore(0)).toThrow();
  });
});

describe("buildJobOrder", () => {
  const size = (job: { size: number }): number => job.size;

  test("starts the largest jobs first", () => {
    const jobs = [
      { size: 10 },
      { size: 1000 },
      { size: 20 },
      { size: 2000 },
    ];
    const order = buildJobOrder(jobs, { largeThreshold: 100 }, size);
    expect(order[0]!.size).toBe(2000);
    // Both large jobs are picked up before the small ones run out.
    const positions = order.map((job, index) => (job.size >= 100 ? index : -1)).filter((i) => i >= 0);
    expect(positions).toEqual([0, 3]);
  });

  test("large jobs are spread through the queue, not left at the end", () => {
    const jobs = [
      ...Array.from({ length: 5 }, (_, index) => ({ size: 1000 + index })),
      ...Array.from({ length: 20 }, (_, index) => ({ size: index })),
    ];
    const order = buildJobOrder(jobs, { largeThreshold: 100 }, size);
    const lastLarge = order.map((job) => job.size).lastIndexOf(1004);
    expect(lastLarge).toBeGreaterThanOrEqual(0);
    expect(lastLarge).toBeLessThan(order.length - 1);
  });

  test("keeps a mix of small jobs", () => {
    const jobs = [
      { size: 1000 },
      { size: 1 },
      { size: 2 },
      { size: 3 },
      { size: 4 },
    ];
    const order = buildJobOrder(jobs, { largeThreshold: 100 }, size);
    expect(order).toHaveLength(5);
    expect(order[0]!.size).toBe(1000);
    expect(order.slice(1).some((job) => job.size < 100)).toBe(true);
  });

  test("keeps every job exactly once", () => {
    const jobs = Array.from({ length: 50 }, (_, index) => ({ size: index }));
    const order = buildJobOrder(jobs, { largeThreshold: 10 }, size);
    expect(order).toHaveLength(50);
    expect(new Set(order).size).toBe(50);
  });

  test("handles an empty list", () => {
    expect(buildJobOrder([], { largeThreshold: 10 }, size)).toEqual([]);
  });
});
