import type { Effect } from "effect/Effect";
import { gen, succeed } from "effect/Effect";
import type { HttpClient } from "effect/http";
import type { Layer } from "effect/Layer";
import {
  effect,
  mergeAll,
  provide,
  succeed as layerSucceed,
} from "effect/Layer";
import * as Result from "effect/Result";

import type { Score, Target, TaskState } from "../../../harness/core";
import { ScoreValue } from "../../../harness/core";
import type { RunResult } from "../../../harness/run";
import { Scorer } from "../../../harness/scorer";
import { Solver } from "../../../harness/solver";
import { definedValues } from "../../../internal/guards";
import { layerFail } from "../../../internal/layer";
import { parseSchema } from "../../../internal/zod";
import {
  makeResponsesLayer,
  Responses,
} from "../../../providers/responses-client";
import type { ClaimcheckBenchmarkConfig } from "../../benchmark-config";
import { CLAIMCHECK_META } from "../../benchmark-meta";
import type { Benchmark, BenchmarkRunInput } from "../../types";
import { searchSolverOptionsFromConfig } from "../core/benchmark";
import { searchSolver } from "../core/solver";
import {
  CLAIMCHECK_TASK_METADATA_KEY,
  makeClaimcheckDatasetLayer,
} from "./dataset";
import type { ClaimGrade } from "./grader";
import {
  DEFAULT_MAX_QUOTE_CHARS,
  fetchedPagesFromItems,
  gradeClaims,
} from "./grader";
import { ClaimTaskSchema } from "./task";

export const CLAIMCHECK_BENCHMARK_ID = CLAIMCHECK_META.id;

const CLAIMCHECK_TEMPERATURE = 0;

export const CLAIMCHECK_INSTRUCTIONS = `Research the task with the provided tools. Every claim must be backed by a page you opened with the web fetch tool; search result snippets do not count.

## Response Format
Reply with only one JSON object, no prose:
{"items":[{"entity":"<name of the thing>","claims":[{"field":"<one of the requested field names>","value":<string, number or boolean>,"url":"<URL you fetched>","quote":"<exact text copied from that page that states this value for this entity>"}]}]}

Rules:
- Give at most one claim per field per item.
- Copy each quote verbatim from the fetched page, at most ${DEFAULT_MAX_QUOTE_CHARS} characters, and include the entity name in the quote when the page states it near the value.
- Use numbers without units for number fields and YYYY-MM-DD for date fields.
- Leave out a field you could not verify instead of guessing.`;

export function claimcheckPrompt(state: TaskState): string {
  const parsed = parseSchema(
    ClaimTaskSchema,
    state.sample.metadata?.[CLAIMCHECK_TASK_METADATA_KEY]
  );
  if (Result.isFailure(parsed)) {
    return state.sample.input;
  }
  const task = parsed.success;
  const fields = task.fields
    .map((f) => `- ${f.name} (${f.type}${f.required ? ", required" : ""})`)
    .join("\n");
  return `${task.question}\n\nReturn ${task.items} item(s). Fields:\n${fields}`;
}

export function makeClaimcheckScorer(maxQuoteChars: number) {
  return (state: TaskState, _target: Target): Effect<Score, never> => {
    const parsed = parseSchema(
      ClaimTaskSchema,
      state.sample.metadata?.[CLAIMCHECK_TASK_METADATA_KEY]
    );
    const answer = state.output?.completion ?? null;
    if (Result.isFailure(parsed)) {
      return succeed({
        value: ScoreValue.Incorrect,
        answer,
        explanation: "sample has no valid claimcheck task",
      });
    }
    const grade = gradeClaims({
      task: parsed.success,
      answerText: answer ?? "",
      pages: fetchedPagesFromItems(state.responseItems ?? []),
      maxQuoteChars,
    });
    return succeed({
      value: grade.score === 1 ? ScoreValue.Correct : ScoreValue.Incorrect,
      answer,
      explanation: `score=${grade.score.toFixed(3)} precision=${grade.precision.toFixed(3)} recall=${grade.recall.toFixed(3)} supported=${grade.supportedClaims}/${grade.countedClaims} required=${grade.requiredFound}/${grade.requiredTotal} domains=${grade.distinctDomains}`,
      trajectory: { kind: "judge_runs", runs: [grade] } as const,
    });
  };
}

