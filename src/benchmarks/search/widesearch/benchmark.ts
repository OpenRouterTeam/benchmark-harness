import type { Effect } from "effect/Effect";
import { gen, succeed } from "effect/Effect";
import * as Result from "effect/Result";

import type { Score, Target, TaskState } from "../../../harness/core";
import { ScoreValue } from "../../../harness/core";
import type { RunResult } from "../../../harness/run";
import type { ScorerService } from "../../../harness/scorer";
import type { SolverService } from "../../../harness/solver";
import { definedValues } from "../../../internal/guards";
import { parseSchema, z } from "../../../internal/zod";
import type { JudgeConfig } from "../../../judge/judge";
import type { ResponsesService } from "../../../providers/responses-client";
import { withAuxiliaryUsage } from "../../../runtime/generation-ids";
import { WIDESEARCH_META } from "../../benchmark-meta";
import type { Benchmark, BenchmarkPrimaryScore } from "../../types";
import { makeSearchBenchmarkLayer } from "../core/benchmark";
import { WIDESEARCH_INSTRUCTIONS } from "../core/prompts";
import type { SearchSolverOptions } from "../core/solver";
import { searchSolver } from "../core/solver";
import type { GradingStage } from "../grading/answer-equivalence-benchmark";
import {
  gradedScorer,
  judgeConfigFromOptions,
} from "../grading/answer-equivalence-benchmark";
import { makeWideSearchDatasetLayer } from "./dataset";
import {
  gradeWideSearch,
  WIDESEARCH_METRIC_NAMES,
  WideSearchGradeSchema,
  ZERO_WIDESEARCH_METRICS,
} from "./grading";
import { WIDESEARCH_JUDGE_CONFIG } from "./judges";

export const WIDESEARCH_BENCHMARK_ID = WIDESEARCH_META.id;

const WIDESEARCH_TEMPERATURE = 0;

const GRADE_METADATA_KEY = "widesearch_grade" as const;

const WideSearchTrajectoryGradeSchema = z.object({
  kind: z.literal("widesearch_grade"),
  metrics: WideSearchGradeSchema.shape.metrics,
});

function gradingStage(
  responses: ResponsesService,
  judgeConfig: JudgeConfig
): GradingStage {
  return (state) =>
    gen(function* () {
      const answer = state.output?.completion ?? "";
      const result =
        answer === ""
          ? {
              grade: {
                metrics: ZERO_WIDESEARCH_METRICS,
                explanation: "response does not contain a Markdown table",
                judgeRuns: [],
              },
              usage: undefined,
            }
          : yield* withAuxiliaryUsage(
              gradeWideSearch({
                responses,
                judgeConfig,
                expectedText: state.sample.target.text,
                predictedAnswer: answer,
              })
            );
      return definedValues({
        metadata: { [GRADE_METADATA_KEY]: result.grade },
        usage: result.usage,
      });
    });
}

export function makeWideSearchSolver(
  responses: ResponsesService,
  options: SearchSolverOptions
): SolverService {
  return searchSolver(responses, options);
}

export function makeWideSearchScorer(
  responses: ResponsesService,
  options: SearchSolverOptions
): ScorerService {
  return gradedScorer(
    gradingStage(
      responses,
      judgeConfigFromOptions(WIDESEARCH_JUDGE_CONFIG, options)
    ),
    wideSearchScorer
  );
}

export function wideSearchScorer(
  state: TaskState,
  _target: Target
): Effect<Score, never> {
  const parsed = parseSchema(
    WideSearchGradeSchema,
    state.sample.metadata?.[GRADE_METADATA_KEY]
  );
  if (Result.isFailure(parsed)) {
    return succeed({
      value: ScoreValue.Incorrect,
      answer: state.output?.completion ?? null,
      explanation: "WideSearch grade missing or failed validation",
    });
  }
  return succeed({
    value:
      parsed.success.metrics.success_rate === 1
        ? ScoreValue.Correct
        : ScoreValue.Incorrect,
    answer: state.output?.completion ?? null,
    explanation: parsed.success.explanation,
    trajectory: {
      kind: "judge_runs",
      runs: [
        { kind: "widesearch_grade", metrics: parsed.success.metrics },
        ...parsed.success.judgeRuns,
      ],
    },
  });
}

export function wideSearchRunLevelScores(result: RunResult): readonly {
  name: string;
  metrics: Readonly<
    Record<
      string,
      {
        value: number;
      }
    >
  >;
}[] {
  const metrics = result.sampleScores
    .map((sample) => sample.score.trajectory)
    .map((trajectory) => {
      if (trajectory?.kind !== "judge_runs") {
        return ZERO_WIDESEARCH_METRICS;
      }
      const parsed = parseSchema(
        WideSearchTrajectoryGradeSchema,
        trajectory.runs[0]
      );
      return Result.isSuccess(parsed)
        ? parsed.success.metrics
        : ZERO_WIDESEARCH_METRICS;
    });
  if (metrics.length === 0) {
    return [];
  }
  return [
    {
      name: "widesearch",
      metrics: Object.fromEntries(
        WIDESEARCH_METRIC_NAMES.map((name) => [
          name,
          {
            value:
              metrics.reduce((sum, item) => sum + item[name], 0) /
              metrics.length,
          },
        ])
      ),
    },
  ];
}

export function wideSearchPrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  if (result.sampleScores.length === 0) {
    return undefined;
  }
  const metrics = wideSearchRunLevelScores(result)[0]?.metrics;
  return {
    value: metrics?.["f1_by_item"]?.value ?? 0,
    weight: result.sampleScores.length,
  };
}

export const WIDESEARCH_BENCHMARK: Benchmark = {
  id: WIDESEARCH_BENCHMARK_ID,
  makeDatasetLayer: makeWideSearchDatasetLayer,
  temperature: WIDESEARCH_TEMPERATURE,
  defaultEpochs: WIDESEARCH_META.defaultEpochs,
  makeLayer: (input) =>
    makeSearchBenchmarkLayer(input, {
      benchmarkId: WIDESEARCH_BENCHMARK_ID,
      instructions: WIDESEARCH_INSTRUCTIONS,
      temperature: WIDESEARCH_TEMPERATURE,
      makeDatasetLayer: makeWideSearchDatasetLayer,
      makeSolver: makeWideSearchSolver,
      makeScorer: makeWideSearchScorer,
    }),
  runLevelScores: wideSearchRunLevelScores,
  primaryScore: wideSearchPrimaryScore,
};
