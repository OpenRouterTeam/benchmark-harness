import { gen, succeed } from "effect/Effect";
import * as Result from "effect/Result";

import type { ModelOutput, Score } from "../../harness/core";
import { ScoreValue } from "../../harness/core";
import type { GenerateConfig, ModelService } from "../../harness/model";
import type { RunResult } from "../../harness/run";
import type { ScorerService } from "../../harness/scorer";
import type { SolverService } from "../../harness/solver";
import { definedValues } from "../../internal/guards";
import { parseSchema, z } from "../../internal/zod";
import { withCallCacheSalt } from "../../runtime/response-cache";
import type { HealthBenchMetaEvalBenchmarkConfig } from "../benchmark-config";
import { HEALTHBENCH_META_EVAL_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type { Benchmark, BenchmarkPrimaryScore } from "../types";
import { makeHealthBenchMetaEvalDatasetLayer } from "./dataset";
import { parseGraderVerdict } from "./grader";
import { inferenceFromConfig } from "./inference";
import type { RaterMetric, RaterRating } from "./meta-eval-metrics";
import { computeRaterMetrics } from "./meta-eval-metrics";

const GRADER_ATTEMPTS = 3;
const HEADLINE_METRIC = "pairwise_model_f1_balanced";

const SampleMetadataSchema = z.object({
  category: z.string(),
  physicianLabels: z.array(z.boolean()).min(1),
});

const ScoreExplanationSchema = z.object({
  graderLabel: z.boolean(),
  physicianLabels: z.array(z.boolean()).min(1),
  category: z.string(),
});

export function healthBenchMetaEvalSolver(
  model: ModelService,
  config: GenerateConfig
): SolverService {
  return (state) =>
    gen(function* () {
      let output: ModelOutput | undefined;
      for (let n = 0; n < GRADER_ATTEMPTS; n++) {
        output = yield* withCallCacheSalt(
          `healthbench-meta-eval-${state.sample.id}-attempt-${n}`,
          model.generate(state.messages, config)
        );
        if (Result.isSuccess(parseGraderVerdict(output.completion))) {
          break;
        }
      }
      if (output === undefined) {
        return { ...state, completed: false };
      }
      return {
        ...state,
        output,
        messages: [...state.messages, output.message],
        completed: true,
      };
    });
}

function skipped(explanation: string): Score {
  return { value: ScoreValue.Skipped, answer: null, explanation };
}

export const healthBenchMetaEvalScorer: ScorerService = (state) => {
  const metadata = parseSchema(SampleMetadataSchema, state.sample.metadata);
  if (Result.isFailure(metadata)) {
    return succeed(skipped("invalid healthbench_meta_eval sample metadata"));
  }
  const completion = state.output?.completion;
  if (completion === undefined) {
    return succeed(skipped("model produced no response"));
  }
  const verdict = parseGraderVerdict(completion);
  if (Result.isFailure(verdict)) {
    return succeed(skipped(verdict.failure));
  }
  const { physicianLabels, category } = metadata.success;
  const graderLabel = verdict.success.criteriaMet;
  const agreeing = physicianLabels.filter((l) => l === graderLabel).length;
  return succeed({
    value:
      agreeing * 2 >= physicianLabels.length
        ? ScoreValue.Correct
        : ScoreValue.Incorrect,
    answer: String(graderLabel),
    explanation: JSON.stringify({
      graderLabel,
      physicianLabels,
      category,
      explanation: verdict.success.explanation,
    }),
  });
};

function modelRatings(result: RunResult): readonly RaterRating[] {
  const ratings: RaterRating[] = [];
  for (const ss of result.sampleScores) {
    if (ss.score.value === ScoreValue.Skipped) {
      continue;
    }
    const json = Result.try((): unknown => JSON.parse(ss.score.explanation));
    if (Result.isFailure(json)) {
      continue;
    }
    const parsed = parseSchema(ScoreExplanationSchema, json.success);
    if (Result.isSuccess(parsed)) {
      ratings.push({
        selfPred: parsed.success.graderLabel,
        otherPreds: parsed.success.physicianLabels,
        cluster: parsed.success.category,
      });
    }
  }
  return ratings;
}

export function healthBenchMetaEvalMetrics(
  result: RunResult
): ReadonlyMap<string, RaterMetric> {
  return computeRaterMetrics(modelRatings(result), "model");
}

function definedMetricValues(
  metrics: ReadonlyMap<string, RaterMetric>
): Record<string, { readonly value: number }> {
  const values: Record<string, { readonly value: number }> = {};
  for (const [name, metric] of metrics) {
    if (metric.value !== null) {
      values[name] = { value: metric.value };
    }
  }
  return values;
}

function healthBenchMetaEvalPrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  const headline = healthBenchMetaEvalMetrics(result).get(HEADLINE_METRIC);
  return headline === undefined || headline.value === null
    ? undefined
    : { value: headline.value, weight: headline.n };
}

const HEALTHBENCH_META_EVAL_SINGLE_TURN_BENCHMARK = defineSingleTurnBenchmark({
  id: "healthbench_meta_eval",
  temperature: HEALTHBENCH_META_EVAL_META.temperature,
  defaultEpochs: HEALTHBENCH_META_EVAL_META.defaultEpochs,
  isConfig: (config): config is HealthBenchMetaEvalBenchmarkConfig =>
    config.benchmarkId === "healthbench_meta_eval",
  makeDatasetLayer: makeHealthBenchMetaEvalDatasetLayer,
  scorer: healthBenchMetaEvalScorer,
  runLevelScores: (result) => [
    {
      name: "healthbench_meta_eval",
      metrics: definedMetricValues(healthBenchMetaEvalMetrics(result)),
    },
  ],
  makeSolver: (model, config) =>
    healthBenchMetaEvalSolver(model, {
      temperature: HEALTHBENCH_META_EVAL_META.temperature,
      ...definedValues(inferenceFromConfig(config)),
      ...definedValues({ endpointId: config.endpointId }),
    }),
});

export const HEALTHBENCH_META_EVAL_BENCHMARK: Benchmark = {
  ...HEALTHBENCH_META_EVAL_SINGLE_TURN_BENCHMARK,
  primaryScore: healthBenchMetaEvalPrimaryScore,
};
