import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Service } from "effect/Context";
import type { Effect } from "effect/Effect";
import { succeed } from "effect/Effect";

import type { BenchmarkRunConfig } from "../benchmarks/benchmark-config";
import { modelFromConfig } from "../benchmarks/benchmark-config";
import type { BenchmarkMetadata } from "../benchmarks/types";
import type { RunResult } from "../harness/run";
import { definedValues } from "../internal/guards";
import { runResultToParquet } from "./parquet";

export interface ResultStoreService {
  readonly write: (opts: {
    readonly result: RunResult;
    readonly benchmark: BenchmarkMetadata;
    readonly benchmarkConfig: BenchmarkRunConfig;
    readonly epochs: number;
    readonly sessionId: string;
    readonly solverId?: string;
    readonly routerId?: string;
  }) => Effect<string | null>;
}

export class ResultStore extends Service<ResultStore, ResultStoreService>()(
  "@openrouter/bench-harness/result-store"
) {}

export function makeLocalResultStore(opts: {
  readonly dir: string;
}): ResultStoreService {
  return {
    write: ({
      result,
      benchmark,
      benchmarkConfig,
      epochs,
      sessionId,
      solverId,
      routerId,
    }) => {
      const benchmarkId = benchmarkConfig.benchmarkId;
      const model = modelFromConfig(benchmarkConfig) ?? benchmarkId;
      const extraScores = benchmark.runLevelScores?.(result);
      const primaryScore = benchmark.primaryScore?.(result);
      const parquetBuffer = runResultToParquet(
        definedValues({
          result,
          meta: {
            task: benchmarkId,
            model,
            epochs,
            temperature: benchmark.temperature,
            benchmarkConfig: {
              ...benchmarkConfig,
              ...definedValues({ solverId, routerId }),
            },
          },
          extraScores,
          primaryScore,
        })
      );
      const safeModel = model.replaceAll("/", "_");
      const variant =
        solverId === undefined ? "" : `-${encodeURIComponent(solverId)}`;
      const router =
        routerId === undefined ? "" : `-router-${encodeURIComponent(routerId)}`;
      const filename = `${benchmarkId}-${safeModel}${variant}${router}-${sessionId}.parquet`;
      const filepath = join(opts.dir, filename);
      mkdirSync(opts.dir, { recursive: true });
      writeFileSync(filepath, parquetBuffer);
      return succeed(filepath);
    },
  };
}
