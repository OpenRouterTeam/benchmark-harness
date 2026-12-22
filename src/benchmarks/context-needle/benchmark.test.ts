import { describe, expect, it } from "bun:test";

import { gen, provide, runPromise } from "effect/Effect";
import { runCollect } from "effect/Stream";

import { Dataset } from "../../harness/dataset";
import { BenchmarkRunConfigSchema } from "../benchmark-config";
import { CONTEXT_NEEDLE_META, getBenchmarkMeta } from "../benchmark-meta";
import { getBenchmark } from "../registry";
import { makeContextNeedleDatasetLayer } from "./benchmark";

describe("context_needle", () => {
  it("is registered with its metadata", () => {
    const benchmark = getBenchmark(CONTEXT_NEEDLE_META.id);
    expect(benchmark?.defaultEpochs).toBe(
      getBenchmarkMeta(CONTEXT_NEEDLE_META.id)?.defaultEpochs
    );
    expect(benchmark?.temperature).toBe(0);
  });

  it("requires contextLength", () => {
    const base = {
      benchmarkId: "context_needle",
      model: "test/model",
      reasoningEffort: "none",
    };
    expect(BenchmarkRunConfigSchema.safeParse(base).success).toBe(false);
    expect(
      BenchmarkRunConfigSchema.safeParse({ ...base, contextLength: 131_072 })
        .success
    ).toBe(true);
  });

  it("streams one sample per rung", async () => {
    const samples = await runPromise(
      gen(function* () {
        const dataset = yield* Dataset;
        return yield* runCollect(dataset.stream());
      }).pipe(
        provide(
          makeContextNeedleDatasetLayer({
            contextLength: 131_072,
            tokensPerRecord: 1000,
          })
        )
      )
    );
    expect(samples.map((sample) => sample.id)).toEqual([
      "context_needle-32768",
      "context_needle-65536",
      "context_needle-117964",
    ]);
  });
});
