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

import type { ModelError, Score } from "../../harness/core";
import { ScoreValue } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import { Scorer } from "../../harness/scorer";
import type { ScorerService } from "../../harness/scorer";
import { generate } from "../../harness/solver";
import { definedValues } from "../../internal/guards";
import { parseSchema, z } from "../../internal/zod";
import { judgeCall } from "../../judge/judge";
import type { JudgeConfig } from "../../judge/judge";
import type { ResponsesService } from "../../providers/responses-client";
import {
  Responses,
  makeResponsesLayer,
} from "../../providers/responses-client";
import { withAuxiliaryUsage } from "../../runtime/generation-ids";
import { withCallCacheSalt } from "../../runtime/response-cache";
import type { ProfbenchBenchmarkConfig } from "../benchmark-config";
import { inferenceOverrideFrom } from "../benchmark-config";
import { PROFBENCH_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type { Benchmark, BenchmarkPrimaryScore } from "../types";
import type { ProfbenchCriterion, ProfbenchGraderPrompt } from "./dataset";
import {
  ProfbenchCriterionSchema,
  buildJudgePrompt,
  makeProfbenchDatasetLayer,
} from "./dataset";
import { parseJudgeLabel } from "./judge";
import { mean } from "./metrics";

const GRADER_CONCURRENCY = 8;
const GRADER_TIMEOUT_MS = 600_000;
const HIGH_EFFORT_DOMAINS: ReadonlySet<string> = new Set([
  "Physics PhD",
  "Chemistry PhD",
]);

const SampleMetadataSchema = z.object({
  taskId: z.string(),
  domain: z.string(),
  rubric: z.array(ProfbenchCriterionSchema).min(1),
});

const ScoreExplanationSchema = z.object({
  score: z.number(),
  taskId: z.string(),
  domain: z.string(),
  typeCounts: z.record(
    z.string(),
    z.object({ met: z.number(), total: z.number() })
  ),
});

type ScoreExplanation = z.infer<typeof ScoreExplanationSchema>;

export interface CriterionGrade {
  readonly criterion: ProfbenchCriterion;
  readonly met: boolean;
}

export function weightedScore(grades: readonly CriterionGrade[]): number {
  const max = grades.reduce((sum, g) => sum + g.criterion.weight, 0);
  const achieved = grades
    .filter((g) => g.met)
    .reduce((sum, g) => sum + g.criterion.weight, 0);
  return achieved / max;
}

export function graderEffort(
  domain: string,
  criterion: ProfbenchCriterion
): "high" | "low" {
  return HIGH_EFFORT_DOMAINS.has(domain) || criterion.types.includes("Style")
    ? "high"
    : "low";
}

function skipped(explanation: string): Score {
  return { value: ScoreValue.Skipped, answer: null, explanation };
}

function gradeCriterion(
  responses: ResponsesService,
  judge: JudgeConfig,
  response: string,
  criterion: ProfbenchCriterion,
  index: number,
  graderPrompt: ProfbenchGraderPrompt
): Effect<boolean, ModelError> {
  return withCallCacheSalt(
    `profbench-criterion-${index}`,
    withAuxiliaryUsage(
      judgeCall(responses, judge, {
        userInput: buildJudgePrompt(
          response,
          criterion.description,
          undefined,
          graderPrompt
        ),
        schemaName: "profbench_criterion",
        parseVerdict: (text) => Result.succeed(parseJudgeLabel(text)),
      }).pipe(map((r) => r.verdict))
    )
  );
}

export function profbenchScorer(
  responses: ResponsesService,
  judge: Omit<JudgeConfig, "reasoningEffort">,
  graderPrompt: ProfbenchGraderPrompt = "upstream"
): ScorerService {
  return (state) =>
    gen(function* () {
      const metadata = parseSchema(SampleMetadataSchema, state.sample.metadata);
      if (Result.isFailure(metadata)) {
        return skipped("invalid profbench sample metadata");
      }
      const completion = state.output?.completion;
      if (!state.completed || completion === undefined || completion === "") {
        return skipped("model produced no response");
      }
      const { rubric, taskId, domain } = metadata.success;
      const graded = yield* effectResult(
        forEach(
          rubric.entries(),
          ([index, criterion]) =>
            gradeCriterion(
              responses,
              { ...judge, reasoningEffort: graderEffort(domain, criterion) },
              completion,
              criterion,
              index,
              graderPrompt
            ).pipe(map((met): CriterionGrade => ({ criterion, met }))),
          { concurrency: GRADER_CONCURRENCY }
        )
      );
      if (Result.isFailure(graded)) {
        return skipped(`grading failed: ${graded.failure.message}`);
      }
      const typeCounts: Record<string, { met: number; total: number }> = {};
      for (const g of graded.success) {
        for (const type of g.criterion.types) {
          const counts = (typeCounts[type] ??= { met: 0, total: 0 });
          counts.total++;
          counts.met += Number(g.met);
        }
      }
      const score = weightedScore(graded.success);
      const explanation: ScoreExplanation & { readonly grades: unknown[] } = {
        score,
        taskId,
        domain,
        typeCounts,
        grades: graded.success.map((g) => ({
          criterion: g.criterion.description,
          weight: g.criterion.weight,
          met: g.met,
        })),
      };
      return {
        value: score >= 0.5 ? ScoreValue.Correct : ScoreValue.Incorrect,
        answer: score.toFixed(4),
        explanation: JSON.stringify(explanation),
      };
    });
}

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

function domainScores(all: readonly ScoreExplanation[]): Map<string, number> {
  const byTask = new Map<string, { domain: string; scores: number[] }>();
  for (const e of all) {
    const entry = byTask.get(e.taskId) ?? { domain: e.domain, scores: [] };
    entry.scores.push(e.score);
    byTask.set(e.taskId, entry);
  }
  const byDomain = new Map<string, number[]>();
  for (const { domain, scores } of byTask.values()) {
    byDomain.set(domain, [...(byDomain.get(domain) ?? []), mean(scores)]);
  }
  return new Map([...byDomain].map(([d, scores]) => [d, mean(scores)]));
}

export function profbenchMetrics(
  result: RunResult
): Record<string, { readonly value: number }> {
  const all = explanations(result);
  const metrics: Record<string, { readonly value: number }> = {};
  if (all.length === 0) {
    return metrics;
  }
  const domains = domainScores(all);
  metrics["overall"] = { value: mean([...domains.values()]) };
  metrics["overall:n_samples"] = { value: all.length };
  for (const [domain, score] of domains) {
    metrics[`domain:${domain}`] = { value: score };
  }
  const types = new Map<string, { met: number; total: number }>();
  for (const e of all) {
    for (const [type, c] of Object.entries(e.typeCounts)) {
      const t = types.get(type) ?? { met: 0, total: 0 };
      types.set(type, { met: t.met + c.met, total: t.total + c.total });
    }
  }
  for (const [type, { met, total }] of types) {
    metrics[`type:${type}`] = { value: met / total };
  }
  return metrics;
}

function profbenchPrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  const metrics = profbenchMetrics(result);
  const overall = metrics["overall"];
  const n = metrics["overall:n_samples"];
  return overall === undefined || n === undefined
    ? undefined
    : { value: overall.value, weight: n.value };
}

