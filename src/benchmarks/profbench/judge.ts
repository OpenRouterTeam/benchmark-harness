import { succeed } from "effect/Effect";
import * as Result from "effect/Result";

import type { Score } from "../../harness/core";
import { ScoreValue } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import type { ScorerService } from "../../harness/scorer";
import { generate } from "../../harness/solver";
import { definedValues } from "../../internal/guards";
import { parseSchema, z } from "../../internal/zod";
import type { ProfbenchJudgeBenchmarkConfig } from "../benchmark-config";
import { inferenceOverrideFrom } from "../benchmark-config";
import { PROFBENCH_JUDGE_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type { Benchmark, BenchmarkPrimaryScore } from "../types";
import {
  PROFBENCH_RESPONSE_MODELS,
  makeProfbenchJudgeDatasetLayer,
} from "./dataset";
import type { JudgeRating } from "./metrics";
import { macroF1, meanPredictionError } from "./metrics";

const SampleMetadataSchema = z.object({
  domain: z.string(),
  responseModel: z.string(),
  types: z.array(z.string()),
  humanLabel: z.boolean(),
});

const ScoreExplanationSchema = SampleMetadataSchema.extend({
  judgeLabel: z.boolean(),
});

type ScoreExplanation = z.infer<typeof ScoreExplanationSchema>;

export function parseJudgeLabel(completion: string): boolean {
  return completion.trim().startsWith("Yes");
}

function skipped(explanation: string): Score {
  return { value: ScoreValue.Skipped, answer: null, explanation };
}

export const profbenchJudgeScorer: ScorerService = (state) => {
  const metadata = parseSchema(SampleMetadataSchema, state.sample.metadata);
  if (Result.isFailure(metadata)) {
    return succeed(skipped("invalid profbench_judge sample metadata"));
  }
  const completion = state.output?.completion;
  if (!state.completed || completion === undefined) {
    return succeed(skipped("model produced no response"));
  }
  const judgeLabel = parseJudgeLabel(completion);
  const explanation: ScoreExplanation = { ...metadata.success, judgeLabel };
  return succeed({
    value:
      judgeLabel === metadata.success.humanLabel
        ? ScoreValue.Correct
        : ScoreValue.Incorrect,
    answer: judgeLabel ? "Yes" : "No",
    explanation: JSON.stringify(explanation),
  });
};

function explanations(result: RunResult): readonly ScoreExplanation[] {
  const out: ScoreExplanation[] = [];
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
      out.push(parsed.success);
    }
  }
  return out;
}

const toRating = (e: ScoreExplanation): JudgeRating => ({
  pred: e.judgeLabel,
  human: e.humanLabel,
});

export function profbenchJudgeMetrics(
  result: RunResult
): Record<string, { readonly value: number }> {
  const all = explanations(result);
  const metrics: Record<string, { readonly value: number }> = {};
  if (all.length === 0) {
    return metrics;
  }
  const put = (name: string, subset: readonly ScoreExplanation[]): void => {
    if (subset.length > 0) {
      metrics[name] = { value: macroF1(subset.map(toRating)) };
      metrics[`${name}:n_samples`] = { value: subset.length };
    }
  };
  put("macro_f1", all);
  for (const domain of new Set(all.map((e) => e.domain))) {
    put(
      `domain:${domain}`,
      all.filter((e) => e.domain === domain)
    );
  }
  for (const type of new Set(all.flatMap((e) => e.types))) {
    put(
      `type:${type}`,
      all.filter((e) => e.types.includes(type))
    );
  }
  const biases: number[] = [];
  for (const model of PROFBENCH_RESPONSE_MODELS) {
    const subset = all.filter((e) => e.responseModel === model);
    if (subset.length > 0) {
      const bias = meanPredictionError(subset.map(toRating));
      biases.push(bias);
      metrics[`bias:${model}`] = { value: bias };
    }
  }
  if (biases.length === PROFBENCH_RESPONSE_MODELS.length) {
    const biasIndex = Math.max(...biases) - Math.min(...biases);
    metrics["bias_index"] = { value: biasIndex };
    metrics["mf1_bi"] = { value: macroF1(all.map(toRating)) - biasIndex };
  }
  metrics["judge_yes_rate"] = {
    value: all.filter((e) => e.judgeLabel).length / all.length,
  };
  metrics["human_yes_rate"] = {
    value: all.filter((e) => e.humanLabel).length / all.length,
  };
  return metrics;
}

function profbenchJudgePrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  const metrics = profbenchJudgeMetrics(result);
  const headline = metrics["mf1_bi"] ?? metrics["macro_f1"];
  const n = metrics["macro_f1:n_samples"];
  return headline === undefined || n === undefined
    ? undefined
    : { value: headline.value, weight: n.value };
}

const PROFBENCH_JUDGE_SINGLE_TURN_BENCHMARK = defineSingleTurnBenchmark({
  id: "profbench_judge",
  temperature: PROFBENCH_JUDGE_META.temperature,
  defaultEpochs: PROFBENCH_JUDGE_META.defaultEpochs,
  isConfig: (config): config is ProfbenchJudgeBenchmarkConfig =>
    config.benchmarkId === "profbench_judge",
  makeDatasetLayer: (retryConfig) =>
    makeProfbenchJudgeDatasetLayer(retryConfig),
  makeDatasetLayerForConfig: (config, retryConfig) =>
    makeProfbenchJudgeDatasetLayer(
      retryConfig,
      config.includePrompt,
      config.graderPrompt
    ),
  scorer: profbenchJudgeScorer,
  runLevelScores: (result) => [
    { name: "profbench_judge", metrics: profbenchJudgeMetrics(result) },
  ],
  makeSolver: (model, config) =>
    generate(model, {
      temperature: PROFBENCH_JUDGE_META.temperature,
      ...definedValues(inferenceOverrideFrom(config)),
      ...definedValues({ endpointId: config.endpointId }),
    }),
});

export const PROFBENCH_JUDGE_BENCHMARK: Benchmark = {
  ...PROFBENCH_JUDGE_SINGLE_TURN_BENCHMARK,
  primaryScore: profbenchJudgePrimaryScore,
};
