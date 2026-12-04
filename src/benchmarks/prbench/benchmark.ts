import {
  forEach,
  gen,
  map,
  result as effectResult,
  succeed,
} from "effect/Effect";
import type { Effect } from "effect/Effect";
import type { Layer } from "effect/Layer";
import { effect as layerEffect, provide as layerProvide } from "effect/Layer";
import * as Result from "effect/Result";

import type { ModelMessage, Score } from "../../harness/core";
import { ModelError, ScoreValue } from "../../harness/core";
import type { GenerateConfig, ModelService } from "../../harness/model";
import type { RunResult } from "../../harness/run";
import { Scorer } from "../../harness/scorer";
import type { ScorerService } from "../../harness/scorer";
import { generate } from "../../harness/solver";
import type { SolverService } from "../../harness/solver";
import { definedValues } from "../../internal/guards";
import { parseSchema, z } from "../../internal/zod";
import { judgeCall } from "../../judge/judge";
import type { JudgeConfig } from "../../judge/judge";
import type { ResponsesService } from "../../providers/responses-client";
import {
  Responses,
  makeResponsesLayer,
} from "../../providers/responses-client";
import { withCallCacheSalt } from "../../runtime/response-cache";
import type { PrbenchBenchmarkConfig } from "../benchmark-config";
import { PRBENCH_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type { Benchmark, BenchmarkPrimaryScore } from "../types";
import type { PrbenchCriterion } from "./dataset";
import { PrbenchCriterionSchema, makePrbenchDatasetLayer } from "./dataset";
import { buildGraderPrompt, parseGraderVerdict } from "./grader";
import type { GraderVerdict } from "./grader";
import { inferenceFromConfig } from "./inference";

const GRADER_ATTEMPTS = 3;
const GRADER_CONCURRENCY = 8;
const GRADER_TIMEOUT_MS = 300_000;

const MessageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string(),
});

const SampleMetadataSchema = z.object({
  split: z.string(),
  field: z.string(),
  topic: z.string(),
  messages: z.array(MessageSchema).min(1),
  rubric: z.array(PrbenchCriterionSchema).min(1),
});

type PrbenchSampleMetadata = z.infer<typeof SampleMetadataSchema>;

const ScoreExplanationSchema = z.object({
  clippedScore: z.number(),
  normalizedScore: z.number(),
  split: z.string(),
  field: z.string(),
  topic: z.string(),
  categoryScores: z.record(z.string(), z.number()),
});

type ScoreExplanation = z.infer<typeof ScoreExplanationSchema>;

export interface CriterionGrade {
  readonly criterion: PrbenchCriterion;
  readonly verdict: GraderVerdict;
}

function earnedPoints(grades: readonly CriterionGrade[]): number {
  return grades
    .filter((g) => g.verdict.criteriaMet)
    .reduce((sum, g) => sum + g.criterion.weight, 0);
}

function positiveWeight(grades: readonly CriterionGrade[]): number {
  return grades
    .filter((g) => g.criterion.weight > 0)
    .reduce((sum, g) => sum + g.criterion.weight, 0);
}

export function clippedScore(grades: readonly CriterionGrade[]): number | null {
  const max = positiveWeight(grades);
  return max === 0 ? null : earnedPoints(grades) / max;
}

export function normalizedScore(
  grades: readonly CriterionGrade[]
): number | null {
  const max = positiveWeight(grades);
  const min = grades
    .filter((g) => g.criterion.weight < 0)
    .reduce((sum, g) => sum + g.criterion.weight, 0);
  return max === min ? null : (earnedPoints(grades) - min) / (max - min);
}

export function categoryScores(
  grades: readonly CriterionGrade[]
): Record<string, number> {
  const byCategory = new Map<string, CriterionGrade[]>();
  for (const grade of grades) {
    const category = grade.criterion.category;
    if (category !== null) {
      byCategory.set(category, [...(byCategory.get(category) ?? []), grade]);
    }
  }
  const scores: Record<string, number> = {};
  for (const [category, categoryGrades] of byCategory) {
    const score = clippedScore(categoryGrades);
    if (score !== null) {
      scores[category] = score;
    }
  }
  return scores;
}

