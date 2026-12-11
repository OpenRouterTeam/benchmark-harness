import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import assert from "node:assert/strict";

import {
  forkChild,
  gen,
  provide,
  result,
  runPromise,
  sleep,
  succeed,
} from "effect/Effect";
import { join } from "effect/Fiber";
import { isFailure } from "effect/Result";
import { TestClock } from "effect/testing";

import { fetchStub } from "../../test/helpers/fetch-stub";
import type { FetchHandler } from "../../test/helpers/fetch-stub";
import { fetchHttpClientLayer } from "../internal/http-client";
import type { CacheStore } from "./cache-store";
import {
  fetchCachedTextFile,
  isHuggingFaceUrl,
  jsonTextValidator,
  parseRetryAfterMs,
} from "./cached-file";

function makeMemoryStore(overrides?: Partial<CacheStore>): {
  readonly store: CacheStore;
  readonly entries: Map<string, unknown>;
} {
  const entries = new Map<string, unknown>();
  const store: CacheStore = {
    backend: "gcs",
    enabled: true,
    async readJson(key) {
      return entries.get(key);
    },
    async writeJson(key, value) {
      entries.set(key, value);
    },
    async tryHydrateCheckout() {
      return false;
    },
    async snapshotCheckout() {},
    ...overrides,
  };
  return { store, entries };
}

const REQUEST = {
  url: "https://example.test/datasets/owner/name/resolve/abc123/db.json",
} as const;

const HF_REQUEST = {
  url: "https://huggingface.co/datasets/owner/name/resolve/abc123/db.json",
} as const;

const CACHE_KEY = `files/${encodeURIComponent(REQUEST.url)}.json`;

function run(
  request: Parameters<typeof fetchCachedTextFile>[0]
): Promise<string> {
  return runPromise(
    fetchCachedTextFile(request).pipe(provide(fetchHttpClientLayer))
  );
}

