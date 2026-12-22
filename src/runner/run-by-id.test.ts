import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { fail, promise, succeed } from "effect/Effect";
import {
  mergeAll as layerMergeAll,
  succeed as layerSucceed,
} from "effect/Layer";
import { fromEffect, fromIterable } from "effect/Stream";

import type { InjectedBenchmarkRunConfig } from "../benchmarks/benchmark-config";
import { defineSingleTurnBenchmark } from "../benchmarks/define-single-turn-benchmark";
import { gpqaScorer, gpqaSolver } from "../benchmarks/gpqa";
import type { Benchmark } from "../benchmarks/types";
import { makeGcsCacheStore } from "../datasets/cache-store";
import { MessageRole, ModelError, ScoreValue } from "../harness/core";
import { Dataset } from "../harness/dataset";
import { Scorer } from "../harness/scorer";
import type { ScorerService } from "../harness/scorer";
import { Solver } from "../harness/solver";
import type { SolverService } from "../harness/solver";
import { layerFail } from "../internal/layer";
import { assertFailure, assertSuccess } from "../internal/testing";
import { asyncBufferFromBytes, readResultRows } from "../results/parquet";
import { makeLocalResultStore } from "../results/result-store";
import {
  datasetSizeById,
  runBenchmarkById,
  warmDatasetById,
} from "./run-by-id";

const INJECTED_BENCHMARK: Benchmark<InjectedBenchmarkRunConfig> = {
  id: "injected_benchmark",
  makeDatasetLayer: () =>
    layerSucceed(Dataset, {
      stream: () => fromIterable([]),
      size: succeed(7),
    }),
  makeLayer: () => layerFail(new Error("injected benchmark used")),
  temperature: 0,
  defaultEpochs: 1,
};

const INJECTED_CONFIG = {
  benchmarkId: "injected_benchmark",
  model: "injected/model",
  reasoningEffort: "high",
  options: { subset: "all" },
} as const;

function answer(completion: string): SolverService {
  return (state) => {
    const message = {
      role: MessageRole.Assistant,
      content: completion,
    } as const;
    return succeed({
      ...state,
      messages: [...state.messages, message],
      output: { completion, message },
      completed: true,
    });
  };
}