const THINK_TAGS = /<think>[\s\S]*?<\/think>/gi;

export function formatConversation(messages: readonly ModelMessage[]): string {
  return messages
    .map((m) => `${m.role}: ${typeof m.content === "string" ? m.content : ""}`)
    .join("\n")
    .trim();
}

function parseSampleMetadata(
  metadata: unknown
): Result.Result<PrbenchSampleMetadata, string> {
  const parsed = parseSchema(SampleMetadataSchema, metadata);
  return Result.isFailure(parsed)
    ? Result.fail(`invalid prbench sample metadata: ${parsed.failure.message}`)
    : Result.succeed(parsed.success);
}

export function prbenchSolver(
  model: ModelService,
  config: GenerateConfig
): SolverService {
  const respond = generate(model, config);
  return (state) => {
    const metadata = parseSampleMetadata(state.sample.metadata);
    if (Result.isFailure(metadata)) {
      return succeed({ ...state, completed: false });
    }
    const messages: ModelMessage[] = metadata.success.messages.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    return respond({ ...state, messages });
  };
}

function gradeCriterion(
  responses: ResponsesService,
  judge: JudgeConfig,
  conversation: string,
  criterion: PrbenchCriterion,
  index: number
): Effect<GraderVerdict, ModelError> {
  const userInput = buildGraderPrompt(conversation, criterion.title);
  const attempt = (n: number): Effect<GraderVerdict, ModelError> =>
    withCallCacheSalt(
      `prbench-criterion-${index}-attempt-${n}`,
      judgeCall(responses, judge, {
        userInput,
        schemaName: "prbench_rubric_grade",
        parseVerdict: parseGraderVerdict,
      }).pipe(map((r) => r.verdict))
    );
  return gen(function* () {
    let lastError = new ModelError({ message: "grader was not called" });
    for (let n = 0; n < GRADER_ATTEMPTS; n++) {
      const graded = yield* effectResult(attempt(n));
      if (Result.isSuccess(graded)) {
        return graded.success;
      }
      lastError = graded.failure;
    }
    return yield* lastError;
  });
}

function skipped(explanation: string): Score {
  return { value: ScoreValue.Skipped, answer: null, explanation };
}

export function prbenchScorer(
  responses: ResponsesService,
  judge: JudgeConfig
): ScorerService {
  return (state) =>
    gen(function* () {
      const metadata = parseSampleMetadata(state.sample.metadata);
      if (Result.isFailure(metadata)) {
        return skipped(metadata.failure);
      }
      const completion = state.output?.completion;
      if (!state.completed || completion === undefined) {
        return skipped("model produced no response");
      }
      const { messages, rubric, split, field, topic } = metadata.success;
      const conversation = formatConversation([
        ...messages,
        { role: "assistant", content: completion.replaceAll(THINK_TAGS, "") },
      ]);
      const graded = yield* effectResult(
        forEach(
          rubric.entries(),
          ([index, criterion]) =>
            gradeCriterion(
              responses,
              judge,
              conversation,
              criterion,
              index
            ).pipe(map((verdict): CriterionGrade => ({ criterion, verdict }))),
          { concurrency: GRADER_CONCURRENCY }
        )
      );
      if (Result.isFailure(graded)) {
        return skipped(`grading failed: ${graded.failure.message}`);
      }
      const clipped = clippedScore(graded.success);
      const normalized = normalizedScore(graded.success);
      if (clipped === null || normalized === null) {
        return skipped("rubric has no positive-weight criteria");
      }
      const explanation: ScoreExplanation & {
        readonly grades: readonly unknown[];
      } = {
        clippedScore: clipped,
        normalizedScore: normalized,
        split,
        field,
        topic,
        categoryScores: categoryScores(graded.success),
        grades: graded.success.map((g) => ({
          id: g.criterion.id,
          title: g.criterion.title,
          weight: g.criterion.weight,
          criteriaMet: g.verdict.criteriaMet,
          explanation: g.verdict.explanation,
        })),
      };
      return {
        value: clipped >= 0.5 ? ScoreValue.Correct : ScoreValue.Incorrect,
        answer: clipped.toFixed(4),
        explanation: JSON.stringify(explanation),
      };
    });
}

