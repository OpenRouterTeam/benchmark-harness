import { afterEach, describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

import type { ResponsesRequest, StreamEvents } from "@openrouter/sdk/models";
import type { Effect } from "effect/Effect";
import {
  fail as effectFail,
  forkChild,
  gen,
  promise,
  succeed as effectSucceed,
  provide,
  runPromise,
  runPromiseExit,
  suspend,
  tryPromise,
} from "effect/Effect";
import type { Exit } from "effect/Exit";
import { isFailure } from "effect/Exit";
import { join } from "effect/Fiber";
import { mergeAll, succeed as layerSucceed } from "effect/Layer";
import { TestClock } from "effect/testing";

import { fetchStub } from "../../../../test/helpers/fetch-stub";
import {
  noopCheckpointLayer,
  noopProgressLayer,
} from "../../../../test/helpers/noop-progress-layer";
import type { BenchmarkRoutingReceipt } from "../../../client-routing";
import type { TaskState } from "../../../harness/core";
import { initialTaskState } from "../../../harness/core";
import type {
  AgentStepEvent,
  CheckpointStore,
  ProgressReporter,
} from "../../../harness/progress";
import {
  makeProgressReporter,
  ProgressReporter as ProgressReporterTag,
} from "../../../harness/progress";
import { assertSuccess } from "../../../internal/testing";
import { parseSchema, z } from "../../../internal/zod";
import type {
  ResponsesResult,
  ResponsesSendOptions,
  ResponsesService,
} from "../../../providers/responses-client";
import {
  makeResponsesLayer,
  Responses,
  ResponsesError,
} from "../../../providers/responses-client";
import { BENCHMARK_LEAK_EXCLUDED_DOMAINS } from "./blocklist";
import type { SearchLaneConfig } from "./config";
import { SearchLaneConfigSchema } from "./config";
import { DEEP_RESEARCH_INSTRUCTIONS } from "./prompts";
import {
  SEARCH_SOLVER_METADATA_KEY,
  routerExtraBody,
  searchSolver,
} from "./solver";

const noopLayers = mergeAll(noopProgressLayer, noopCheckpointLayer);

type SolverEffect = Effect<
  TaskState,
  unknown,
  ProgressReporter | CheckpointStore
>;

function runSolver(effect: SolverEffect): Promise<TaskState> {
  return runPromise(effect.pipe(provide(noopLayers)));
}

function runSolverExit(
  effect: SolverEffect
): Promise<Exit<TaskState, unknown>> {
  return runPromiseExit(effect.pipe(provide(noopLayers)));
}

function makeLane(overrides: Record<string, unknown> = {}): SearchLaneConfig {
  const result = parseSchema(SearchLaneConfigSchema, {
    engine: "exa",
    maxAgentTurns: 3,
    ...overrides,
  });
  assertSuccess(result);
  return result.success;
}

const LANE = makeLane();

function fixtureResult(overrides: Partial<ResponsesResult>): ResponsesResult {
  return {
    id: "resp-1",
    model: "openai/gpt-5.4-nano",
    status: "completed",
    output: [],
    usage: null,
    text: "",
    generationId: "gen-1",
    provider: "OpenAI",
    generationTimeMs: 0,
    ...overrides,
  };
}

function fixtureService(
  result: ResponsesResult,
  onSend?: (body: ResponsesRequest) => void
): ResponsesService {
  return {
    send: (body) => {
      onSend?.(body);
      return effectSucceed(result);
    },
  };
}

const SolverMetadataSchema = z.object({
  citations: z.array(z.object({ url: z.string(), title: z.string() })),
  responseStatus: z.string().nullable(),
  provider: z.string().nullable(),
  generationId: z.string().nullable(),
});

function readMetadata(metadata: unknown): z.infer<typeof SolverMetadataSchema> {
  const parsed = parseSchema(SolverMetadataSchema, metadata);
  assertSuccess(parsed);
  return parsed.success;
}
describe("searchSolver", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("routes only the search generation, preserving native tools and retry feedback", async () => {
    const receipts: BenchmarkRoutingReceipt[] = [];
    const sent: ResponsesRequest[] = [];
    const solver = searchSolver(
      {
        send(body, options) {
          sent.push(body);
          if (sent.length === 1) {
            options?.onResponseStatus?.(429, true);
            return effectFail(
              new ResponsesError({ message: "retry", retryable: true })
            );
          }
          options?.onResponseStatus?.(200, false);
          return effectSucceed(fixtureResult({ text: "Exact Answer: 42" }));
        },
      },
      {
        model: "test/base",
        lane: LANE,
        instructions: "Research it.",
        reasoningEffort: "high",
        retry: { maxRetries: 1, baseDelayMs: 0 },
        routing: {
          candidates: ["test/base", "test/other"],
          policy: {
            id: "search",
            route({ messages, toolNames }) {
              expect(messages).toEqual([
                { role: "system", content: "Research it." },
                { role: "user", content: "Who?" },
              ]);
              expect(toolNames).toContain("openrouter:web_search");
              return { model: "test/other" };
            },
          },
          onReceipt: (receipt) => receipts.push(receipt),
        },
      }
    );
    await runSolver(
      solver(
        initialTaskState({
          id: "one",
          input: "Who?",
          target: { text: "secret" },
        })
      )
    );
    expect(sent.map((body) => body.model)).toEqual([
      "test/other",
      "test/other",
    ]);
    expect(sent[0]?.tools?.[0]?.type).toBe("openrouter:web_search");
    expect(receipts).toMatchObject([
      {
        selectedModel: "test/other",
        httpStatus: 200,
        responseCacheHit: false,
        failed: false,
      },
    ]);
    expect(receipts).toHaveLength(1);
  });

  it("ignores headers from a timed-out attempt that arrive during its retry", async () => {
    const stream = await readFile(
      new URL(
        "../../../../test/fixtures/advisor-responses-stream.sse",
        import.meta.url
      ),
      "utf8"
    );
    const respond = (body: BodyInit, cacheStatus: string) =>
      new Response(body, {
        headers: {
          "content-type": "text/event-stream",
          "x-openrouter-cache-status": cacheStatus,
        },
      });
    const firstStarted = Promise.withResolvers<undefined>();
    const firstResponse = Promise.withResolvers<Response>();
    const receipts: BenchmarkRoutingReceipt[] = [];
    let attempts = 0;
    globalThis.fetch = fetchStub(async () => {
      attempts += 1;
      if (attempts === 1) {
        firstStarted.resolve(undefined);
        return firstResponse.promise;
      }
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          firstResponse.resolve(respond(stream, "HIT"));
          await setImmediate();
          controller.enqueue(new TextEncoder().encode(stream));
          controller.close();
        },
      });
      return respond(body, "MISS");
    });
    await runPromise(
      gen(function* () {
        const solver = searchSolver(yield* Responses, {
          model: "test/base",
          lane: LANE,
          instructions: "Research it.",
          reasoningEffort: "high",
          timeoutMs: 60_000,
          retry: { maxRetries: 1, baseDelayMs: 0 },
          routing: {
            candidates: ["test/base"],
            policy: { id: "late", route: () => ({ model: "test/base" }) },
            onReceipt: (receipt) => receipts.push(receipt),
          },
        });
        const fiber = yield* forkChild(
          solver(
            initialTaskState({ id: "one", input: "Who?", target: { text: "" } })
          )
        );
        yield* promise(() => firstStarted.promise);
        yield* TestClock.adjust("60 seconds");
        return yield* join(fiber);
      }).pipe(
        provide(
          mergeAll(
            noopLayers,
            makeResponsesLayer({
              apiKey: "sk-test",
              baseUrl: "https://example.test",
            }),
            TestClock.layer()
          )
        )
      )
    );
    expect(attempts).toBe(2);
    expect(receipts).toMatchObject([
      { failed: false, httpStatus: 200, responseCacheHit: false },
    ]);
  });

  it("completes the task with the cleaned answer and captured usage", async () => {
    const result = fixtureResult({
      text: "Exact Answer: 42",
      usage: {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 120,
        cost: 0.003,
        outputTokensDetails: { reasoningTokens: 5 },
      },
      output: [
        {
          type: "message",
          content: [
            {
              type: "output_text",
              text: "Exact Answer: 42",
              annotations: [
                {
                  type: "url_citation",
                  url: "https://a.com",
                  title: "A",
                  start_index: 0,
                  end_index: 4,
                },
              ],
            },
          ],
        },
      ],
    });
    const solver = searchSolver(fixtureService(result), {
      model: "openai/gpt-5.4-nano",
      instructions: "Research it.",
      lane: LANE,
      reasoningEffort: "high",
    });
    const state = await runSolver(
      solver(
        initialTaskState({
          id: "browsecomp-0",
          input: "Who?",
          target: { text: "42" },
        })
      )
    );
    expect(state.completed).toBe(true);
    expect(state.output?.completion).toBe("Exact Answer: 42");
    expect(state.output?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120,
      reasoningTokens: 5,
      totalCost: 0.003,
    });
    const meta = readMetadata(
      state.sample.metadata?.[SEARCH_SOLVER_METADATA_KEY]
    );
    expect(meta.citations).toEqual([{ url: "https://a.com", title: "A" }]);
    expect(meta.provider).toBe("OpenAI");
  });
  it("uses one call when deep research already contains an Exact Answer", async () => {
    let calls = 0;
    const service: ResponsesService = {
      send: () => {
        calls += 1;
        return effectSucceed(
          fixtureResult({ text: "Explanation: solved.\nExact Answer: 42" })
        );
      },
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: DEEP_RESEARCH_INSTRUCTIONS,
      lane: LANE,
      reasoningEffort: "high",
    });
    const state = await runSolver(
      solver(
        initialTaskState({ id: "s", input: "Who?", target: { text: "42" } })
      )
    );
    expect(calls).toBe(1);
    expect(state.output?.completion).toContain("Exact Answer: 42");
  });
  it("records the one-call request input and raw output items in order", async () => {
    const output = [
      {
        type: "web_search_call",
        id: "search-1",
        status: "completed",
        action: { type: "search", query: "Who?" },
      },
      {
        type: "message",
        id: "message-1",
        content: [
          { type: "output_text", text: "Exact Answer: 42", annotations: [] },
        ],
      },
    ];
    const solver = searchSolver(
      fixtureService(fixtureResult({ text: "Exact Answer: 42", output })),
      {
        model: "m",
        instructions: DEEP_RESEARCH_INSTRUCTIONS,
        lane: LANE,
        reasoningEffort: "high",
      }
    );
    const state = await runSolver(
      solver(
        initialTaskState({ id: "s", input: "Who?", target: { text: "42" } })
      )
    );
    expect(state.responseItems).toEqual([
      { type: "message", role: "user", content: "Who?" },
      ...output,
    ]);
  });
  it("sends the lane surface on the request body", async () => {
    let sent: ResponsesRequest | undefined;
    const solver = searchSolver(
      fixtureService(fixtureResult({ text: "x" }), (body) => {
        sent = body;
      }),
      { model: "m", instructions: "i", lane: LANE, reasoningEffort: "high" }
    );
    const state = await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sent?.maxToolCalls).toBe(3);
    expect(sent?.tools).toEqual([
      {
        type: "openrouter:web_search",
        parameters: {
          engine: "exa",
          excludedDomains: [...BENCHMARK_LEAK_EXCLUDED_DOMAINS],
        },
      },
    ]);
    expect(state.requestBody).toEqual(sent);
  });
  it("forwards provider flags as a joined header", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    const solver = searchSolver(
      {
        send: (_body, options) => {
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "m",
        instructions: "i",
        lane: makeLane({ providerFlags: ["alpha", "beta:value"] }),
        endpointId: "endpoint",
        reasoningEffort: "high",
      }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraHeaders).toEqual({
      "X-OR-Endpoint-Id": "endpoint",
      "X-Provider-Flags": "alpha,beta:value",
    });
  });
  it("omits the provider flags header when flags are unset", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    const solver = searchSolver(
      {
        send: (_body, options) => {
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      { model: "m", instructions: "i", lane: LANE, reasoningEffort: "high" }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraHeaders).toBeUndefined();
  });
  it("forwards provider flags without an endpoint id", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    const solver = searchSolver(
      {
        send: (_body, options) => {
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "m",
        instructions: "i",
        lane: makeLane({ providerFlags: ["alpha"] }),
        reasoningEffort: "high",
      }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraHeaders).toEqual({
      "X-Provider-Flags": "alpha",
    });
  });
  it("forwards experiment ids as a joined header", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    const solver = searchSolver(
      {
        send: (_body, options) => {
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "m",
        instructions: "i",
        lane: LANE,
        experimentIds: ["jev-finish-deesc", "control"],
        reasoningEffort: "high",
      }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraHeaders).toEqual({
      "X-OpenRouter-Experiment-Ids": "jev-finish-deesc,control",
    });
  });
  describe.each([
    ["openrouter/auto", "auto-router"],
    ["openrouter/auto-beta", "auto-beta-router"],
    ["typesafe/jev-router", "jev-router"],
  ] as const)("%s routing", (model: string, pluginId: string) => {
    it.each(["plugin", "server-tool"] as const)(
      "forwards high alongside search %s requests",
      async (webSearch) => {
        let sentOptions: ResponsesSendOptions | undefined;
        let sent: ResponsesRequest | undefined;
        const solver = searchSolver(
          {
            send: (body, options) => {
              sent = body;
              sentOptions = options;
              return effectSucceed(fixtureResult({ text: "x" }));
            },
          },
          {
            model: `${model}:nitro`,
            instructions: "i",
            lane: makeLane({ webSearch, maxResults: 4 }),
            costTier: "high",
            costQualityTradeoff: 8,
            reasoningEffort: "high",
          }
        );
        const state = await runSolver(
          solver(
            initialTaskState({ id: "s", input: "q", target: { text: "t" } })
          )
        );
        const routerPlugin =
          pluginId === "jev-router"
            ? { id: pluginId, cost_tier: "high" }
            : { id: pluginId, cost_tier: "high", cost_quality_tradeoff: 8 };
        expect(sentOptions?.extraBody?.["plugins"]).toEqual([
          ...(webSearch === "plugin"
            ? [expect.objectContaining({ id: "web", max_results: 4 })]
            : []),
          routerPlugin,
        ]);
        expect(state.requestBody).toEqual({
          ...sent,
          ...sentOptions?.extraBody,
        });
        expect(sentOptions?.extraHeaders).toBeUndefined();
      }
    );
  });

  it("keeps the lane's web plugin next to configured extraBody plugins on a plain model", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    const solver = searchSolver(
      {
        send: (_body, options) => {
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "openai/gpt-4.1",
        instructions: "i",
        lane: makeLane({ webSearch: "plugin", maxResults: 4 }),
        extraBody: { plugins: [{ id: "file-parser" }] },
        reasoningEffort: "high",
      }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraBody).toEqual({
      plugins: [
        expect.objectContaining({ id: "web", max_results: 4 }),
        { id: "file-parser" },
      ],
    });
  });

  it("appends the switchyard-router plugin after the serialized web plugin", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    let sent: ResponsesRequest | undefined;
    const solver = searchSolver(
      {
        send: (body, options) => {
          sent = body;
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "nvidia/switchyard",
        instructions: "i",
        lane: makeLane({ webSearch: "plugin", maxResults: 4 }),
        switchyardAlgorithm: "stage",
        reasoningEffort: "high",
      }
    );
    const state = await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraBody).toEqual({
      plugins: [
        expect.objectContaining({ id: "web", max_results: 4 }),
        { id: "switchyard-router", algorithm: "stage" },
      ],
    });
    expect(state.requestBody).toEqual({ ...sent, ...sentOptions?.extraBody });
  });
  it("sends only the switchyard-router plugin with server tools, ignoring the variant suffix", async () => {
    let sentOptions: ResponsesSendOptions | undefined;
    const solver = searchSolver(
      {
        send: (_body, options) => {
          sentOptions = options;
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "nvidia/switchyard:online",
        instructions: "i",
        lane: LANE,
        switchyardAlgorithm: "stage",
        reasoningEffort: "high",
      }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(sentOptions?.extraBody).toEqual({
      plugins: [{ id: "switchyard-router", algorithm: "stage" }],
    });
  });
  it("sends no extra body when the model is not switchyard", async () => {
    const requests: ResponsesSendOptions[] = [];
    const solver = searchSolver(
      {
        send: (_body, options) => {
          requests.push(options);
          return effectSucceed(fixtureResult({ text: "x" }));
        },
      },
      {
        model: "m",
        instructions: "i",
        lane: LANE,
        switchyardAlgorithm: "stage",
        reasoningEffort: "high",
      }
    );
    await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.extraBody).toBeUndefined();
  });
  it("trims whitespace from the answer", async () => {
    const solver = searchSolver(
      fixtureService(fixtureResult({ text: "  Exact Answer: 7\n" })),
      {
        model: "m",
        instructions: "i",
        lane: LANE,
        reasoningEffort: "high",
      }
    );
    const state = await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(state.output?.completion).toBe("Exact Answer: 7");
  });
  it("reports stream progress events through ProgressReporter.onAgentStep", async () => {
    const streamEvents: StreamEvents[] = [
      {
        type: "response.output_item.added",
        outputIndex: 0,
        sequenceNumber: 1,
        item: { type: "web_search_call", id: "ws-1", status: "in_progress" },
      },
      {
        type: "response.output_item.done",
        outputIndex: 0,
        sequenceNumber: 2,
        item: {
          type: "web_search_call",
          id: "ws-1",
          status: "completed",
          action: { type: "search", query: "who?" },
        },
      },
    ];
    const service: ResponsesService = {
      send: (_body, options) => {
        for (const event of streamEvents) {
          options.onStreamEvent?.(event);
        }
        return effectSucceed(fixtureResult({ text: "Exact Answer: 42" }));
      },
    };
    const reported: {
      event: AgentStepEvent;
      sampleId: string;
      epoch: number;
    }[] = [];
    const recordingLayer = layerSucceed(
      ProgressReporterTag,
      makeProgressReporter({
        onAgentStep: (event, sampleId, epoch) => {
          reported.push({ event, sampleId, epoch });
        },
      })
    );
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      reasoningEffort: "high",
    });
    await runPromise(
      solver({
        ...initialTaskState({ id: "s", input: "q", target: { text: "t" } }),
        epoch: 2,
      }).pipe(provide(mergeAll(recordingLayer, noopCheckpointLayer)))
    );
    expect(reported).toEqual([
      {
        event: { type: "turn", step: 0, toolCallIndex: 0 },
        sampleId: "s",
        epoch: 2,
      },
      {
        event: {
          type: "tool-call",
          step: 0,
          toolCallIndex: 1,
          command: "who?",
        },
        sampleId: "s",
        epoch: 2,
      },
    ]);
  });
  it("maps ResponsesError to a retryable ModelError", async () => {
    const service: ResponsesService = {
      send: () =>
        effectFail(new ResponsesError({ message: "boom", retryable: true })),
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 0 },
      reasoningEffort: "high",
    });
    const exit = await runSolverExit(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(isFailure(exit)).toBe(true);
  });
  it("retries transient generation errors up to the configured maxRetries", async () => {
    let attempts = 0;
    const service: ResponsesService = {
      send: () =>
        suspend(() => {
          attempts += 1;
          return attempts < 3
            ? effectFail(
                new ResponsesError({ message: "boom", retryable: true })
              )
            : effectSucceed(fixtureResult({ text: "Exact Answer: 42" }));
        }),
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 3, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const state = await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(attempts).toBe(3);
    expect(state.output?.completion).toBe("Exact Answer: 42");
  });
  it("retries non-completed and empty terminal responses", async () => {
    let attempts = 0;
    const service: ResponsesService = {
      send: () =>
        suspend(() => {
          attempts += 1;
          if (attempts === 1) {
            return effectSucceed(
              fixtureResult({ status: "incomplete", text: "partial" })
            );
          }
          if (attempts === 2) {
            return effectSucceed(fixtureResult({ text: "   " }));
          }
          return effectSucceed(fixtureResult({ text: "Exact Answer: 42" }));
        }),
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 3, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const state = await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(attempts).toBe(3);
    expect(state.output?.completion).toBe("Exact Answer: 42");
  });
  it("returns the last completed blank response after retries are exhausted", async () => {
    let attempts = 0;
    const service: ResponsesService = {
      send: () => {
        attempts += 1;
        return effectSucceed(
          fixtureResult({
            text: "   ",
            generationTimeMs: 5,
            usage: {
              inputTokens: 10,
              outputTokens: 0,
              totalTokens: 10,
              cost: 0.01,
            },
          })
        );
      },
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 2, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const state = await runSolver(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(attempts).toBe(3);
    expect(state.output?.completion).toBe("");
    expect(state.output?.usage?.totalCost).toBe(0.03);
    expect(state.output?.generationTimeMs).toBe(15);
  });
  it("keeps exhausted incomplete responses on the failure path", async () => {
    let attempts = 0;
    const service: ResponsesService = {
      send: () => {
        attempts += 1;
        return effectSucceed(
          fixtureResult({ status: "incomplete", text: "partial" })
        );
      },
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 2, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const exit = await runSolverExit(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(attempts).toBe(3);
    expect(isFailure(exit)).toBe(true);
  });
  it("does not recover a later provider error that matches the blank message", async () => {
    let attempts = 0;
    const service: ResponsesService = {
      send: () =>
        suspend(() => {
          attempts += 1;
          return attempts === 1
            ? effectSucceed(fixtureResult({ text: "" }))
            : effectFail(
                new ResponsesError({
                  message: "search response had no answer text",
                  status: 503,
                  retryable: true,
                })
              );
        }),
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 2, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const exit = await runSolverExit(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(attempts).toBe(3);
    expect(isFailure(exit)).toBe(true);
  });
  it("aborts and retries an attempt that stalls mid-stream", async () => {
    let attempts = 0;
    let aborts = 0;
    const service: ResponsesService = {
      send: (_body, options) =>
        tryPromise({
          try: (signal) => {
            attempts += 1;
            if (attempts > 1) {
              return Promise.resolve(
                fixtureResult({ text: "Exact Answer: 42" })
              );
            }
            options.onStreamEvent?.({
              type: "response.output_item.added",
              outputIndex: 0,
              sequenceNumber: 1,
              item: { type: "reasoning", id: "r-1", summary: [] },
            });
            const stalled = Promise.withResolvers<ResponsesResult>();
            signal.addEventListener(
              "abort",
              () => {
                aborts += 1;
                stalled.reject(signal.reason);
              },
              { once: true }
            );
            return stalled.promise;
          },
          catch: (cause) =>
            new ResponsesError({
              message: String(cause),
              retryable: true,
            }),
        }),
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      timeoutMs: 25,
      retry: { maxRetries: 1, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const state = await runSolver(
      solver({
        ...initialTaskState({ id: "s", input: "q", target: { text: "t" } }),
        epoch: 0,
      })
    );
    expect(attempts).toBe(2);
    expect(aborts).toBe(1);
    expect(state.output?.completion).toBe("Exact Answer: 42");
  });
  it("does not retry past maxRetries", async () => {
    let attempts = 0;
    const service: ResponsesService = {
      send: () =>
        suspend(() => {
          attempts += 1;
          return effectFail(
            new ResponsesError({ message: "boom", retryable: true })
          );
        }),
    };
    const solver = searchSolver(service, {
      model: "m",
      instructions: "i",
      lane: LANE,
      retry: { maxRetries: 1, baseDelayMs: 1 },
      reasoningEffort: "high",
    });
    const exit = await runSolverExit(
      solver(initialTaskState({ id: "s", input: "q", target: { text: "t" } }))
    );
    expect(isFailure(exit)).toBe(true);
    expect(attempts).toBe(2);
  });
});

describe("routerExtraBody", () => {
  const body = { model: "openrouter/auto", input: "q" } as const;

  it("keeps configured plugins next to the router plugin", () => {
    const extra = routerExtraBody(body, {
      model: "openrouter/auto",
      costTier: "high",
      extraBody: {
        deferred_tools: { profile: "universal" },
        plugins: [{ id: "my-plugin" }],
      },
    });
    expect(extra).toEqual({
      deferred_tools: { profile: "universal" },
      plugins: [{ id: "my-plugin" }, { id: "auto-router", cost_tier: "high" }],
    });
  });

  it("lets a configured router plugin override the generated one", () => {
    const extra = routerExtraBody(body, {
      model: "openrouter/auto",
      costTier: "high",
      extraBody: { plugins: [{ id: "auto-router", cost_tier: "low" }] },
    });
    expect(extra).toEqual({
      plugins: [{ id: "auto-router", cost_tier: "low" }],
    });
  });

  it("lets a configured web plugin replace the lane's web plugin", () => {
    const extra = routerExtraBody(
      {
        model: "openrouter/auto",
        input: "q",
        plugins: [{ id: "web", maxResults: 5 }],
      },
      {
        model: "openrouter/auto",
        costTier: "high",
        extraBody: { plugins: [{ id: "web", max_results: 2 }] },
      }
    );
    expect(extra).toEqual({
      plugins: [
        { id: "web", max_results: 2 },
        { id: "auto-router", cost_tier: "high" },
      ],
    });
  });

  it("returns extraBody untouched without routing options", () => {
    expect(
      routerExtraBody(body, { model: "openai/gpt-4.1", extraBody: { a: 1 } })
    ).toEqual({ a: 1 });
  });
});