describe("solver selection", () => {
  const benchmark = defineSingleTurnBenchmark({
    id: INJECTED_CONFIG.benchmarkId,
    temperature: 0,
    defaultEpochs: 1,
    isConfig: (config): config is InjectedBenchmarkRunConfig =>
      config.benchmarkId === INJECTED_CONFIG.benchmarkId,
    makeDatasetLayer: () =>
      layerSucceed(Dataset, {
        stream: () =>
          fromIterable([
            { id: "one", input: "Question", target: { text: "A" } },
          ]),
        size: succeed(1),
      }),
    scorer: gpqaScorer,
    makeSolver: () => answer("Answer: B"),
  });
  const input = {
    benchmarkId: benchmark.id,
    injectedBenchmark: benchmark,
    benchmarkConfig: INJECTED_CONFIG,
    apiKey: "unused",
    epochs: 1,
    maxConcurrency: 1,
    sessionId: "fixture",
  };
  const solverOverride = { id: "agent-01", solve: answer("Answer: A") };

  it("changes only the solver and identifies the variant in persisted results", async () => {
    const dir = mkdtempSync(join(tmpdir(), "solver-"));
    try {
      const resultStore = makeLocalResultStore({ dir });
      const baseline = await runBenchmarkById({ ...input, resultStore });
      const variant = await runBenchmarkById({
        ...input,
        solverOverride,
        resultStore,
      });
      assertSuccess(baseline);
      assertSuccess(variant);
      expect(baseline.success.result.metrics.accuracy).toBe(0);
      expect(baseline.success.solverId).toBeUndefined();
      expect(variant.success.result.metrics.accuracy).toBe(1);
      expect(variant.success.solverId).toBe(solverOverride.id);
      expect(variant.success.resultsPath).not.toBe(
        baseline.success.resultsPath
      );
      const rows = await readResultRows(
        asyncBufferFromBytes(readFileSync(variant.success.resultsPath!))
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.sample_id).toBe("one");
      expect(JSON.parse(rows[0]!.benchmark_config!)).toEqual({
        ...INJECTED_CONFIG,
        solverId: solverOverride.id,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces the solver of a benchmark not built from a single-turn definition", async () => {
    const custom: Benchmark<InjectedBenchmarkRunConfig> = {
      ...benchmark,
      makeLayer: (runInput) =>
        layerMergeAll(
          benchmark.makeDatasetLayer(runInput.datasetRetry),
          layerSucceed(Solver, answer("Answer: B")),
          layerSucceed(Scorer, Scorer.of(gpqaScorer))
        ),
    };
    const result = await runBenchmarkById({
      ...input,
      injectedBenchmark: custom,
      solverOverride,
    });
    assertSuccess(result);
    expect(result.success.result.metrics.accuracy).toBe(1);
  });

  it("counts scorer usage and scores a scorer model error as incorrect", async () => {
    const judged = (
      score: ScorerService
    ): Benchmark<InjectedBenchmarkRunConfig> => ({
      ...benchmark,
      makeLayer: (runInput) =>
        layerMergeAll(
          benchmark.makeDatasetLayer(runInput.datasetRetry),
          layerSucceed(Solver, answer("Answer: A")),
          layerSucceed(Scorer, score)
        ),
    });
    const counted = await runBenchmarkById({
      ...input,
      injectedBenchmark: judged(() =>
        succeed({
          value: ScoreValue.Correct,
          answer: "A",
          explanation: "",
          usage: { totalCost: 0.5 },
          metadata: { verdict: "yes" },
        })
      ),
    });
    assertSuccess(counted);
    expect(counted.success.result.usage.totalCost).toBe(0);
    expect(counted.success.result.scorerUsage?.totalCost).toBe(0.5);
    expect(counted.success.result.sampleScores[0]?.metadata).toMatchObject({
      verdict: "yes",
    });
    const failed = await runBenchmarkById({
      ...input,
      injectedBenchmark: judged(() =>
        fail(new ModelError({ message: "judge rejected", status: 400 }))
      ),
    });
    assertSuccess(failed);
    expect(failed.success.result.metrics.accuracy).toBe(0);
    expect(failed.success.result.sampleScores[0]?.score.explanation).toContain(
      "judge rejected"
    );
  });

  it("rejects a malformed override before loading the built-in dataset", async () => {
    const result = await runBenchmarkById({
      benchmarkId: "mmlu_pro",
      benchmarkConfig: {
        benchmarkId: "mmlu_pro",
        model: "test/lead",
        reasoningEffort: "medium",
      },
      apiKey: "unused",
      epochs: 1,
      maxConcurrency: 1,
      sessionId: "invalid-override",
      solverOverride: { ...solverOverride, id: "../invalid" },
    });
    assertFailure(result);
    expect(result.failure).toContain("solver function");
  });

  it("requires a stable, filename-safe solver identity", async () => {
    for (const id of ["", "  ", "../agent"]) {
      const result = await runBenchmarkById({
        ...input,
        solverOverride: { ...solverOverride, id },
      });
      assertFailure(result);
      expect(result.failure).toContain("stable solver id");
    }
  });
});

describe("benchmark runner by id", () => {
  it("runs an injected benchmark instead of the Kepler registry", async () => {
    const result = await runBenchmarkById({
      benchmarkId: INJECTED_BENCHMARK.id,
      injectedBenchmark: INJECTED_BENCHMARK,
      apiKey: "unused",
      benchmarkConfig: INJECTED_CONFIG,
      epochs: 1,
      maxConcurrency: 1,
      sessionId: "test",
    });

    assertFailure(result);
    expect(result.failure).toContain("injected benchmark used");
  });

  it("rejects an injected-id config without an injected benchmark", async () => {
    const result = await runBenchmarkById({
      benchmarkId: INJECTED_BENCHMARK.id,
      apiKey: "unused",
      benchmarkConfig: INJECTED_CONFIG,
      epochs: 1,
      maxConcurrency: 1,
      sessionId: "test",
    });

    assertFailure(result);
    expect(result.failure).toContain("injected benchmark is required");
  });

  it("rejects an injected benchmark for a Kepler config", async () => {
    const result = await runBenchmarkById({
      benchmarkId: "search_hle",
      injectedBenchmark: INJECTED_BENCHMARK,
      apiKey: "unused",
      benchmarkConfig: {
        benchmarkId: "search_hle",
        model: "injected/model",
        reasoningEffort: "high",
        lane: { webSearch: "server-tool", engine: "auto" },
      },
      epochs: 1,
      maxConcurrency: 1,
      sessionId: "test",
    });

    assertFailure(result);
    expect(result.failure).toContain("cannot be supplied for Kepler benchmark");
  });

  it("resolves dataset size from an injected benchmark", async () => {
    const result = await datasetSizeById({
      benchmarkId: INJECTED_BENCHMARK.id,
      injectedBenchmark: INJECTED_BENCHMARK,
    });

    assertSuccess(result);
    expect(result.success).toBe(7);
  });

  it("warms an injected benchmark dataset range", async () => {
    const streamOptions: { start?: number; end?: number }[] = [];
    const samples = Array.from({ length: 4 }, (_, index) => ({
      id: `sample-${index}`,
      input: "unused",
      target: { text: "unused" },
    }));
    const benchmark: Benchmark<InjectedBenchmarkRunConfig> = {
      ...INJECTED_BENCHMARK,
      makeDatasetLayer: () =>
        layerSucceed(Dataset, {
          stream: (opts) => {
            streamOptions.push(opts ?? {});
            return fromIterable(samples);
          },
          size: succeed(samples.length),
        }),
    };

    const result = await warmDatasetById({
      benchmarkId: benchmark.id,
      benchmarkConfig: INJECTED_CONFIG,
      range: { start: 15, end: 19 },
      injectedBenchmark: benchmark,
    });

    assertSuccess(result);
    expect(result.success).toBe(4);
    expect(streamOptions).toEqual([{ start: 15, end: 19 }]);
  });

  it("fails when warming cannot write the dataset cache", async () => {
    const sample = {
      id: "sample-0",
      input: "unused",
      target: { text: "unused" },
    };
    const failingStore = makeGcsCacheStore({
      bucket: "b",
      client: {
        async downloadObject() {
          return undefined;
        },
        async uploadObject() {
          throw new Error("upload failed");
        },
        async openObjectReadStream() {
          return undefined;
        },
        openObjectWriteStream() {
          return new PassThrough();
        },
        async objectUpdatedMs() {
          return undefined;
        },
      },
    });
    const benchmark: Benchmark<InjectedBenchmarkRunConfig> = {
      ...INJECTED_BENCHMARK,
      makeDatasetLayer: () =>
        layerSucceed(Dataset, {
          stream: () =>
            fromEffect(
              promise(() =>
                failingStore
                  .writeJson("failed.json", { ok: false })
                  .then(() => sample)
              )
            ),
          size: succeed(1),
        }),
    };

    const result = await warmDatasetById({
      benchmarkId: benchmark.id,
      benchmarkConfig: INJECTED_CONFIG,
      range: { start: 0, end: 1 },
      injectedBenchmark: benchmark,
    });

    assertFailure(result);
    expect(result.failure).toContain("cache write");
  });

  it("warms the config-selected dataset layer", async () => {
    const selectedConfigs: InjectedBenchmarkRunConfig[] = [];
    const samples = Array.from({ length: 2 }, (_, index) => ({
      id: `sample-${index}`,
      input: "unused",
      target: { text: "unused" },
    }));
    const benchmark = defineSingleTurnBenchmark({
      id: "warmable_injected_benchmark",
      temperature: 0,
      defaultEpochs: 1,
      isConfig: (config): config is InjectedBenchmarkRunConfig =>
        config.benchmarkId === "warmable_injected_benchmark",
      makeDatasetLayer: () =>
        layerSucceed(Dataset, {
          stream: () => fromIterable([]),
          size: succeed(0),
        }),
      makeDatasetLayerForConfig: (config) => {
        selectedConfigs.push(config);
        return layerSucceed(Dataset, {
          stream: () => fromIterable(samples),
          size: succeed(samples.length),
        });
      },
      scorer: gpqaScorer,
      makeSolver: (model) =>
        gpqaSolver(model, { inference: { reasoningEffort: "medium" } }),
    });
    const benchmarkConfig = {
      ...INJECTED_CONFIG,
      benchmarkId: benchmark.id,
    };

    const result = await warmDatasetById({
      benchmarkId: benchmark.id,
      benchmarkConfig,
      range: { start: 3, end: 5 },
      injectedBenchmark: benchmark,
    });

    assertSuccess(result);
    expect(result.success).toBe(2);
    expect(selectedConfigs).toEqual([benchmarkConfig]);
  });

  it("rejects a mismatched config in the config-selected dataset layer", async () => {
    const benchmark = defineSingleTurnBenchmark({
      id: "warmable_injected_benchmark",
      temperature: 0,
      defaultEpochs: 1,
      isConfig: (config): config is InjectedBenchmarkRunConfig =>
        config.benchmarkId === "warmable_injected_benchmark",
      makeDatasetLayer: () =>
        layerSucceed(Dataset, {
          stream: () => fromIterable([]),
          size: succeed(0),
        }),
      scorer: gpqaScorer,
      makeSolver: (model) =>
        gpqaSolver(model, { inference: { reasoningEffort: "medium" } }),
    });

    const result = await warmDatasetById({
      benchmarkId: benchmark.id,
      benchmarkConfig: INJECTED_CONFIG,
      range: { start: 0, end: 1 },
      injectedBenchmark: benchmark,
    });

    assertFailure(result);
    expect(result.failure).toContain("received mismatched benchmarkConfig");
  });

  it("rejects an injected benchmark whose id does not match", async () => {
    const mismatched = {
      ...INJECTED_BENCHMARK,
      id: "other_injected_benchmark",
    };

    const runResult = await runBenchmarkById({
      benchmarkId: INJECTED_BENCHMARK.id,
      injectedBenchmark: mismatched,
      apiKey: "unused",
      benchmarkConfig: INJECTED_CONFIG,
      epochs: 1,
      maxConcurrency: 1,
      sessionId: "test",
    });
    const sizeResult = await datasetSizeById({
      benchmarkId: INJECTED_BENCHMARK.id,
      injectedBenchmark: mismatched,
    });

    assertFailure(runResult);
    assertFailure(sizeResult);
    expect(runResult.failure).toContain("Benchmark id mismatch");
    expect(sizeResult.failure).toBe(runResult.failure);
  });

  it("resolves dataset size from the benchmark config", async () => {
    const benchmark: Benchmark<InjectedBenchmarkRunConfig> = {
      ...INJECTED_BENCHMARK,
      makeDatasetLayer: () =>
        layerSucceed(Dataset, {
          stream: () => fromIterable([]),
          size: succeed(100),
        }),
      makeDatasetLayerForConfig: () =>
        layerSucceed(Dataset, {
          stream: () => fromIterable([]),
          size: succeed(80),
        }),
    };

    const configured = await datasetSizeById({
      benchmarkId: benchmark.id,
      benchmarkConfig: INJECTED_CONFIG,
      injectedBenchmark: benchmark,
    });
    const defaulted = await datasetSizeById({
      benchmarkId: benchmark.id,
      injectedBenchmark: benchmark,
    });

    assertSuccess(configured);
    assertSuccess(defaulted);
    expect(configured.success).toBe(80);
    expect(defaulted.success).toBe(100);
  });
});