function isGrade(value: unknown): value is ClaimGrade {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { kind?: unknown }).kind === "claimcheck_grade"
  );
}

export function claimcheckRunLevelScores(result: RunResult): readonly {
  name: string;
  metrics: Readonly<Record<string, { value: number }>>;
}[] {
  const grades = result.sampleScores.flatMap((sampleScore) => {
    const trajectory = sampleScore.score.trajectory;
    return trajectory?.kind === "judge_runs"
      ? trajectory.runs.filter(isGrade)
      : [];
  });
  if (grades.length === 0) {
    return [];
  }
  const mean = (pick: (grade: ClaimGrade) => number): { value: number } => ({
    value: grades.reduce((sum, grade) => sum + pick(grade), 0) / grades.length,
  });
  return [
    {
      name: "claimcheck",
      metrics: {
        score: mean((g) => g.score),
        precision: mean((g) => g.precision),
        recall: mean((g) => g.recall),
        parsed: mean((g) => (g.parsed ? 1 : 0)),
        domain_floor_met: mean((g) => (g.domainFloorMet ? 1 : 0)),
        distinct_domains: mean((g) => g.distinctDomains),
        samples_graded: { value: grades.length },
      },
    },
  ];
}

function isClaimcheckConfig<T extends { readonly benchmarkId: string }>(
  config: T
): config is T & ClaimcheckBenchmarkConfig {
  return config.benchmarkId === CLAIMCHECK_BENCHMARK_ID;
}

function makeClaimcheckLayer(
  input: BenchmarkRunInput
): Layer<
  import("../../../harness/dataset").Dataset | Solver | Scorer,
  Error,
  HttpClient.HttpClient
> {
  const config = input.benchmarkConfig;
  if (!isClaimcheckConfig(config)) {
    return layerFail(
      new Error(
        `${CLAIMCHECK_BENCHMARK_ID} received mismatched benchmarkConfig`
      )
    );
  }
  const responsesLayer = makeResponsesLayer(
    definedValues({
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      sessionId: input.sessionId,
      traceHeaders: input.traceHeaders,
    })
  );
  const options = searchSolverOptionsFromConfig(
    definedValues({
      config,
      instructions: CLAIMCHECK_INSTRUCTIONS,
      temperature: CLAIMCHECK_TEMPERATURE,
      retry: input.modelRetry,
      maxOutputTokensCeiling: input.maxOutputTokensCeiling,
    })
  );
  const solverLayer = effect(Solver)(
    gen(function* () {
      const responses = yield* Responses;
      const solve = searchSolver(responses, options);
      return Solver.of((state) =>
        solve({
          ...state,
          sample: { ...state.sample, input: claimcheckPrompt(state) },
        })
      );
    })
  );
  return mergeAll(
    makeClaimcheckDatasetLayer(config.tasksPath),
    solverLayer.pipe(provide(responsesLayer)),
    layerSucceed(Scorer, Scorer.of(makeClaimcheckScorer(config.maxQuoteChars)))
  );
}

export const CLAIMCHECK_BENCHMARK: Benchmark = {
  id: CLAIMCHECK_BENCHMARK_ID,
  makeDatasetLayer: () =>
    makeClaimcheckDatasetLayer(process.env["CLAIMCHECK_TASKS_PATH"]),
  makeDatasetLayerForConfig: (config) =>
    makeClaimcheckDatasetLayer(
      isClaimcheckConfig(config)
        ? config.tasksPath
        : process.env["CLAIMCHECK_TASKS_PATH"]
    ),
  temperature: CLAIMCHECK_TEMPERATURE,
  defaultEpochs: CLAIMCHECK_META.defaultEpochs,
  makeLayer: makeClaimcheckLayer,
  runLevelScores: claimcheckRunLevelScores,
};