function scoreExplanations(result: RunResult): readonly ScoreExplanation[] {
  const explanations: ScoreExplanation[] = [];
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
      explanations.push(parsed.success);
    }
  }
  return explanations;
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

export function prbenchMetrics(
  result: RunResult
): Record<string, { readonly value: number }> {
  const valuesByName = new Map<string, number[]>();
  const add = (name: string, value: number): void => {
    valuesByName.set(name, [...(valuesByName.get(name) ?? []), value]);
  };
  for (const e of scoreExplanations(result)) {
    add("mean_clipped", e.clippedScore);
    add("mean_normalized", e.normalizedScore);
    add(`split:${e.split}`, e.clippedScore);
    add(`field:${e.field}`, e.clippedScore);
    add(`topic:${e.topic}`, e.clippedScore);
    for (const [category, score] of Object.entries(e.categoryScores)) {
      add(`category:${category}`, score);
    }
  }
  const metrics: Record<string, { readonly value: number }> = {};
  for (const [name, values] of valuesByName) {
    metrics[name] = {
      value:
        name === "mean_normalized" ? mean(values) : Math.max(0, mean(values)),
    };
    metrics[`${name}:n_samples`] = { value: values.length };
  }
  return metrics;
}

function prbenchPrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  const scores = scoreExplanations(result).map((e) => e.clippedScore);
  return scores.length === 0
    ? undefined
    : { value: Math.max(0, mean(scores)), weight: scores.length };
}

function makePrbenchScorerLayer(
  config: PrbenchBenchmarkConfig,
  input: {
    readonly apiKey: string;
    readonly baseUrl?: string;
    readonly sessionId?: string;
    readonly traceHeaders?: Readonly<Record<string, string>>;
  }
): Layer<Scorer> {
  const judge: JudgeConfig = {
    judgeModel: config.graderModel,
    reasoningEffort: PRBENCH_META.graderReasoningEffort,
    timeoutMs: GRADER_TIMEOUT_MS,
  };
  return layerEffect(Scorer)(
    gen(function* () {
      const responses = yield* Responses;
      return Scorer.of(prbenchScorer(responses, judge));
    })
  ).pipe(
    layerProvide(
      makeResponsesLayer(
        definedValues({
          apiKey: input.apiKey,
          baseUrl: input.baseUrl,
          sessionId: input.sessionId,
          traceHeaders: input.traceHeaders,
        })
      )
    )
  );
}

const PRBENCH_SINGLE_TURN_BENCHMARK = defineSingleTurnBenchmark({
  id: "prbench",
  temperature: PRBENCH_META.temperature,
  defaultEpochs: PRBENCH_META.defaultEpochs,
  isConfig: (config): config is PrbenchBenchmarkConfig =>
    config.benchmarkId === "prbench",
  makeDatasetLayer: (retryConfig) =>
    makePrbenchDatasetLayer("all", retryConfig),
  makeDatasetLayerForConfig: (config, retryConfig) =>
    makePrbenchDatasetLayer(config.subset, retryConfig),
  scorer: () => succeed(skipped("prbench requires the grader scorer layer")),
  makeScorerLayer: makePrbenchScorerLayer,
  runLevelScores: (result) => [
    { name: "prbench", metrics: prbenchMetrics(result) },
  ],
  makeSolver: (model, config) =>
    prbenchSolver(model, {
      ...definedValues(inferenceFromConfig(config)),
      ...definedValues({ endpointId: config.endpointId }),
    }),
});

export const PRBENCH_BENCHMARK: Benchmark = {
  ...PRBENCH_SINGLE_TURN_BENCHMARK,
  primaryScore: prbenchPrimaryScore,
};