describe("fetchCachedTextFile", () => {
  let originalFetch: typeof global.fetch;
  let requestCount = 0;
  let sentHeaders: Headers[];

  beforeEach(() => {
    originalFetch = global.fetch;
    requestCount = 0;
    sentHeaders = [];
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  function stubFetch(responses: readonly Response[]): void {
    const stub: FetchHandler = (_input, init) => {
      const response = responses[Math.min(requestCount, responses.length - 1)];
      if (response === undefined) {
        throw new Error("stubFetch needs at least one response");
      }
      requestCount += 1;
      sentHeaders.push(new Headers(init?.headers));
      return Promise.resolve(response.clone());
    };
    global.fetch = fetchStub(stub);
  }

  it("stores the downloaded body under the url key", async () => {
    stubFetch([new Response('{"users":{}}', { status: 200 })]);
    const { store, entries } = makeMemoryStore();

    await expect(run({ ...REQUEST, cacheStore: store })).resolves.toBe(
      '{"users":{}}'
    );
    expect(entries.get(CACHE_KEY)).toEqual({ text: '{"users":{}}' });
    expect(requestCount).toBe(1);
  });

  it("serves a second reader from the cache without another request", async () => {
    stubFetch([new Response('{"users":{}}', { status: 200 })]);
    const { store } = makeMemoryStore();

    await run({ ...REQUEST, cacheStore: store });
    await expect(run({ ...REQUEST, cacheStore: store })).resolves.toBe(
      '{"users":{}}'
    );
    expect(requestCount).toBe(1);
  });

  it("refetches when the cached entry is not a text envelope", async () => {
    stubFetch([new Response("body", { status: 200 })]);
    const { store, entries } = makeMemoryStore();
    entries.set(CACHE_KEY, { unexpected: true });

    await expect(run({ ...REQUEST, cacheStore: store })).resolves.toBe("body");
    expect(requestCount).toBe(1);
  });

  it("refetches and overwrites a cached entry the validator rejects", async () => {
    stubFetch([new Response('{"users":{}}', { status: 200 })]);
    const { store, entries } = makeMemoryStore();
    entries.set(CACHE_KEY, { text: "<html>rate limited</html>" });

    await expect(
      run({
        ...REQUEST,
        cacheStore: store,
        validate: jsonTextValidator("object"),
      })
    ).resolves.toBe('{"users":{}}');
    expect(requestCount).toBe(1);
    expect(entries.get(CACHE_KEY)).toEqual({ text: '{"users":{}}' });
  });

  it("retries a rate-limited origin and caches the successful body", async () => {
    stubFetch([
      new Response("slow down", { status: 429 }),
      new Response("recovered", { status: 200 }),
    ]);
    const { store, entries } = makeMemoryStore();

    await expect(
      run({
        ...REQUEST,
        cacheStore: store,
        retry: { maxRetries: 2, baseDelayMs: 1 },
      })
    ).resolves.toBe("recovered");
    expect(requestCount).toBe(2);
    expect(entries.get(CACHE_KEY)).toEqual({ text: "recovered" });
  });

  it("fails with the origin status once retries are exhausted", async () => {
    stubFetch([new Response("slow down", { status: 429 })]);
    const { store } = makeMemoryStore();

    const outcome = await runPromise(
      fetchCachedTextFile({
        ...REQUEST,
        cacheStore: store,
        retry: { maxRetries: 1, baseDelayMs: 1 },
      }).pipe(result, provide(fetchHttpClientLayer))
    );

    assert(isFailure(outcome));
    assert(outcome.failure._tag === "CachedFileError");
    expect(outcome.failure.status).toBe(429);
  });

  it("does not retry a non-retryable status", async () => {
    stubFetch([
      new Response("missing", { status: 404 }),
      new Response("never", { status: 200 }),
    ]);
    const { store, entries } = makeMemoryStore();

    const outcome = await runPromise(
      fetchCachedTextFile({
        ...REQUEST,
        cacheStore: store,
        retry: { maxRetries: 3, baseDelayMs: 1 },
      }).pipe(result, provide(fetchHttpClientLayer))
    );

    assert(isFailure(outcome));
    assert(outcome.failure._tag === "CachedFileError");
    expect(outcome.failure.status).toBe(404);
    expect(requestCount).toBe(1);
    expect(entries.size).toBe(0);
  });

  it("retries a 5xx response", async () => {
    stubFetch([
      new Response("upstream", { status: 503 }),
      new Response("recovered", { status: 200 }),
    ]);
    const { store } = makeMemoryStore();

    await expect(
      run({
        ...REQUEST,
        cacheStore: store,
        retry: { maxRetries: 1, baseDelayMs: 1 },
      })
    ).resolves.toBe("recovered");
    expect(requestCount).toBe(2);
  });

  it("waits for retry-after before retrying a 429", async () => {
    stubFetch([
      new Response("slow down", {
        status: 429,
        headers: { "retry-after": "1" },
      }),
      new Response("recovered", { status: 200 }),
    ]);
    const { store } = makeMemoryStore();
    const requestedAt: number[] = [];
    const stubbedFetch = global.fetch;

    const program = gen(function* () {
      const clock = yield* TestClock.testClockWith((testClock) =>
        succeed(testClock)
      );
      const timedFetch: FetchHandler = (input, init) => {
        requestedAt.push(clock.currentTimeMillisUnsafe());
        return stubbedFetch(input, init);
      };
      global.fetch = Object.assign(timedFetch, {
        preconnect: stubbedFetch.preconnect,
      });
      const fiber = yield* forkChild(
        fetchCachedTextFile({
          ...REQUEST,
          cacheStore: store,
          retry: { maxRetries: 1, baseDelayMs: 1 },
        })
      );
      for (let step = 0; step < 300; step++) {
        yield* clock.withLive(sleep("1 millis"));
        if (requestCount >= 2) {
          break;
        }
        yield* clock.adjust("10 millis");
      }
      return yield* join(fiber);
    });

    await expect(
      runPromise(
        program.pipe(provide(fetchHttpClientLayer), provide(TestClock.layer()))
      )
    ).resolves.toBe("recovered");
    expect(requestCount).toBe(2);
    const [firstAt = 0, retriedAt = 0] = requestedAt;
    expect(retriedAt - firstAt).toBeGreaterThanOrEqual(1000);
    expect(retriedAt - firstAt).toBeLessThan(2000);
  });

  it("sends the HF token only to huggingface.co", async () => {
    stubFetch([new Response("body", { status: 200 })]);
    const { store } = makeMemoryStore();

    await run({ ...HF_REQUEST, cacheStore: store, hfToken: "hf_test" });
    await run({ ...REQUEST, cacheStore: store, hfToken: "hf_test" });

    expect(sentHeaders.map((h) => h.get("authorization"))).toEqual([
      "Bearer hf_test",
      null,
    ]);
  });

  it("sends no authorization header when the token is empty", async () => {
    stubFetch([new Response("body", { status: 200 })]);
    const { store } = makeMemoryStore();

    await run({ ...HF_REQUEST, cacheStore: store, hfToken: "" });

    expect(sentHeaders[0]?.get("authorization")).toBeNull();
  });

  it("treats a 300 response as a failure rather than a body", async () => {
    stubFetch([new Response("moved", { status: 300 })]);
    const { store, entries } = makeMemoryStore();

    const outcome = await runPromise(
      fetchCachedTextFile({
        ...REQUEST,
        cacheStore: store,
        retry: { maxRetries: 0, baseDelayMs: 1 },
      }).pipe(result, provide(fetchHttpClientLayer))
    );

    assert(isFailure(outcome));
    assert(outcome.failure._tag === "CachedFileError");
    expect(outcome.failure.status).toBe(300);
    expect(entries.size).toBe(0);
  });

  it("fails without caching when the validator rejects a 200 body", async () => {
    stubFetch([
      new Response("<html>rate limited</html>", { status: 200 }),
      new Response('{"users":{}}', { status: 200 }),
    ]);
    const { store, entries } = makeMemoryStore();

    const outcome = await runPromise(
      fetchCachedTextFile({
        ...REQUEST,
        cacheStore: store,
        validate: jsonTextValidator("object"),
        retry: { maxRetries: 3, baseDelayMs: 1 },
      }).pipe(result, provide(fetchHttpClientLayer))
    );

    assert(isFailure(outcome));
    assert(outcome.failure._tag === "CachedFileError");
    expect(outcome.failure.status).toBeUndefined();
    expect(requestCount).toBe(1);
    expect(entries.size).toBe(0);
  });

  it("skips the store entirely when caching is disabled", async () => {
    stubFetch([new Response("body", { status: 200 })]);
    let reads = 0;
    let writes = 0;
    const { store } = makeMemoryStore({
      enabled: false,
      async readJson() {
        reads += 1;
        return undefined;
      },
      async writeJson() {
        writes += 1;
      },
    });

    await expect(run({ ...REQUEST, cacheStore: store })).resolves.toBe("body");
    expect(reads).toBe(0);
    expect(writes).toBe(0);
    expect(requestCount).toBe(1);
  });

  it("drains the body of a failed response", async () => {
    const failed = new Response("slow down", { status: 429 });
    const recovered = new Response("recovered", { status: 200 });
    const served: Response[] = [];
    global.fetch = fetchStub(() => {
      const response = served.length === 0 ? failed : recovered;
      served.push(response);
      requestCount += 1;
      return Promise.resolve(response);
    });
    const { store } = makeMemoryStore();

    await expect(
      run({
        ...REQUEST,
        cacheStore: store,
        retry: { maxRetries: 1, baseDelayMs: 1 },
      })
    ).resolves.toBe("recovered");
    expect(failed.bodyUsed).toBe(true);
  });

  it("returns the body even when the cache write fails", async () => {
    stubFetch([new Response("body", { status: 200 })]);
    const { store } = makeMemoryStore({
      writeJson() {
        return Promise.reject(new Error("gcs down"));
      },
    });

    await expect(run({ ...REQUEST, cacheStore: store })).resolves.toBe("body");
  });
});

describe("isHuggingFaceUrl", () => {
  it("matches huggingface.co and its subdomains only", () => {
    expect(isHuggingFaceUrl(HF_REQUEST.url)).toBe(true);
    expect(isHuggingFaceUrl("https://cdn-lfs.huggingface.co/x")).toBe(true);
    expect(isHuggingFaceUrl("https://nothuggingface.co/x")).toBe(false);
    expect(isHuggingFaceUrl(REQUEST.url)).toBe(false);
    expect(isHuggingFaceUrl("not a url")).toBe(false);
  });
});

describe("jsonTextValidator", () => {
  it("accepts only the expected JSON shape", () => {
    expect(jsonTextValidator("object")("{}")).toBeUndefined();
    expect(jsonTextValidator("array")("[]")).toBeUndefined();
    expect(jsonTextValidator("object")("[]")).toBeDefined();
    expect(jsonTextValidator("array")("{}")).toBeDefined();
    expect(jsonTextValidator("object")("<html>")).toBeDefined();
  });
});

describe("parseRetryAfterMs", () => {
  it("parses delay seconds and http dates", () => {
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    expect(parseRetryAfterMs(undefined, now)).toBeUndefined();
    expect(parseRetryAfterMs("", now)).toBeUndefined();
    expect(parseRetryAfterMs("  ", now)).toBeUndefined();
    expect(parseRetryAfterMs("2", now)).toBe(2000);
    expect(parseRetryAfterMs("-1", now)).toBeUndefined();
    expect(parseRetryAfterMs("Thu, 01 Jan 2026 00:00:05 GMT", now)).toBe(5000);
    expect(parseRetryAfterMs("Wed, 31 Dec 2025 23:59:00 GMT", now)).toBe(0);
    expect(parseRetryAfterMs("soon", now)).toBeUndefined();
  });
});
