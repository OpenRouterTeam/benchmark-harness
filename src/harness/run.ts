import type { Effect } from "effect/Effect";
import {
  catchTags,
  fail as effectFail,
  flatMap as effectFlatMap,
  gen as effectGen,
  map as effectMap,
  annotateLogs,
  withLogSpan,
  succeed as effectSucceed,
} from "effect/Effect";
import type { Stream } from "effect/Stream";
import {
  flatMap as streamFlatMap,
  fromIterable as streamFromIterable,
  mapEffect as streamMapEffect,
  runFoldEffect as streamRunFoldEffect,
  zipWithIndex as streamZipWithIndex,
} from "effect/Stream";

import { definedValues } from "../internal/guards";
import { withFreshGenerationIds } from "../runtime/generation-ids";
import type { ReplayedUsage } from "../runtime/generation-resolver";
import { resolveCollectedGenerations } from "../runtime/generation-resolver";
import { withCurrentSampleId } from "../runtime/request-session-id";
import { withCurrentEpoch } from "../runtime/response-cache";
import type {
  DatasetError,
  ModelError,
  ModelUsage,
  Sample,
  Score,
  SolverError,
  UsageTotals,
} from "./core";
import {
  initialTaskState,
  isRetryableModelError,
  isSystemicModelError,
  ScoreValue,
} from "./core";
import type { DatasetService } from "./dataset";
import { Dataset } from "./dataset";
import type { AggregateMetrics, SampleScore } from "./metric";
import { aggregateScores } from "./metric";
import { CheckpointStore, ProgressReporter } from "./progress";
import { Scorer } from "./scorer";
import { Solver } from "./solver";

export interface RunConfig {
  readonly epochs: number;
  readonly maxConcurrency: number;
  readonly range?: {
    readonly start?: number;
    readonly end?: number;
  };
  readonly degradeSolverErrors?: boolean;
  readonly logAnnotations?: Readonly<Record<string, string>>;
}

export interface RunResult {
  readonly metrics: AggregateMetrics;
  readonly usage: UsageTotals;
  readonly scorerUsage?: UsageTotals;
  readonly sampleScores: readonly SampleScore[];
}

interface SampleEpoch {
  readonly sample: Sample;
  readonly epoch: number;
  readonly sampleIndex: number;
}

interface FoldAccumulator {
  scores: SampleScore[];
  usage: UsageTotals;
  scorerUsage: UsageTotals;
}

type EvalOutcome = {
  sampleScore: SampleScore;
  usage?: ModelUsage;
  scorerUsage?: ModelUsage;
  generationTimeMs?: number;
};

function addUsage(
  totals: UsageTotals,
  u: ModelUsage | undefined,
  generationTimeMs: number | undefined
): UsageTotals {
  return {
    inputTokens: totals.inputTokens + (u?.inputTokens ?? 0),
    outputTokens: totals.outputTokens + (u?.outputTokens ?? 0),
    totalTokens: totals.totalTokens + (u?.totalTokens ?? 0),
    reasoningTokens: totals.reasoningTokens + (u?.reasoningTokens ?? 0),
    totalCost: totals.totalCost + (u?.totalCost ?? 0),
    generationTimeMs: totals.generationTimeMs + (generationTimeMs ?? 0),
  };
}

function sampleEpochStream(
  dataset: DatasetService,
  epochs: number,
  range:
    | {
        readonly start?: number;
        readonly end?: number;
      }
    | undefined
): Stream<SampleEpoch, DatasetError> {
  const baseIndex = range?.start ?? 0;
  return dataset.stream(range).pipe(
    streamZipWithIndex,
    streamFlatMap(([sample, i]) =>
      streamFromIterable(
        Array.from({ length: epochs }, (_, epoch) => ({
          sample,
          epoch,
          sampleIndex: baseIndex + i,
        }))
      )
    )
  );
}

function evalWithProgress(
  sampleEpoch: SampleEpoch,
  evaluate: Effect<
    EvalOutcome,
    ModelError | SolverError,
    Solver | Scorer | ProgressReporter | CheckpointStore
  >
): Effect<
  EvalOutcome,
  ModelError | SolverError,
  Solver | Scorer | ProgressReporter | CheckpointStore
> {
  const { sample, epoch, sampleIndex } = sampleEpoch;
  return effectGen(function* () {
    const reporter = yield* ProgressReporter;
    yield* reporter.onSampleStart({
      type: "sample-start",
      sampleIndex,
      sampleId: sample.id,
      epoch,
    });
    try {
      return yield* evaluate;
    } finally {
      yield* reporter.onSampleEnd({
        type: "sample-end",
        sampleId: sample.id,
        epoch,
      });
    }
  });
}

function accumulateOutcome(
  acc: FoldAccumulator,
  item: EvalOutcome
): FoldAccumulator {
  acc.scores.push(item.sampleScore);
  acc.usage = addUsage(acc.usage, item.usage, item.generationTimeMs);
  acc.scorerUsage = addUsage(acc.scorerUsage, item.scorerUsage, undefined);
  return acc;
}

function finalizeRun(acc: FoldAccumulator): RunResult {
  return {
    metrics: aggregateScores(acc.scores),
    usage: acc.usage,
    scorerUsage: acc.scorerUsage,
    sampleScores: acc.scores,
  };
}

