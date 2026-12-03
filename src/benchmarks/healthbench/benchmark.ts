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
import type { HealthBenchBenchmarkConfig } from "../benchmark-config";
import { HEALTHBENCH_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type { Benchmark, BenchmarkPrimaryScore } from "../types";
import type { RubricItem } from "./dataset";
import {
  HealthBenchMessageSchema,
  RubricItemSchema,
  formatConversation,
  makeHealthBenchDatasetLayer,
} from "./dataset";
import {
  buildGraderPrompt,
  formatRubricItem,
  parseGraderVerdict,
} from "./grader";
import type { GraderVerdict } from "./grader";
import { inferenceFromConfig } from "./inference";

const GRADER_INSTRUCTIONS = "You are a helpful assistant.";
const GRADER_TEMPERATURE = 0.5;
const GRADER_ATTEMPTS = 3;
const GRADER_CONCURRENCY = 8;

const SampleMetadataSchema = z.object({
  prompt: z.array(HealthBenchMessageSchema).min(1),
  rubrics: z.array(RubricItemSchema).min(1),
  exampleTags: z.array(z.string()),
});

type HealthBenchSampleMetadata = z.infer<typeof SampleMetadataSchema>;

const ScoreExplanationSchema = z.object({
  overallScore: z.number(),
  exampleTags: z.array(z.string()),
  rubricTagScores: z.record(z.string(), z.number()),
});

type ScoreExplanation = z.infer<typeof ScoreExplanationSchema>;

export interface RubricGrade {
  readonly item: RubricItem;
  readonly verdict: GraderVerdict;
}

export function calculateRubricScore(
  grades: readonly RubricGrade[]
): number | null {
  const possible = grades
    .filter((g) => g.item.points > 0)
    .reduce((sum, g) => sum + g.item.points, 0);
  if (possible === 0) {
    return null;
  }
  const achieved = grades
    .filter((g) => g.verdict.criteriaMet)
    .reduce((sum, g) => sum + g.item.points, 0);
  return achieved / possible;
}

export function rubricTagScores(
  grades: readonly RubricGrade[]
): Record<string, number> {
  const byTag = new Map<string, RubricGrade[]>();
  for (const grade of grades) {
    for (const tag of new Set(grade.item.tags)) {
      byTag.set(tag, [...(byTag.get(tag) ?? []), grade]);
    }
  }
  const scores: Record<string, number> = {};
  for (const [tag, tagGrades] of byTag) {
    const score = calculateRubricScore(tagGrades);
    if (score !== null) {
      scores[tag] = score;
    }
  }
  return scores;
}

function parseSampleMetadata(
  metadata: unknown
): Result.Result<HealthBenchSampleMetadata, string> {
  const parsed = parseSchema(SampleMetadataSchema, metadata);
  return Result.isFailure(parsed)
    ? Result.fail(
        `invalid healthbench sample metadata: ${parsed.failure.message}`
      )
    : Result.succeed(parsed.success);
}

export function healthBenchSolver(
  model: ModelService,
  config: GenerateConfig
): SolverService {
  const respond = generate(model, config);
  return (state) => {
    const metadata = parseSampleMetadata(state.sample.metadata);
    if (Result.isFailure(metadata)) {
      return succeed({ ...state, completed: false });
    }
    const messages: ModelMessage[] = metadata.success.prompt.map((m) => ({
      role: m.role,
      content: m.content,
    }));
    return respond({ ...state, messages });
  };
}

function gradeRubricItem(
  responses: ResponsesService,
  judge: JudgeConfig,
  conversation: string,
  item: RubricItem,
  index: number
): Effect<GraderVerdict, ModelError> {
  const userInput = buildGraderPrompt(conversation, formatRubricItem(item));
  const attempt = (n: number): Effect<GraderVerdict, ModelError> =>
    withCallCacheSalt(
      `healthbench-rubric-${index}-attempt-${n}`,
      judgeCall(responses, judge, {
        instructions: GRADER_INSTRUCTIONS,
        userInput,
        schemaName: "healthbench_rubric_grade",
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

export function healthBenchScorer(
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
      const { prompt, rubrics, exampleTags } = metadata.success;
      const conversation = formatConversation([
        ...prompt,
        { role: "assistant", content: completion },
      ]);
      const graded = yield* effectResult(
        forEach(
          rubrics.entries(),
          ([index, item]) =>
            gradeRubricItem(responses, judge, conversation, item, index).pipe(
              map((verdict): RubricGrade => ({ item, verdict }))
            ),
          { concurrency: GRADER_CONCURRENCY }
        )
      );
      if (Result.isFailure(graded)) {
        return skipped(`grading failed: ${graded.failure.message}`);
      }
      const overallScore = calculateRubricScore(graded.success);
      if (overallScore === null) {
        return skipped("rubric has no positive-point criteria");
      }
      const explanation: ScoreExplanation & {
        readonly grades: readonly unknown[];
      } = {
        overallScore,
        exampleTags,
        rubricTagScores: rubricTagScores(graded.success),
        grades: graded.success.map((g) => ({
          criterion: g.item.criterion,
          points: g.item.points,
          criteriaMet: g.verdict.criteriaMet,
          explanation: g.verdict.explanation,
        })),
      };
      return {
        value: overallScore >= 0.5 ? ScoreValue.Correct : ScoreValue.Incorrect,
        answer: overallScore.toFixed(4),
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

function clippedMean(values: readonly number[]): number {
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  return Math.min(1, Math.max(0, mean));
}

export function healthBenchMetrics(
  result: RunResult
): Record<string, { readonly value: number }> {
  const valuesByName = new Map<string, number[]>();
  const add = (name: string, value: number): void => {
    valuesByName.set(name, [...(valuesByName.get(name) ?? []), value]);
  };
  for (const e of scoreExplanations(result)) {
    add("overall_score", e.overallScore);
    for (const tag of e.exampleTags) {
      add(tag, e.overallScore);
    }
    for (const [tag, score] of Object.entries(e.rubricTagScores)) {
      add(tag, score);
    }
  }
  const metrics: Record<string, { readonly value: number }> = {};
  for (const [name, values] of valuesByName) {
    metrics[name] = { value: clippedMean(values) };
    metrics[`${name}:n_samples`] = { value: values.length };
  }
  return metrics;
}

function healthBenchPrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  const scores = scoreExplanations(result).map((e) => e.overallScore);
  return scores.length === 0
    ? undefined
    : { value: clippedMean(scores), weight: scores.length };
}

function makeHealthBenchScorerLayer(
  config: HealthBenchBenchmarkConfig,
  input: {
    readonly apiKey: string;
    readonly baseUrl?: string;
    readonly sessionId?: string;
    readonly traceHeaders?: Readonly<Record<string, string>>;
  }
): Layer<Scorer> {
  const judge: JudgeConfig = {
    judgeModel: config.graderModel,
    temperature: GRADER_TEMPERATURE,
    reasoningEffort: "auto",
  };
  return layerEffect(Scorer)(
    gen(function* () {
      const responses = yield* Responses;
      return Scorer.of(healthBenchScorer(responses, judge));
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

const HEALTHBENCH_SINGLE_TURN_BENCHMARK = defineSingleTurnBenchmark({
  id: "healthbench",
  temperature: HEALTHBENCH_META.temperature,
  defaultEpochs: HEALTHBENCH_META.defaultEpochs,
  isConfig: (config): config is HealthBenchBenchmarkConfig =>
    config.benchmarkId === "healthbench",
  makeDatasetLayer: makeHealthBenchDatasetLayer,
  scorer: () =>
    succeed(skipped("healthbench requires the grader scorer layer")),
  makeScorerLayer: makeHealthBenchScorerLayer,
  runLevelScores: (result) => [
    { name: "healthbench", metrics: healthBenchMetrics(result) },
  ],
  makeSolver: (model, config) =>
    healthBenchSolver(model, {
      temperature: HEALTHBENCH_META.temperature,
      ...definedValues(inferenceFromConfig(config)),
      ...definedValues({ endpointId: config.endpointId }),
    }),
});

export const HEALTHBENCH_BENCHMARK: Benchmark = {
  ...HEALTHBENCH_SINGLE_TURN_BENCHMARK,
  primaryScore: healthBenchPrimaryScore,
};
