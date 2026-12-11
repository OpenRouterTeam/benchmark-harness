import { describe, expect, it, spyOn } from "bun:test";
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";

import type { StreamEvents } from "@openrouter/sdk/models";
import { OpenRouterError } from "@openrouter/sdk/models/errors/openroutererror";
import { streamEventsFromJSON } from "@openrouter/sdk/models/streamevents";
import { findErrorOption } from "effect/Cause";
import {
  flatMap,
  gen,
  provide,
  runPromise,
  runPromiseExit,
} from "effect/Effect";
import { getOrThrow } from "effect/Option";

import { assertFailure } from "../../test/helpers/exit-asserts";
import { fetchStub } from "../../test/helpers/fetch-stub";
import { isSystemicModelError } from "../harness/core";
import { assertSuccess as assertResultSuccess } from "../internal/testing";
import { parseSchema, z } from "../internal/zod";
import {
  getCollectedGenerationIdEntries,
  getCollectedGenerationIds,
  withFreshGenerationIds,
} from "../runtime/generation-ids";
import { withCurrentSampleId } from "../runtime/request-session-id";
import { withCurrentEpoch, withRunAttempt } from "../runtime/response-cache";
import type { ModelErrorIdentifiers } from "./request-identifiers";
import {
  consumeStream,
  extractMessageText,
  extractReasoning,
  findOutputItems,
  makeResponsesLayer,
  providerNameFromErrorBody,
  Responses,
  ResponsesError,
  toModelError,
  usageFromResponses,
} from "./responses-client";

const TerminalFixtureSchema = z.object({
  output: z.array(z.record(z.string(), z.unknown())),
  usage: z.record(z.string(), z.unknown()),
});

async function readTerminalFixture(): Promise<
  z.infer<typeof TerminalFixtureSchema>
> {
  const raw = await readFile(
    new URL(
      "../../test/fixtures/advisor-responses-terminal.json",
      import.meta.url
    ),
    "utf8"
  );
  const result = parseSchema(TerminalFixtureSchema, JSON.parse(raw));
  assertResultSuccess(result);
  return result.success;
}

async function readStreamFixture(): Promise<string> {
  return readFile(
    new URL(
      "../../test/fixtures/advisor-responses-stream.sse",
      import.meta.url
    ),
    "utf8"
  );
}

