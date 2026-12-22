import { describe, expect, it } from "bun:test";

import {
  createRoutingSession,
  definePolicy,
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
  it("passes only solver-visible fields and rejects invalid decisions", async () => {
    for (const { decision, error } of [
      { decision: { model: "test/denied" }, error: "outside" },
      {
        decision: { model: "test/cheap", tools: [] },
        error: "Unrecognized key",
      },
    ]) {
      const policy = definePolicy({
        id: "invalid-decision",
        route: (request) => {
          expect(request).toEqual({
            requestedModel: "test/base",
            messages: [{ role: "user", content: "question" }],
            toolNames: [],
            candidates: ["test/base", "test/cheap"],
          });
          Object.assign(request.candidates, { 0: "test/denied" });
          return decision;
        },
      });
      await expect(routeRequest({ policy, candidates }, input)).rejects.toThrow(
        error
      );
      expect(candidates[0]).toBe("test/base");
    }
  });

  it("rejects configuration conflicts before loading a dataset", async () => {
    const policy = definePolicy({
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

  it("isolates state and applies feedback only to the current session", async () => {
    const initial = { failures: 0 };
    const policy = definePolicy({
      id: "stateful-v1",
      initialState: initial,
      route: ({ state }) => {
        const selected = state.failures > 0 ? "test/base" : "test/cheap";
        state.failures = 999;
        return { model: selected };
      },
      onResponse: ({ response, state }) => ({
        failures: state.failures + (response.failed ? 1 : 0),
      }),
    });

    const session = createRoutingSession({ policy, candidates });
    initial.failures = 42;

    const first = await session.route(input);
    expect(first.selectedModel).toBe("test/cheap");
    const second = await session.route(input);
    expect(second.selectedModel).toBe("test/cheap");

    await session.onResponse({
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

    const afterFeedback = await session.route(input);
    expect(afterFeedback.selectedModel).toBe("test/base");

    initial.failures = 0;
    const fresh = createRoutingSession({ policy, candidates });
    const otherTrial = await fresh.route(input);
    expect(otherTrial.selectedModel).toBe("test/cheap");
  });

  it("rejects malformed, nonfinite, and oversize state atomically", async () => {
    expect(() =>
      definePolicy({
        id: "nan-init",
        initialState: { n: Number.NaN },
        route: () => ({ model: "test/base" }),
      })
    ).toThrow("finite");

    const initialState = { count: 0, note: "" };
    let nextState: typeof initialState | undefined;
    const observedCounts: number[] = [];
    const policy = definePolicy({
      id: "atomic-v1",
      initialState,
      route: ({ state }) => {
        observedCounts.push(state.count);
        return {
          model: "test/cheap",
          state: nextState ?? { ...state, count: state.count + 1 },
        };
      },
    });

    const session = createRoutingSession({ policy, candidates });
    await session.route(input);
    const cyclic = { count: 99, note: "" };
    Object.assign(cyclic, { self: cyclic });
    for (const { state, error } of [
      { state: { count: Number.POSITIVE_INFINITY, note: "" }, error: "finite" },
      {
        state: { count: 99, note: "😀".repeat(16_384) },
        error: "65536 UTF-8 bytes",
      },
      { state: cyclic, error: "circular" },
    ]) {
      nextState = state;
      await expect(session.route(input)).rejects.toThrow(error);
    }

    nextState = undefined;
    await session.route(input);
    expect(observedCounts).toEqual([0, 1, 1, 1, 1]);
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
