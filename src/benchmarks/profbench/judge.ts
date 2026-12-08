import { currentTimeMillis } from "effect/Clock";
import type { Effect } from "effect/Effect";
import { fail, gen, mapError, succeed, timeoutOrElse } from "effect/Effect";
import { identity } from "effect/Function";
import { HttpClient } from "effect/http";
import type { Layer } from "effect/Layer";
import { effect as layerEffect } from "effect/Layer";
import * as Result from "effect/Result";

import type { ModelMessage, Score } from "../../harness/core";
import {
  MessageRole,
  ModelError,
  ScoreValue,
  SolverError,
} from "../../harness/core";
import type { RunResult } from "../../harness/run";
import type { ScorerService } from "../../harness/scorer";
import type { SolverService } from "../../harness/solver";
import { Solver, generate } from "../../harness/solver";
import { definedValues, isRecord } from "../../internal/guards";
import { parseSchema, z } from "../../internal/zod";
import type {
  DecisionNoulAnswer,
  DecisionsError,
  DecisionsTarget,
  DecisionsUsage,
} from "../../judge/decisions";
import { decisionNoul } from "../../judge/decisions";
import type { RetryConfig } from "../../runtime/retry";
import { rateLimitRetrySchedule, retrySalted } from "../../runtime/retry";
import type { ProfbenchJudgeBenchmarkConfig } from "../benchmark-config";
import { inferenceOverrideFrom } from "../benchmark-config";
import { PROFBENCH_JUDGE_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type {
  Benchmark,
  BenchmarkPrimaryScore,
  BenchmarkRunInput,
} from "../types";
import {
  PROFBENCH_RESPONSE_MODELS,
  makeProfbenchJudgeDatasetLayer,
  parseScoreExplanations,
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

const VerdictSchema = z.object({ met: z.boolean() });

export const PROFBENCH_VERDICT_SCHEMA_NAME = "profbench_verdict";

export const PROFBENCH_VERDICT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: { met: { type: "boolean" } },
  required: ["met"],
  additionalProperties: false,
};

export const PROFBENCH_VERDICT_TEXT_FORMAT = {
  format: {
    type: "json_schema",
    name: PROFBENCH_VERDICT_SCHEMA_NAME,
    strict: true,
    schema: PROFBENCH_VERDICT_JSON_SCHEMA,
  },
} as const;

export function parseJudgeVerdict(
  completion: string
): Result.Result<boolean, string> {
  const json = Result.try(() => JSON.parse(completion) as unknown);
  if (Result.isFailure(json)) {
    return Result.fail("verdict is not JSON");
  }
  const verdict = parseSchema(VerdictSchema, json.success);
  return Result.isFailure(verdict)
    ? Result.fail("verdict has no boolean met field")
    : Result.succeed(verdict.success.met);
}

const DECISIONS_MET_THRESHOLD = 0.5;

const DecisionsMetadataSchema = z.object({
  decisionsInstructions: z.string(),
});

function toModelError(error: DecisionsError): ModelError {
  return new ModelError(
    definedValues({ status: error.status, message: error.message })
  );
}

export function decisionsCompletion(answer: DecisionNoulAnswer): string {
  return answer.kind === "noul"
    ? JSON.stringify({
        met: answer.probability >= DECISIONS_MET_THRESHOLD,
        probability: answer.probability,
      })
    : JSON.stringify({ refusal: true });
}

export interface DecisionsJudgeResult {
  readonly answer: DecisionNoulAnswer;
  readonly usage: DecisionsUsage;
  readonly latencyMs?: number;
}

function decisionsUsage(usage: DecisionsUsage, latencyMs: number | undefined) {
  return definedValues({
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.inputTokens + usage.outputTokens,
    totalCost: usage.totalCost,
    generationTimeMs: latencyMs,
  });
}

function timed<A, E, R>(
  effect: Effect<A, E, R>
): Effect<A & { readonly latencyMs: number }, E, R> {
  return gen(function* () {
    const startedAt = yield* currentTimeMillis;
    const result = yield* effect;
    const latencyMs = (yield* currentTimeMillis) - startedAt;
    return { ...result, latencyMs };
  });
}

export function decisionsJudgeSolver(
  ask: (
    state: string,
    instructions: string
  ) => Effect<DecisionsJudgeResult, ModelError>
): SolverService {
  return (state) =>
    gen(function* () {
      const metadata = parseSchema(
        DecisionsMetadataSchema,
        state.sample.metadata
      );
      if (Result.isFailure(metadata)) {
        return yield* fail(
          new SolverError({ message: "sample has no decisions instructions" })
        );
      }
      const result = yield* ask(
        state.sample.input,
        metadata.success.decisionsInstructions
      );
      const completion = decisionsCompletion(result.answer);
      const message: ModelMessage = {
        role: MessageRole.Assistant,
        content: completion,
      };
      return {
        ...state,
        output: {
          completion,
          message,
          usage: decisionsUsage(result.usage, result.latencyMs),
        },
        messages: [...state.messages, message],
        completed: true,
      };
    });
}

function makeDecisionsSolverLayer(
  model: string,
  target: DecisionsTarget,
  options: {
    readonly timeoutMs?: number;
    readonly retry?: RetryConfig;
  }
): Layer<Solver, never, HttpClient.HttpClient> {
  const { timeoutMs } = options;
  return layerEffect(Solver)(
    gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return Solver.of(
        decisionsJudgeSolver((state, instructions) =>
          retrySalted(
            timed(
              decisionNoul(client, target, model, state, {
                type: "noul",
                instructions,
              })
            ).pipe(
              mapError(toModelError),
              timeoutMs === undefined || timeoutMs <= 0
                ? identity
                : timeoutOrElse({
                    duration: `${timeoutMs} millis`,
                    orElse: () =>
                      fail(
                        new ModelError({
                          status: 504,
                          message: `decisions request exceeded ${timeoutMs}ms`,
                        })
                      ),
                  })
            ),
            rateLimitRetrySchedule(options.retry ?? {})
          )
        )
      );
    })
  );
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
  const verdict = parseJudgeVerdict(completion);
  if (Result.isFailure(verdict)) {
    return succeed(
      skipped(`judge returned no valid verdict: ${verdict.failure}`)
    );
  }
  const judgeLabel = verdict.success;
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