function applyReplayedUsage(
  outcome: EvalOutcome,
  replayed: ReplayedUsage | undefined
): EvalOutcome {
  if (replayed === undefined) {
    return outcome;
  }
  const u = outcome.usage;
  return {
    ...outcome,
    usage: {
      ...u,
      inputTokens: (u?.inputTokens ?? 0) + replayed.inputTokens,
      outputTokens: (u?.outputTokens ?? 0) + replayed.outputTokens,
      totalTokens: (u?.totalTokens ?? 0) + replayed.totalTokens,
      reasoningTokens: (u?.reasoningTokens ?? 0) + replayed.reasoningTokens,
      totalCost: (u?.totalCost ?? 0) + replayed.totalCost,
    },
    generationTimeMs:
      (outcome.generationTimeMs ?? 0) + replayed.generationTimeMs,
  };
}

interface EvaluateOneOpts {
  readonly sampleEpoch: SampleEpoch;
  readonly degradeSolverErrors: boolean;
}

function evaluateOne(
  opts: EvaluateOneOpts
): Effect<
  EvalOutcome,
  ModelError | SolverError,
  Solver | Scorer | ProgressReporter | CheckpointStore
> {
  const { sampleEpoch } = opts;
  const { sample, epoch } = sampleEpoch;
  const evaluation = effectGen(function* () {
    const solver = yield* Solver;
    const scorer = yield* Scorer;
    const state = yield* solver(initialTaskState(sample, epoch));
    const score = yield* scorer(state, sample.target);
    return {
      sampleScore: definedValues({
        sampleId: sample.id,
        epoch,
        score,
        messages: state.messages,
        responseItems: state.responseItems,
        requestBody: state.requestBody,
        metadata:
          score.metadata === undefined
            ? state.sample.metadata
            : { ...state.sample.metadata, ...score.metadata },
        input: sample.input,
        target: sample.target.text,
      }),
      usage: state.output?.usage,
      scorerUsage: score.usage,
      generationTimeMs: state.output?.generationTimeMs,
    } as const;
  }).pipe(
    catchTags({
      ModelError: (modelErr) => {
        if (isSystemicModelError(modelErr)) {
          return effectFail(modelErr);
        }
        if (isRetryableModelError(modelErr)) {
          return effectSucceed(
            errorOutcome({
              sample,
              epoch,
              value: ScoreValue.Skipped,
              explanation: `Model error (skipped): ${modelErr.message}`,
            })
          );
        }
        return effectSucceed(
          errorOutcome({
            sample,
            epoch,
            value: ScoreValue.Incorrect,
            explanation: `Model error: ${modelErr.message}`,
          })
        );
      },
      SolverError: (solverErr) =>
        opts.degradeSolverErrors
          ? effectSucceed(
              errorOutcome({
                sample,
                epoch,
                value: ScoreValue.Incorrect,
                explanation: `Solver error: ${solverErr.message}`,
              })
            )
          : effectFail(solverErr),
    })
  );
  return evaluation.pipe(
    effectFlatMap((outcome) =>
      resolveCollectedGenerations.pipe(
        effectMap((resolved) => {
          const withUsage = applyReplayedUsage(outcome, resolved.replayedUsage);
          return resolved.ids.length > 0
            ? {
                ...withUsage,
                sampleScore: {
                  ...withUsage.sampleScore,
                  generationIds: [...new Set(resolved.ids)],
                },
              }
            : withUsage;
        })
      )
    ),
    withCurrentSampleId(sample.id),
    withCurrentEpoch(epoch),
    withFreshGenerationIds
  );
}

interface ErrorOutcomeOpts {
  readonly sample: Sample;
  readonly epoch: number;
  readonly value: ScoreValue;
  readonly explanation: string;
}

function errorOutcome(opts: ErrorOutcomeOpts): EvalOutcome {
  const { sample, epoch, value, explanation } = opts;
  const score: Score = {
    value,
    answer: null,
    explanation,
  };
  return {
    sampleScore: {
      sampleId: sample.id,
      epoch,
      score,
      messages: [],
      ...definedValues({
        metadata: sample.metadata,
      }),
      input: sample.input,
      target: sample.target.text,
    },
  };
}

const ZERO_USAGE: UsageTotals = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  reasoningTokens: 0,
  totalCost: 0,
  generationTimeMs: 0,
};

export function runBenchmark(
  config: RunConfig
): Effect<
  RunResult,
  ModelError | SolverError | DatasetError,
  Dataset | Solver | Scorer | ProgressReporter | CheckpointStore
> {
  return Dataset.pipe(
    effectFlatMap((dataset) => {
      const sampleEpochs = sampleEpochStream(
        dataset,
        config.epochs,
        config.range
      );
      const initialAcc: FoldAccumulator = {
        scores: [],
        usage: { ...ZERO_USAGE },
        scorerUsage: { ...ZERO_USAGE },
      };
      return sampleEpochs.pipe(
        streamMapEffect(
          (se) =>
            evalWithProgress(
              se,
              evaluateOne({
                sampleEpoch: se,
                degradeSolverErrors: config.degradeSolverErrors ?? false,
              }).pipe(
                annotateLogs({
                  sample_id: se.sample.id,
                  epoch: se.epoch,
                }),
                withLogSpan("sample")
              )
            ),
          { concurrency: config.maxConcurrency }
        ),
        streamRunFoldEffect(
          () => initialAcc,
          (acc, item) =>
            effectGen(function* () {
              const updated = accumulateOutcome(acc, item);
              const reporter = yield* ProgressReporter;
              yield* reporter.onSampleComplete(updated.scores.length);
              return updated;
            })
        ),
        effectMap(finalizeRun)
      );
    }),
    annotateLogs(config.logAnnotations ?? {})
  );
}
