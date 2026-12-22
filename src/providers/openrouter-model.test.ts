import { afterEach, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";

import {
  all,
  exit as effectExit,
  gen,
  provide,
  runPromiseExit,
} from "effect/Effect";
import { provide as layerProvide } from "effect/Layer";

import { assertSuccess } from "../../test/helpers/exit-asserts";
import { fetchStub } from "../../test/helpers/fetch-stub";
import type {
  BenchmarkRoutingReceipt,
  RoutingResponse,
} from "../client-routing";
import { definePolicy } from "../client-routing";
import { Model } from "../harness/model";
import { fetchHttpClientLayer } from "../internal/http-client";
import { makeOpenRouterModelLayer } from "./openrouter-model";

function withFunctionCall(stream: string): string {
  return stream
    .split("\n")
    .map((line) => {
      if (!line.startsWith("data: ") || line === "data: [DONE]") {
        return line;
      }
      const event: unknown = JSON.parse(line.slice(6));
      if (
        typeof event !== "object" ||
        event === null ||
        !("type" in event) ||
        event.type !== "response.completed" ||
        !("response" in event)
      ) {
        return line;
      }
      const response = event.response;
      if (
        typeof response !== "object" ||
        response === null ||
        !("output" in response) ||
        !Array.isArray(response.output)
      ) {
        return line;
      }
      return `data: ${JSON.stringify({
        ...event,
        response: {
          ...response,
          output: [
            ...response.output,
            {
              type: "function_call",
              id: "item-1",
              call_id: "call-1",
              name: "lookup",
              arguments: '{"x":1}',
            },
          ],
        },
      })}`;
    })
    .join("\n");
}

describe("openrouter-model", () => {
  let restore: (() => void) | undefined;

  afterEach(() => {
    restore?.();
    restore = undefined;
  });

  it("uses the Responses endpoint with streaming and cache control", async () => {
    const stream = withFunctionCall(
      await readFile(
        new URL(
          "../../test/fixtures/advisor-responses-stream.sse",
          import.meta.url
        ),
        "utf8"
      )
    );
    const originalFetch = globalThis.fetch;
    let request: Request | undefined;
    globalThis.fetch = fetchStub(async (input, init) => {
      request = input instanceof Request ? input : new Request(input, init);
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    restore = () => {
      globalThis.fetch = originalFetch;
    };

    const exit = await runPromiseExit(
      gen(function* () {
        const model = yield* Model;
        return yield* model.generate(
          [
            { role: "system", content: "rules" },
            { role: "user", content: "question" },
          ],
          {
            temperature: 0,
            reasoningEffort: "high",
            tools: [
              {
                type: "function",
                function: {
                  name: "lookup",
                  description: "Find a record",
                  parameters: { type: "object" },
                },
              },
            ],
          }
        );
      }).pipe(
        provide(
          makeOpenRouterModelLayer({
            model: "openai/gpt-5",
            apiKey: "sk-test",
            baseUrl: "https://example.test",
          }).pipe(layerProvide(fetchHttpClientLayer))
        )
      )
    );
    assertSuccess(exit);
    expect(request?.url).toBe("https://example.test/api/v1/responses");
    const body: unknown = JSON.parse(await request!.clone().text());
    expect(body).toMatchObject({
      input: [
        { type: "message", role: "system", content: "rules" },
        { type: "message", role: "user", content: "question" },
      ],
      stream: true,
      cache_control: { type: "ephemeral" },
      temperature: 0,
    });
    expect(exit.value.completion).toBe("4");
    expect(exit.value.message.toolCalls?.[0]).toEqual({
      id: "call-1",
      type: "function",
      function: { name: "lookup", arguments: '{"x":1}' },
    });
    expect(exit.value.message.responseItems?.at(-1)).toMatchObject({
      call_id: "call-1",
    });
    expect(exit.value.rawResponse).toBeUndefined();
  });

  it("routes once across a retry, keeping trace headers and auth", async () => {
    const receipts: unknown[] = [];
    const responses: RoutingResponse[] = [];
    const wireModels: unknown[] = [];
    let decisions = 0;
    const stream = await readFile(
      new URL(
        "../../test/fixtures/advisor-responses-stream.sse",
        import.meta.url
      ),
      "utf8"
    );
    const originalFetch = globalThis.fetch;
    let request: Request | undefined;
    globalThis.fetch = fetchStub(async (input, init) => {
      request = input instanceof Request ? input : new Request(input, init);
      const body = await request.clone().json();
      wireModels.push(body.model);
      if (wireModels.length === 1) {
        return Response.json(
          { error: { message: "retry", code: 429 } },
          { status: 429, headers: { "x-openrouter-cache-status": "MISS" } }
        );
      }
      return new Response(stream, {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-openrouter-cache-status": "HIT",
        },
      });
    });
    restore = () => {
      globalThis.fetch = originalFetch;
    };

    const traceparent =
      "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01";
    const exit = await runPromiseExit(
      gen(function* () {
        const model = yield* Model;
        return yield* model.generate([{ role: "user", content: "question" }], {
          temperature: 0,
          reasoningEffort: "high",
        });
      }).pipe(
        provide(
          makeOpenRouterModelLayer({
            model: "test/base",
            apiKey: "sk-test",
            baseUrl: "https://example.test",
            retry: { maxRetries: 1, baseDelayMs: 0 },
            routing: {
              candidates: ["test/base", "test/selected"],
              policy: definePolicy({
                id: "test",
                initialState: 0,
                route: ({ state }) => {
                  decisions += 1;
                  return { model: "test/selected", state: state + 1 };
                },
                onResponse: ({ response, state }) => {
                  responses.push(response);
                  return state;
                },
              }),
              onReceipt: (receipt) => receipts.push(receipt),
            },
            traceHeaders: {
              traceparent,
              "x-benchmark-trace": "test-trace-key",
              authorization: "Bearer attacker-key",
            },
          }).pipe(layerProvide(fetchHttpClientLayer))
        )
      )
    );
    assertSuccess(exit);
    expect(request?.url).toBe("https://example.test/api/v1/responses");
    expect(request?.headers.get("traceparent")).toBe(traceparent);
    expect(request?.headers.get("x-benchmark-trace")).toBe("test-trace-key");
    expect(request?.headers.get("authorization")).toBe("Bearer sk-test");
    expect(await request?.json()).toMatchObject({
      model: "test/selected",
      temperature: 0,
    });
    expect(wireModels).toEqual(["test/selected", "test/selected"]);
    expect(decisions).toBe(1);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      failed: false,
      httpStatus: 200,
      responseCacheHit: true,
      usage: { cachedTokens: 0, cacheWriteTokens: null, reasoningTokens: 64 },
    });
    expect(receipts).toMatchObject([
      {
        policyId: "test",
        selectedModel: "test/selected",
        requestedModel: "test/base",
        servedModel: "openai/gpt-5",
        costUsd: 0.0046999,
        failed: false,
      },
    ]);
  });

  it("uses prompt cache metadata for the next decision and preserves missing detail fields", async () => {
    const stream = await readFile(
      new URL(
        "../../test/fixtures/advisor-responses-stream.sse",
        import.meta.url
      ),
      "utf8"
    );
    const warmed = stream.replace(
      '"cached_tokens":0',
      '"cached_tokens":512,"cache_write_tokens":32'
    );
    const missing = stream
      .replace('"input_tokens_details":{"cached_tokens":0},', "")
      .replace('"output_tokens_details":{"reasoning_tokens":64},', "");
    const originalFetch = globalThis.fetch;
    const models: unknown[] = [];
    const feedback: RoutingResponse[] = [];
    globalThis.fetch = fetchStub(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      const body = await request.json();
      models.push(body.model);
      const headers = new Headers({ "content-type": "text/event-stream" });
      if (models.length === 1) {
        headers.set("x-openrouter-cache-status", "MISS");
      }
      return new Response(models.length === 1 ? warmed : missing, { headers });
    });
    restore = () => {
      globalThis.fetch = originalFetch;
    };
    const layer = makeOpenRouterModelLayer({
      model: "test/base",
      apiKey: "fake",
      baseUrl: "https://example.test",
      retry: { maxRetries: 0 },
      routing: {
        candidates: ["test/base", "test/warm"],
        policy: definePolicy({
          id: "cache",
          initialState: { warm: false },
          route: ({ state }) => ({
            model: state.warm ? "test/warm" : "test/base",
          }),
          onResponse: ({ response }) => {
            feedback.push(response);
            return {
              warm:
                response.responseCacheHit === false &&
                (response.usage.cachedTokens ?? 0) > 0,
            };
          },
        }),
        onReceipt: () => undefined,
      },
    }).pipe(layerProvide(fetchHttpClientLayer));
    const exit = await runPromiseExit(
      gen(function* () {
        const model = yield* Model;
        for (const content of ["first", "second"]) {
          yield* model.generate([{ role: "user", content }], {
            temperature: 0,
            reasoningEffort: "none",
          });
        }
      }).pipe(provide(layer))
    );
    assertSuccess(exit);
    expect(models).toEqual(["test/base", "test/warm"]);
    expect(feedback[0]).toMatchObject({
      httpStatus: 200,
      responseCacheHit: false,
      usage: { cachedTokens: 512, cacheWriteTokens: 32, reasoningTokens: 64 },
    });
    expect(feedback[1]).toMatchObject({
      httpStatus: 200,
      responseCacheHit: null,
      usage: {
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
      },
    });
  });

  it("feeds streaming usage, latency, and error responses into stateful policies without holding lock across provider calls", async () => {
    const stream = await readFile(
      new URL(
        "../../test/fixtures/advisor-responses-stream.sse",
        import.meta.url
      ),
      "utf8"
    );
    const receipts: BenchmarkRoutingReceipt[] = [];
    const responses: RoutingResponse[] = [];
    let callIndex = 0;
    const bothStarted = Promise.withResolvers<undefined>();
    let inFlight = 0;
    let maxInFlight = 0;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchStub(async () => {
      callIndex += 1;
      const current = callIndex;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (current === 2) {
        bothStarted.resolve(undefined);
      }
      await bothStarted.promise;
      inFlight -= 1;
      if (current === 2) {
        return new Response(JSON.stringify({ error: { message: "boom" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    restore = () => {
      globalThis.fetch = originalFetch;
    };

    const policy = definePolicy({
      id: "adaptive-v1",
      initialState: { failures: 0, turns: 0 },
      route: ({ state }) => ({
        model: state.failures > 0 ? "test/base" : "test/selected",
        state: { ...state, turns: state.turns + 1 },
      }),
      onResponse: ({ response, state }) => {
        responses.push(response);
        return {
          ...state,
          failures: state.failures + (response.failed ? 1 : 0),
        };
      },
    });

    const layer = makeOpenRouterModelLayer({
      model: "test/base",
      apiKey: "sk-test",
      baseUrl: "https://example.test",
      retry: { maxRetries: 0, baseDelayMs: 0 },
      routing: {
        candidates: ["test/base", "test/selected"],
        policy,
        onReceipt: (receipt) => receipts.push(receipt),
      },
    }).pipe(layerProvide(fetchHttpClientLayer));

    const exit = await runPromiseExit(
      gen(function* () {
        const model = yield* Model;
        const concurrent = yield* all(
          [
            effectExit(
              model.generate([{ role: "user", content: "q1" }], {
                temperature: 0,
                reasoningEffort: "none",
              })
            ),
            effectExit(
              model.generate([{ role: "user", content: "q2" }], {
                temperature: 0,
                reasoningEffort: "none",
              })
            ),
          ],
          { concurrency: 2 }
        );
        const third = yield* model.generate([{ role: "user", content: "q3" }], {
          temperature: 0,
          reasoningEffort: "none",
        });
        return { concurrent, third };
      }).pipe(provide(layer))
    );
    assertSuccess(exit);
    expect(maxInFlight).toBe(2);
    expect(receipts).toHaveLength(3);
    expect(responses).toHaveLength(3);
    const success = receipts.find((entry) => !entry.failed);
    const failure = receipts.find((entry) => entry.failed);
    expect(success).toMatchObject({
      policyId: "adaptive-v1",
      requestedModel: "test/base",
      selectedModel: "test/selected",
      servedModel: "openai/gpt-5",
      costUsd: 0.0046999,
      failed: false,
    });
    expect(success?.usage.inputTokens).toBeGreaterThan(0);
    expect(success?.usage.outputTokens).toBeGreaterThan(0);
    expect(success?.usage.totalTokens).toBeGreaterThan(0);
    expect(typeof success?.latencyMs).toBe("number");
    expect(failure).toMatchObject({
      httpStatus: 500,
      responseCacheHit: null,
      policyId: "adaptive-v1",
      requestedModel: "test/base",
      selectedModel: "test/selected",
      servedModel: null,
      costUsd: null,
      usage: { inputTokens: null, outputTokens: null, totalTokens: null },
      failed: true,
    });
    expect(typeof failure?.latencyMs).toBe("number");
    expect(responses.find((entry) => entry.failed)).toMatchObject({
      requestedModel: "test/base",
      selectedModel: "test/selected",
      servedModel: null,
      costUsd: null,
      usage: { inputTokens: null, outputTokens: null, totalTokens: null },
      failed: true,
    });
    expect(receipts[2]?.selectedModel).toBe("test/base");
    expect(receipts[2]?.failed).toBe(false);
    const freshReceipts: BenchmarkRoutingReceipt[] = [];
    const freshExit = await runPromiseExit(
      gen(function* () {
        const model = yield* Model;
        return yield* model.generate([{ role: "user", content: "q4" }], {
          temperature: 0,
          reasoningEffort: "none",
        });
      }).pipe(
        provide(
          makeOpenRouterModelLayer({
            model: "test/base",
            apiKey: "sk-test",
            baseUrl: "https://example.test",
            retry: { maxRetries: 0, baseDelayMs: 0 },
            routing: {
              candidates: ["test/base", "test/selected"],
              policy,
              onReceipt: (receipt) => freshReceipts.push(receipt),
            },
          }).pipe(layerProvide(fetchHttpClientLayer))
        )
      )
    );
    assertSuccess(freshExit);
    expect(freshReceipts[0]?.selectedModel).toBe("test/selected");
  });
});
