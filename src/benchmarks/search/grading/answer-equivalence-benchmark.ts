import type { Effect } from "effect/Effect";
import { gen, succeed } from "effect/Effect";
import * as Result from "effect/Result";

import type {
  ModelError,
  ModelUsage,
  Score,
  SolverError,
  Target,
  TaskState,
} from "../../../harness/core";
import { ScoreValue } from "../../../harness/core";
import type { RunResult } from "../../../harness/run";
import type { ScorerService } from "../../../harness/scorer";
import { definedValues } from "../../../internal/guards";
import { parseSchema } from "../../../internal/zod";
import type { JudgeConfig } from "../../../judge/judge";
import { judgeCall } from "../../../judge/judge";
import type { ResponsesService } from "../../../providers/responses-client";
import { withAuxiliaryUsage } from "../../../runtime/generation-ids";
import type { SearchSolverOptions } from "../core/solver";
import type { AnswerEquivalenceVerdict } from "./answer-equivalence";
import {
  ANSWER_EQUIVALENCE_JUDGE_CONFIG,
  AnswerEquivalenceVerdictSchema,
  answerEquivalenceJudgeSpec,
} from "./answer-equivalence";

const VERDICT_METADATA_KEY = "verdict" as const;

export interface GradingOutcome {
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly usage?: ModelUsage;
}

export type GradingStage = (
  state: TaskState
) => Effect<GradingOutcome | undefined, ModelError | SolverError>;

export function gradedScorer(
  grade: GradingStage,
  score: (state: TaskState, target: Target) => Effect<Score, never>
): ScorerService {
  return (state, target) =>
    gen(function* () {
      const graded = yield* grade(state);
      const gradedState =
        graded === undefined
          ? state
          : {
              ...state,
              sample: {
                ...state.sample,
                metadata: { ...state.sample.metadata, ...graded.metadata },
              },
            };
      const result = yield* score(gradedState, target);
      return {
        ...result,
        ...definedValues({
          usage: graded?.usage,
          metadata: graded?.metadata,
        }),
      };
    });
}

export function judgeConfigFromOptions(
  base: JudgeConfig,
  options: SearchSolverOptions
): JudgeConfig {
  return {
    ...base,
    ...definedValues({
      versionOverride: options.versionOverride,
      retry: options.retry,
    }),
  };
}

function judgeStage(
  responses: ResponsesService,
  judgeConfig: JudgeConfig
): GradingStage {
  return (state) =>
    gen(function* () {
      const answer = state.output?.completion ?? "";
      if (answer === "") {
        return undefined;
      }
      const judged = yield* withAuxiliaryUsage(
        judgeCall(
          responses,
          judgeConfig,
          answerEquivalenceJudgeSpec({
            question: state.sample.input,
            response: answer,
            correctAnswer: state.sample.target.text,
          })
        )
      );
      return definedValues({
        metadata: { [VERDICT_METADATA_KEY]: judged.verdict },
        usage: judged.usage,
      });
    });
}

export function makeAnswerEquivalenceScorer(
  responses: ResponsesService,
  options: SearchSolverOptions
): ScorerService {
  return gradedScorer(
    judgeStage(
      responses,
      judgeConfigFromOptions(ANSWER_EQUIVALENCE_JUDGE_CONFIG, options)
    ),
    answerEquivalenceScorer
  );
}

export function answerEquivalenceScorer(
  state: TaskState,
  _target: Target
): Effect<Score, never> {
  const raw = state.sample.metadata?.[VERDICT_METADATA_KEY];
  const parsed = parseSchema(AnswerEquivalenceVerdictSchema, raw);
  if (Result.isFailure(parsed)) {
    return succeed({
      value: ScoreValue.Incorrect,
      answer: state.output?.completion ?? null,
      explanation:
        raw === undefined
          ? "no verdict (empty answer or judge unavailable)"
          : "verdict failed validation",
    });
  }
  const verdict: AnswerEquivalenceVerdict = parsed.success;
  return succeed({
    value:
      verdict.correct === "yes" ? ScoreValue.Correct : ScoreValue.Incorrect,
    answer: verdict.extracted_final_answer,
    explanation: verdict.reasoning,
    trajectory: { kind: "judge_runs", runs: [verdict] } as const,
  });
}

export function answerEquivalenceRunLevelScores(
  result: RunResult,
  name: string
): readonly {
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
  const verdicts = result.sampleScores
    .map((sampleScore) => sampleScore.score.trajectory)
    .filter(
      (trajectory) =>
        trajectory !== undefined && trajectory.kind === "judge_runs"
    )
    .map((trajectory) =>
      parseSchema(AnswerEquivalenceVerdictSchema, trajectory.runs[0])
    )
    .filter(Result.isSuccess)
    .map((parsed) => parsed.success);
  if (verdicts.length === 0) {
    return [];
  }
  const confidenceSum = verdicts.reduce(
    (sum, verdict) => sum + verdict.confidence,
    0
  );
  return [
    {
      name,
      metrics: {
        mean_stated_confidence: { value: confidenceSum / verdicts.length },
        samples_judged: { value: verdicts.length },
      },
    },
  ];
}
