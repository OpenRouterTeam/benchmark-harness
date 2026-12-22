import { describe, expect, it } from "bun:test";

import {
  createRoutingSession,
  definePolicy,
  defineRouter,
  MAX_ROUTING_STATE_BYTES,
  routeRequest,
} from "./client-routing";
import { assertFailure } from "./internal/testing";
import { runBenchmarkById } from "./runner/run-by-id";

const candidates = ["test/base", "test/cheap"];
const input = {
  requestedModel: "test/base",
  messages: [{ role: "user", content: "question", metadata: "private" }],
  toolNames: [],
  target: "private",
};

describe("client routing", () => {
  it("detaches the allowlist and passes only solver-visible fields", async () => {
    const policy = defineRouter({
      id: "detached",
      route: (request) => {
        expect(request).toEqual({
          requestedModel: "test/base",
          messages: [{ role: "user", content: "question" }],
          toolNames: [],
          candidates,
        });
        Object.assign(request.candidates, { 0: "test/denied" });
        return { model: "test/denied" };
      },
    });
    await expect(routeRequest({ policy, candidates }, input)).rejects.toThrow(
      "outside"
    );
    expect(candidates[0]).toBe("test/base");
  });

  it("rejects extra decision fields", async () => {
    const policy = defineRouter({
      id: "bad",
      route: () => ({ model: "test/cheap", tools: [] }),
    });
    await expect(routeRequest({ policy, candidates }, input)).rejects.toThrow();
  });

  it("rejects configuration conflicts before loading a dataset", async () => {
    const policy = defineRouter({
      id: "length",
      route: () => ({ model: "test/cheap" }),
    });
    const run = {
      benchmarkId: "mmlu_pro",
      benchmarkConfig: {
        benchmarkId: "mmlu_pro",
        model: "test/base",
        reasoningEffort: "none",
      },
      apiKey: "unused",
      sessionId: "routing",
      epochs: 1,
      maxConcurrency: 1,
      routing: { policy, candidates, onReceipt: () => undefined },
    } as const;
    for (const conflict of [
      { models: candidates },
      { pinModel: true },
      { extraBody: { plugins: [] } },
      { endpointId: "pinned" },
    ]) {
      const result = await runBenchmarkById({
        ...run,
        benchmarkConfig: { ...run.benchmarkConfig, ...conflict },
      });
      assertFailure(result);
      expect(result.failure).toContain("conflicts");
    }
    const decisions = await runBenchmarkById({
      ...run,
      benchmarkId: "profbench_judge",
      benchmarkConfig: {
        ...run.benchmarkConfig,
        benchmarkId: "profbench_judge",
        solver: "decisions",
        includePrompt: false,
        graderPrompt: "verified",
      },
    });
    assertFailure(decisions);
    expect(decisions.failure).toContain("does not support");
    const unsupported = await runBenchmarkById({
      ...run,
      benchmarkId: "unsupported",
    });
    assertFailure(unsupported);
    expect(unsupported.failure).toContain("does not support");
  });

  it("supports typed definePolicy with detached state, onResponse feedback, and reset", async () => {
    const initial = {
      count: 0,
      failures: 0,
      lastServed: null as string | null,
    };
    const policy = definePolicy({
      id: "stateful-v1",
      initialState: initial,
      route: ({ state }) => {
        const selected = state.failures > 0 ? "test/base" : "test/cheap";
        state.count = 999;
        return {
          model: selected,
          state: { ...state, count: state.failures + 1 },
        };
      },
      onResponse: ({ response, state }) => ({
        count: state.count,
        failures: state.failures + (response.failed ? 1 : 0),
        lastServed: response.servedModel,
      }),
    });

    const sessionA = createRoutingSession({ policy, candidates });
    const sessionB = createRoutingSession({ policy, candidates });
    initial.count = 42;

    const first = await sessionA.route(input);
    expect(first.selectedModel).toBe("test/cheap");

    await sessionA.onResponse({
      requestedModel: "test/base",
      selectedModel: "test/cheap",
      servedModel: null,
      costUsd: null,
      httpStatus: null,
      responseCacheHit: null,
      usage: {
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        inputTokens: null,
        outputTokens: null,
        totalTokens: null,
      },
      latencyMs: 12,
      failed: true,
    });

    const second = await sessionA.route(input);
    expect(second.selectedModel).toBe("test/base");
    const otherTrial = await sessionB.route(input);
    expect(otherTrial.selectedModel).toBe("test/cheap");
    await sessionA.reset();
    const afterReset = await sessionA.route(input);
    expect(afterReset.selectedModel).toBe("test/cheap");
  });

  it("rejects malformed, nonfinite, and oversize state atomically", async () => {
    expect(() =>
      definePolicy({
        id: "nan-init",
        initialState: { n: Number.NaN },
        route: () => ({ model: "test/base" }),
      })
    ).toThrow("finite");

    expect(() =>
      definePolicy({
        id: "oversize-init",
        initialState: { pad: "a".repeat(MAX_ROUTING_STATE_BYTES) },
        route: () => ({ model: "test/base" }),
      })
    ).toThrow("65536");

    let mode: "ok" | "nan" | "oversize" | "utf8-oversize" | "circular" = "ok";
    const observedCounts: number[] = [];
    const policy = definePolicy({
      id: "atomic-v1",
      initialState: { count: 0, note: "" },
      route: ({ state }) => {
        observedCounts.push(state.count);
        if (mode === "nan") {
          return {
            model: "test/base",
            state: { count: Number.POSITIVE_INFINITY, note: "" },
          };
        }
        if (mode === "oversize") {
          return {
            model: "test/base",
            state: {
              count: state.count + 1,
              note: "x".repeat(MAX_ROUTING_STATE_BYTES),
            },
          };
        }
        if (mode === "utf8-oversize") {
          return {
            model: "test/base",
            state: { count: state.count + 1, note: "😀".repeat(17_000) },
          };
        }
        if (mode === "circular") {
          const cyclic = { count: 99, note: "" };
          Object.assign(cyclic, { self: cyclic });
          return {
            model: "test/base",
            state: cyclic,
          };
        }
        return {
          model: "test/cheap",
          state: { count: state.count + 1, note: "ok" },
        };
      },
    });

    const session = createRoutingSession({ policy, candidates });
    await session.route(input);
    expect(observedCounts).toEqual([0]);

    for (const badMode of [
      "nan",
      "oversize",
      "utf8-oversize",
      "circular",
    ] as const) {
      mode = badMode;
      await expect(session.route(input)).rejects.toThrow();
    }

    mode = "ok";
    await session.route(input);
    expect(observedCounts).toEqual([0, 1, 1, 1, 1, 1]);
  });

  it("serializes concurrent route and onResponse transitions without lost updates", async () => {
    let activeTransitions = 0;
    let maxActiveTransitions = 0;
    const snapshots: { routed: number; responses: number }[] = [];

    const policy = definePolicy({
      id: "concurrent-v1",
      initialState: { routed: 0, responses: 0 },
      route: async ({ state }) => {
        snapshots.push(state);
        activeTransitions += 1;
        maxActiveTransitions = Math.max(
          maxActiveTransitions,
          activeTransitions
        );
        await Promise.resolve();
        activeTransitions -= 1;
        return {
          model: "test/cheap",
          state: { ...state, routed: state.routed + 1 },
        };
      },
      onResponse: async ({ state }) => {
        snapshots.push(state);
        activeTransitions += 1;
        maxActiveTransitions = Math.max(
          maxActiveTransitions,
          activeTransitions
        );
        await Promise.resolve();
        activeTransitions -= 1;
        return { ...state, responses: state.responses + 1 };
      },
    });

    const session = createRoutingSession({ policy, candidates });
    const responsePayload = {
      requestedModel: "test/base",
      selectedModel: "test/cheap",
      servedModel: "test/cheap",
      costUsd: 0.001,
      httpStatus: null,
      responseCacheHit: null,
      usage: {
        cachedTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 15,
      },
      latencyMs: 25,
      failed: false,
    };

    await Promise.all([
      session.route(input),
      session.onResponse(responsePayload),
      session.route(input),
      session.onResponse(responsePayload),
      session.route(input),
    ]);

    expect(maxActiveTransitions).toBe(1);

    expect(snapshots).toEqual([
      { routed: 0, responses: 0 },
      { routed: 1, responses: 0 },
      { routed: 1, responses: 1 },
      { routed: 2, responses: 1 },
      { routed: 2, responses: 2 },
    ]);
  });
});
