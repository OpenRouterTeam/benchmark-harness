import { describe, expect, it } from "bun:test";

import { defineRouter, routeRequest } from "./client-routing";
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
    const unsupported = await runBenchmarkById({
      ...run,
      benchmarkId: "unsupported",
    });
    assertFailure(unsupported);
    expect(unsupported.failure).toContain("does not support");
  });
});