const toRating = (e: ScoreExplanation): JudgeRating => ({
  pred: e.judgeLabel,
  human: e.humanLabel,
});

export function profbenchJudgeMetrics(
  result: RunResult
): Record<string, { readonly value: number }> {
  const all = parseScoreExplanations(result, ScoreExplanationSchema);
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
      config.graderPrompt,
      config.solver
    ),
  scorer: profbenchJudgeScorer,
  runLevelScores: (result) => [
    { name: "profbench_judge", metrics: profbenchJudgeMetrics(result) },
  ],
  makeSolverLayer: (config, input: BenchmarkRunInput) =>
    config.solver === "decisions"
      ? makeDecisionsSolverLayer(
          config.model,
          definedValues({ apiKey: input.apiKey, baseUrl: input.baseUrl }),
          definedValues({
            timeoutMs: config.timeoutMs,
            retry: input.modelRetry,
          })
        )
      : undefined,
  makeSolver: (model, config) => {
    const inference = inferenceOverrideFrom(config);
    const callerText = inference.extraBody?.["text"];
    return generate(model, {
      temperature: PROFBENCH_JUDGE_META.temperature,
      ...definedValues(inference),
      ...definedValues({ endpointId: config.endpointId }),
      extraBody: {
        ...inference.extraBody,
        text: {
          ...(isRecord(callerText) ? callerText : {}),
          ...PROFBENCH_VERDICT_TEXT_FORMAT,
        },
      },
    });
  },
});

export const PROFBENCH_JUDGE_BENCHMARK: Benchmark = {
  ...PROFBENCH_JUDGE_SINGLE_TURN_BENCHMARK,
  primaryScore: profbenchJudgePrimaryScore,
};