function makeProfbenchScorerLayer(
  config: ProfbenchBenchmarkConfig,
  input: {
    readonly apiKey: string;
    readonly baseUrl?: string;
    readonly sessionId?: string;
    readonly traceHeaders?: Readonly<Record<string, string>>;
  }
): Layer<Scorer> {
  const judge = {
    judgeModel: config.graderModel,
    temperature: PROFBENCH_META.temperature,
    timeoutMs: GRADER_TIMEOUT_MS,
  };
  return layerEffect(Scorer)(
    gen(function* () {
      const responses = yield* Responses;
      return Scorer.of(profbenchScorer(responses, judge, config.graderPrompt));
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

const PROFBENCH_SINGLE_TURN_BENCHMARK = defineSingleTurnBenchmark({
  id: "profbench",
  temperature: PROFBENCH_META.temperature,
  defaultEpochs: PROFBENCH_META.defaultEpochs,
  isConfig: (config): config is ProfbenchBenchmarkConfig =>
    config.benchmarkId === "profbench",
  makeDatasetLayer: makeProfbenchDatasetLayer,
  scorer: () => succeed(skipped("profbench requires the grader scorer layer")),
  makeScorerLayer: makeProfbenchScorerLayer,
  runLevelScores: (result) => [
    { name: "profbench", metrics: profbenchMetrics(result) },
  ],
  makeSolver: (model, config) =>
    generate(model, {
      temperature: PROFBENCH_META.temperature,
      ...definedValues(inferenceOverrideFrom(config)),
      ...definedValues({ endpointId: config.endpointId }),
    }),
});

export const PROFBENCH_BENCHMARK: Benchmark = {
  ...PROFBENCH_SINGLE_TURN_BENCHMARK,
  primaryScore: profbenchPrimaryScore,
};