async function readUnknownTerminalFixture(): Promise<StreamEvents> {
  const raw = await readFile(
    new URL(
      "../../test/fixtures/anthropic-responses-unknown-terminal.json",
      import.meta.url
    ),
    "utf8"
  );
  const parsed = streamEventsFromJSON(raw);
  if (!parsed.ok) {
    throw parsed.error;
  }
  return parsed.value;
}
describe("extractMessageText", () => {
  it("concatenates output_text from message items", () => {
    const output = [
      {
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "thinking..." }],
      },
      {
        type: "message",
        content: [
          { type: "output_text", text: "Hello " },
          { type: "output_text", text: "world" },
        ],
      },
      { type: "openrouter:fusion", responses: [] },
    ];
    expect(extractMessageText(output)).toBe("Hello world");
  });
  it("ignores non-output_text content parts and non-message items", () => {
    const output = [
      {
        type: "message",
        content: [
          { type: "input_text", text: "ignored" },
          { type: "output_text", text: "kept" },
        ],
      },
    ];
    expect(extractMessageText(output)).toBe("kept");
  });
  it("returns empty string for no message items", () => {
    expect(extractMessageText([{ type: "reasoning" }])).toBe("");
    expect(extractMessageText([])).toBe("");
  });
});
describe("extractReasoning", () => {
  it("normalizes plaintext reasoning content into readable reasoning and text details", () => {
    expect(
      extractReasoning([
        {
          type: "reasoning",
          id: "rs_1",
          content: [
            { type: "reasoning_text", text: "1. Analyze the request" },
            { type: "reasoning_text", text: "2. Answer" },
          ],
          summary: [],
        },
        { type: "message", content: [{ type: "output_text", text: "B" }] },
      ])
    ).toEqual({
      reasoning: "1. Analyze the request\n\n2. Answer",
      reasoningDetails: [
        {
          type: "reasoning.text",
          text: "1. Analyze the request",
          id: "rs_1",
        },
        { type: "reasoning.text", text: "2. Answer", id: "rs_1" },
      ],
    });
  });

  it("carries the signature and format of a plaintext item", () => {
    expect(
      extractReasoning([
        {
          type: "reasoning",
          id: "rs_1",
          format: "anthropic-claude-v1",
          signature: "sig",
          content: [{ type: "reasoning_text", text: "thought" }],
        },
      ])
    ).toEqual({
      reasoning: "thought",
      reasoningDetails: [
        {
          type: "reasoning.text",
          text: "thought",
          id: "rs_1",
          format: "anthropic-claude-v1",
          signature: "sig",
        },
      ],
    });
  });

  it("keeps an encrypted blob as a detail and emits no readable reasoning", () => {
    expect(
      extractReasoning([
        {
          type: "reasoning",
          id: "rs_2",
          encrypted_content: "gAAAAAopaque",
          summary: [],
        },
      ])
    ).toEqual({
      reasoningDetails: [
        { type: "reasoning.encrypted", data: "gAAAAAopaque", id: "rs_2" },
      ],
    });
  });

  it("falls back to provider summaries when no plaintext is exposed", () => {
    expect(
      extractReasoning([
        {
          type: "reasoning",
          id: "rs_3",
          summary: [
            { type: "summary_text", text: "Considered two options" },
            { type: "summary_text", text: "Picked the second" },
          ],
          encrypted_content: "blob",
        },
      ])
    ).toEqual({
      reasoning: "Considered two options\n\nPicked the second",
      reasoningDetails: [
        {
          type: "reasoning.summary",
          summary: "Considered two options",
          id: "rs_3",
        },
        {
          type: "reasoning.summary",
          summary: "Picked the second",
          id: "rs_3",
        },
        { type: "reasoning.encrypted", data: "blob", id: "rs_3" },
      ],
    });
  });

  it("prefers plaintext over summaries for readable reasoning while keeping both details", () => {
    const result = extractReasoning([
      {
        type: "reasoning",
        content: [{ type: "reasoning_text", text: "raw thought" }],
        summary: [{ type: "summary_text", text: "short summary" }],
      },
    ]);
    expect(result.reasoning).toBe("raw thought");
    expect(result.reasoningDetails).toEqual([
      { type: "reasoning.text", text: "raw thought" },
      { type: "reasoning.summary", summary: "short summary" },
    ]);
  });

  it("joins plaintext across multiple reasoning items in wire order", () => {
    expect(
      extractReasoning([
        {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "first" }],
        },
        { type: "function_call", call_id: "c1", name: "t", arguments: "{}" },
        {
          type: "reasoning",
          content: [{ type: "reasoning_text", text: "second" }],
        },
      ]).reasoning
    ).toBe("first\n\nsecond");
  });

  it("returns nothing when no reasoning item is present", () => {
    expect(
      extractReasoning([
        { type: "message", content: [{ type: "output_text", text: "B" }] },
      ])
    ).toEqual({});
  });

  it("returns nothing for a reasoning item carrying no reasoning at all", () => {
    expect(
      extractReasoning([
        { type: "reasoning", id: "rs_4", summary: [], content: [] },
      ])
    ).toEqual({});
  });

  it("skips malformed parts rather than repairing them", () => {
    expect(
      extractReasoning([
        {
          type: "reasoning",
          content: [
            "not-an-object",
            { type: "reasoning_text" },
            { type: "reasoning_text", text: "" },
            { type: "reasoning_text", text: 42 },
            { type: "reasoning_text", text: "kept" },
          ],
          summary: "not-an-array",
          encrypted_content: 7,
        },
      ])
    ).toEqual({
      reasoning: "kept",
      reasoningDetails: [{ type: "reasoning.text", text: "kept" }],
    });
  });
});
describe("findOutputItems", () => {
  it("returns all items matching the type", () => {
    const output = [
      { type: "openrouter:fusion", status: "completed" },
      { type: "message" },
      { type: "openrouter:fusion", status: "incomplete" },
    ];
    const fusion = findOutputItems(output, "openrouter:fusion");
    expect(fusion).toHaveLength(2);
    expect(fusion[0]!.status).toBe("completed");
  });
  it("returns empty when no match", () => {
    expect(findOutputItems([{ type: "message" }], "openrouter:fusion")).toEqual(
      []
    );
  });
});
describe("toModelError", () => {
  it("passes through explicit status", () => {
    const err = toModelError(
      new ResponsesError({ message: "fail", retryable: true, status: 429 })
    );
    expect(err.message).toBe("fail");
    expect(err.status).toBe(429);
  });
  it("synthesizes status 500 for retryable errors without status", () => {
    const err = toModelError(
      new ResponsesError({ message: "stream err", retryable: true })
    );
    expect(err.status).toBe(500);
  });
  it("omits status for non-retryable errors without status", () => {
    const err = toModelError(
      new ResponsesError({ message: "permanent", retryable: false })
    );
    expect(err.status).toBeUndefined();
  });
  it("carries the upstream provider name so a forwarded 403 is not treated as systemic", () => {
    const err = toModelError(
      new ResponsesError({
        message: "forbidden",
        retryable: false,
        status: 403,
        providerName: "Google AI Studio",
      })
    );
    expect(err.providerName).toBe("Google AI Studio");
    expect(isSystemicModelError(err)).toBe(false);
    expect(
      isSystemicModelError(
        toModelError(
          new ResponsesError({
            message: "forbidden",
            retryable: false,
            status: 403,
          })
        )
      )
    ).toBe(true);
  });
});
describe("providerNameFromErrorBody", () => {
  it("reads provider_name from an OpenRouter provider error body", () => {
    const body = JSON.stringify({
      error: {
        message: "Provider returned error",
        code: 403,
        metadata: {
          raw: "PERMISSION_DENIED",
          provider_name: "Google AI Studio",
        },
      },
    });
    expect(providerNameFromErrorBody(body)).toBe("Google AI Studio");
  });
  it("returns undefined for non-provider or non-JSON bodies", () => {
    expect(
      providerNameFromErrorBody(
        JSON.stringify({ error: { message: "User not found.", code: 401 } })
      )
    ).toBeUndefined();
    expect(providerNameFromErrorBody("<html>upstream</html>")).toBeUndefined();
  });
});
describe("usageFromResponses", () => {
  it("maps camelCase SDK usage keys", () => {
    expect(
      usageFromResponses({
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
        cost: 0.01,
        outputTokensDetails: { reasoningTokens: 2 },
      })
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      reasoningTokens: 2,
      totalCost: 0.01,
    });
  });
  it("maps snake_case passthrough keys", () => {
    expect(
      usageFromResponses({
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        output_tokens_details: { reasoning_tokens: 2 },
      })
    ).toEqual({
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      reasoningTokens: 2,
    });
  });
  it("returns undefined for null usage", () => {
    expect(usageFromResponses(null)).toBeUndefined();
  });
  it("maps server tool usage in snake_case and camelCase forms", () => {
    expect(
      usageFromResponses({
        server_tool_use_details: {
          web_search_requests: 2,
          tool_calls_requested: 3,
          tool_calls_executed: 1,
        },
      })
    ).toEqual({
      serverToolUse: {
        webSearchRequests: 2,
        toolCallsRequested: 3,
        toolCallsExecuted: 1,
      },
    });
    expect(
      usageFromResponses({
        serverToolUseDetails: {
          webSearchRequests: 4,
          toolCallsRequested: 5,
          toolCallsExecuted: 6,
        },
      })
    ).toEqual({
      serverToolUse: {
        webSearchRequests: 4,
        toolCallsRequested: 5,
        toolCallsExecuted: 6,
      },
    });
  });
  it("maps server_tool_use_details from the real advisor terminal fixture", async () => {
    const terminal = await readTerminalFixture();
    expect(usageFromResponses(terminal.usage)).toEqual({
      inputTokens: 770,
      outputTokens: 186,
      totalTokens: 956,
      reasoningTokens: 64,
      totalCost: 0.0046999,
      serverToolUse: { toolCallsRequested: 1, toolCallsExecuted: 1 },
    });
  });
});
describe("consumeStream", () => {
  it("accepts an SDK-unknown terminal event from its raw payload", async () => {
    const event = await readUnknownTerminalFixture();
    expect(event).toMatchObject({
      type: "UNKNOWN",
      isUnknown: true,
    });
    async function* stream(): AsyncGenerator<StreamEvents> {
      yield event;
    }

    const result = await consumeStream(stream());

    expect(result).toMatchObject({
      id: "resp_gen-1786655075-eVP4Gc0sViFYYwAW3jR0",
      model: "anthropic/claude-opus-4.8",
      status: "completed",
      usage: {
        inputTokens: 414,
        outputTokens: 69,
        totalTokens: 483,
      },
    });
  });
  it("forwards every stream event to onEvent, including the terminal one", async () => {
    const events: StreamEvents[] = [
      {
        type: "response.output_item.added",
        outputIndex: 0,
        sequenceNumber: 1,
        item: { type: "reasoning", id: "r-1", summary: [] },
      },
      {
        type: "response.completed",
        sequenceNumber: 2,
        response: {
          id: "resp-1",
          createdAt: 0,
          model: "m",
          object: "response",
          output: [],
          parallelToolCalls: true,
          status: "completed",
          toolChoice: "auto",
          tools: [],
          error: null,
          incompleteDetails: null,
          instructions: null,
          temperature: null,
          topP: null,
          completedAt: null,
          frequencyPenalty: null,
          metadata: null,
          presencePenalty: null,
        },
      },
    ];
    async function* stream(): AsyncGenerator<StreamEvents> {
      yield* events;
    }
    const seen: string[] = [];
    const result = await consumeStream(stream(), (event) =>
      seen.push(event.type)
    );
    expect(seen).toEqual(["response.output_item.added", "response.completed"]);
    expect(result?.id).toBe("resp-1");
  });
  it("includes initial request identifiers in stream errors", async () => {
    async function* stream(): AsyncGenerator<StreamEvents> {
      yield {
        type: "response.failed",
        sequenceNumber: 1,
        response: {
          id: "gen-789",
          createdAt: 0,
          model: "m",
          object: "response",
          output: [],
          parallelToolCalls: true,
          status: "failed",
          toolChoice: "auto",
          tools: [],
          error: { code: "server_error", message: "upstream" },
          incompleteDetails: null,
          instructions: null,
          temperature: null,
          topP: null,
          completedAt: null,
          frequencyPenalty: null,
          metadata: null,
          presencePenalty: null,
        },
      };
    }
    const initialIdentifiers: ModelErrorIdentifiers = {
      cfRay: "ray-123",
      xRequestId: "req-456",
    };
    const error = await consumeStream(
      stream(),
      undefined,
      initialIdentifiers
    ).catch((cause: unknown) => cause);
    assert(error instanceof ResponsesError);
    expect(error.cfRay).toBe("ray-123");
    expect(error.xRequestId).toBe("req-456");
    expect(error.generationId).toBe("gen-789");
    expect(error.message).toContain("generation_id=gen-789");
    expect(error.message.match(/generation_id=gen-789/g)).toHaveLength(1);
    expect(initialIdentifiers.generationId).toBe("gen-789");
  });
  it("includes response headers once when stream iteration raises an SDK error", async () => {
    async function* stream(): AsyncGenerator<StreamEvents> {
      throw new OpenRouterError("upstream", {
        response: new Response("failure", {
          status: 503,
          headers: {
            "cf-ray": "ray-123",
            "x-request-id": "req-456",
          },
        }),
        request: new Request("https://example.test"),
        body: "failure",
      });
    }
    const error = await consumeStream(stream()).catch(
      (cause: unknown) => cause
    );
    assert(error instanceof ResponsesError);
    expect(error.cfRay).toBe("ray-123");
    expect(error.xRequestId).toBe("req-456");
    expect(error.message.match(/cf_ray=ray-123/g)).toHaveLength(1);
    expect(error.message.match(/x_request_id=req-456/g)).toHaveLength(1);
  });
  it("extracts the provider name from a forwarded provider error body", async () => {
    const body = JSON.stringify({
      error: {
        message: "Provider returned error",
        code: 403,
        metadata: {
          raw: "PERMISSION_DENIED",
          provider_name: "Google AI Studio",
        },
      },
    });
    async function* stream(): AsyncGenerator<StreamEvents> {
      throw new OpenRouterError("upstream", {
        response: new Response(body, { status: 403 }),
        request: new Request("https://example.test"),
        body,
      });
    }
    const error = await consumeStream(stream()).catch(
      (cause: unknown) => cause
    );
    assert(error instanceof ResponsesError);
    expect(error.status).toBe(403);
    expect(error.providerName).toBe("Google AI Studio");
  });
});
describe("makeResponsesLayer", () => {
  it.each([
    [{ "cf-access-client-id": "id", "cf-access-client-secret": "s" }, "error"],
    [undefined, "follow"],
  ] as const)(
    "refuses redirects only when the request carries Cloudflare Access headers (%j)",
    async (traceHeaders, expected) => {
      const previousFetch = globalThis.fetch;
      const redirects: RequestRedirect[] = [];
      globalThis.fetch = fetchStub(async (request) => {
        assert(request instanceof Request);
        redirects.push(request.redirect);
        await request.text();
        return new Response(
          JSON.stringify({ id: "r", output: [], usage: undefined }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      });
      try {
        await runPromise(
          gen(function* run() {
            const responses = yield* Responses;
            yield* responses.send(
              {
                model: "m",
                input: [{ type: "message", role: "user", content: "hi" }],
              },
              { timeoutMs: 1000, extraBody: { transforms: ["t"] } }
            );
          }).pipe(
            provide(
              makeResponsesLayer({
                apiKey: "sk-test",
                baseUrl: "https://example.test",
                traceHeaders,
              })
            )
          )
        ).catch(() => undefined);
        expect(redirects).toEqual([expected]);
      } finally {
        globalThis.fetch = previousFetch;
      }
    }
  );

  it("streams input items as JSON identical to the SDK body", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    const input = [
      { type: "message", role: "user", content: "hi" },
      {
        type: "function_call",
        callId: "c1",
        name: "KB_search",
        arguments: "{}",
      },
      {
        type: "function_call_output",
        callId: "c1",
        output: "’".repeat(1_000_000),
      },
      {
        type: "function_call_output",
        callId: "c1",
        output: "x".repeat(1_000_000),
      },
    ] as const;
    const captured: { body: unknown; isStream: boolean; chunks: number }[] = [];
    globalThis.fetch = fetchStub(async (request, init) => {
      assert(request instanceof Request);
      assert(init === undefined);
      const isStream = request.body !== null;
      let chunks = 0;
      let text = "";
      const decoder = new TextDecoder();
      for await (const chunk of request.body ?? []) {
        chunks += 1;
        text += decoder.decode(chunk, { stream: true });
      }
      captured.push({ body: JSON.parse(text), isStream, chunks });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      await runPromise(
        gen(function* run() {
          const responses = yield* Responses;
          yield* responses.send(
            { model: "m", input: [...input] },
            { timeoutMs: 1000, extraBody: { transforms: ["t"] } }
          );
        }).pipe(
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
            })
          )
        )
      );
      expect(captured).toHaveLength(1);
      expect(captured[0]?.chunks).toBeGreaterThan(1);
      expect(captured[0]?.body).toEqual({
        model: "m",
        service_tier: "auto",
        store: false,
        input: [
          { type: "message", role: "user", content: "hi" },
          {
            type: "function_call",
            call_id: "c1",
            name: "KB_search",
            arguments: "{}",
          },
          {
            type: "function_call_output",
            call_id: "c1",
            output: "’".repeat(1_000_000),
          },
          {
            type: "function_call_output",
            call_id: "c1",
            output: "x".repeat(1_000_000),
          },
        ],
        cache_control: { type: "ephemeral" },
        stream: true,
        transforms: ["t"],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("keeps an explicit extraBody input override", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    const capturedBodies: unknown[] = [];
    globalThis.fetch = fetchStub(async (request) => {
      assert(request instanceof Request);
      capturedBodies.push(await request.json());
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      await runPromise(
        gen(function* run() {
          const responses = yield* Responses;
          yield* responses.send(
            {
              model: "m",
              input: [{ type: "message", role: "user", content: "hi" }],
            },
            { timeoutMs: 1000, extraBody: { input: [] } }
          );
        }).pipe(
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
            })
          )
        )
      );
      expect(capturedBodies).toEqual([expect.objectContaining({ input: [] })]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("records generation ids and applies default or explicit prompt caching", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    const capturedBodies: unknown[] = [];
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = fetchStub(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      capturedBodies.push(await request.clone().json());
      capturedHeaders = request.headers;
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      const ids = await runPromise(
        withFreshGenerationIds(
          gen(function* run() {
            const responses = yield* Responses;
            yield* responses.send(
              { model: "m", input: [] },
              { timeoutMs: 1000 }
            );
            yield* responses.send(
              { model: "m", input: [] },
              {
                timeoutMs: 1000,
                extraBody: {
                  cache_control: { type: "ephemeral", ttl: "1h" },
                },
              }
            );
          }).pipe(
            flatMap(() => getCollectedGenerationIds),
            provide(
              makeResponsesLayer({
                apiKey: "sk-test",
                baseUrl: "https://example.test",
              })
            )
          )
        )
      );
      expect(ids).toEqual(["gen-1784161874-CXX4U5I6Ej7Z5hTnf0wU"]);
      expect(capturedBodies[0]).toMatchObject({
        cache_control: { type: "ephemeral" },
        stream: true,
      });
      expect(capturedBodies[1]).toMatchObject({
        cache_control: { type: "ephemeral", ttl: "1h" },
        stream: true,
      });
      expect(capturedHeaders?.get("http-referer")).toBe(
        "https://bench-harness.openrouter.ai/"
      );
      expect(capturedHeaders?.get("x-openrouter-title")).toBe(
        "OpenRouter: Bench Harness"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it.each(["agentic", "static"] as const)(
    "serializes input_video.processing=%s onto the wire",
    async (processing) => {
      const originalFetch = globalThis.fetch;
      const stream = await readStreamFixture();
      const capturedBodies: unknown[] = [];
      globalThis.fetch = fetchStub(async (input, init) => {
        const request =
          input instanceof Request ? input : new Request(input, init);
        capturedBodies.push(await request.clone().json());
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      });
      try {
        await runPromise(
          gen(function* run() {
            const responses = yield* Responses;
            yield* responses.send(
              {
                model: "m",
                input: [
                  {
                    type: "message",
                    role: "user",
                    content: [
                      {
                        type: "input_video",
                        videoUrl: "https://example.test/clip.mp4",
                        processing,
                      },
                    ],
                  },
                ],
              },
              { timeoutMs: 1000 }
            );
          }).pipe(
            provide(
              makeResponsesLayer({
                apiKey: "sk-test",
                baseUrl: "https://example.test",
              })
            )
          )
        );
        expect(capturedBodies[0]).toMatchObject({
          input: [
            {
              type: "message",
              role: "user",
              content: [
                {
                  type: "input_video",
                  video_url: "https://example.test/clip.mp4",
                  processing,
                },
              ],
            },
          ],
        });
      } finally {
        globalThis.fetch = originalFetch;
      }
    }
  );
  it("records the cache source id from the response header on cache hits", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    globalThis.fetch = fetchStub(
      async () =>
        new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-openrouter-cache-status": "HIT",
            "x-openrouter-cache-source-id": "gen-source",
          },
        })
    );
    try {
      const entries = await runPromise(
        withFreshGenerationIds(
          gen(function* run() {
            const responses = yield* Responses;
            yield* responses.send(
              { model: "m", input: [] },
              { timeoutMs: 1000 }
            );
          }).pipe(
            flatMap(() => getCollectedGenerationIdEntries),
            provide(
              makeResponsesLayer({
                apiKey: "sk-test",
                baseUrl: "https://example.test",
              })
            )
          )
        )
      );
      expect(entries).toEqual([
        {
          id: "gen-source",
          isCacheHit: true,
          countsTowardUsage: true,
          isResolvedSource: true,
        },
      ]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("preserves response headers on a failed SDK stream", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchStub(
      async () =>
        new Response('data: {"type":"error","message":"upstream"}\n\n', {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "cf-ray": "ray-123",
            "x-request-id": "req-456",
          },
        })
    );
    try {
      const exit = await runPromiseExit(
        gen(function* run() {
          const responses = yield* Responses;
          return yield* responses.send(
            { model: "m", input: [] },
            { timeoutMs: 1000 }
          );
        }).pipe(
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
            })
          )
        )
      );
      assertFailure(exit);
      const error = getOrThrow(findErrorOption(exit.cause));
      expect(error.cfRay).toBe("ray-123");
      expect(error.xRequestId).toBe("req-456");
      expect(error.message).toContain("cf_ray=ray-123");
      expect(error.message).toContain("x_request_id=req-456");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("classifies malformed SSE as a retryable response failure", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchStub(
      async () =>
        new Response("data: {not-json}\n\n", {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
    );
    try {
      const exit = await runPromiseExit(
        gen(function* run() {
          const responses = yield* Responses;
          return yield* responses.send(
            { model: "m", input: [] },
            { timeoutMs: 1000 }
          );
        }).pipe(
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
            })
          )
        )
      );
      assertFailure(exit);
      const error = getOrThrow(findErrorOption(exit.cause));
      expect(error.status).toBe(500);
      expect(error.retryable).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("sends response-cache headers with an epoch-scoped salt", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    const capturedBodies: unknown[] = [];
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = fetchStub(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      capturedBodies.push(await request.clone().json());
      capturedHeaders = request.headers;
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      await runPromise(
        gen(function* run() {
          const responses = yield* Responses;
          yield* responses.send(
            { model: "m", input: [] },
            { timeoutMs: 1000, extraBody: { top_k: 5 } }
          );
        }).pipe(
          withCurrentEpoch(2),
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
              sessionId: "wf-123",
            })
          )
        )
      );
      expect(capturedHeaders?.get("x-openrouter-cache")).toBe("true");
      expect(capturedHeaders?.get("x-openrouter-cache-salt")).toBe(
        "wf-123:epoch-2"
      );
      expect(capturedBodies[0]).toMatchObject({
        top_k: 5,
      });
      expect(capturedBodies[0]).not.toHaveProperty("cache_salt");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("sends a per-sample x-session-id while keeping the run-scoped cache salt", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    let capturedHeaders: Headers | undefined;
    globalThis.fetch = fetchStub(async (input, init) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      capturedHeaders = request.headers;
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });
    try {
      await runPromise(
        gen(function* run() {
          const responses = yield* Responses;
          yield* responses.send({ model: "m", input: [] }, { timeoutMs: 1000 });
        }).pipe(
          withCurrentSampleId("q/17"),
          withCurrentEpoch(2),
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
              sessionId: "wf-123",
            })
          )
        )
      );
      expect(capturedHeaders?.get("x-session-id")).toBe("wf-123.2.q-17");
      expect(capturedHeaders?.get("x-openrouter-cache-salt")).toBe(
        "wf-123:epoch-2"
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
  it("warns when a retried run misses the response cache", async () => {
    const originalFetch = globalThis.fetch;
    const stream = await readStreamFixture();
    globalThis.fetch = fetchStub(
      async () =>
        new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "x-openrouter-cache-status": "MISS",
          },
        })
    );
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await runPromise(
        withRunAttempt(
          2,
          gen(function* run() {
            const responses = yield* Responses;
            yield* responses.send(
              { model: "m", input: [] },
              { timeoutMs: 1000 }
            );
          })
        ).pipe(
          withCurrentEpoch(2),
          provide(
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
              sessionId: "wf-123",
            })
          )
        )
      );
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, context] = warn.mock.calls[0] ?? [];
      expect(message).toBe(
        "Expected response cache hit on run retry but missed"
      );
      expect(context).toMatchObject({
        run_attempt: 2,
        cache_salt: "wf-123:epoch-2",
        cache_status: "MISS",
        model: "m",
      });
    } finally {
      warn.mockRestore();
      globalThis.fetch = originalFetch;
    }
  });
});
