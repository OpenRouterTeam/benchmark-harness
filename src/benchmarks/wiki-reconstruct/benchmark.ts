import type { Effect } from "effect/Effect";
import { map as effectMap, succeed } from "effect/Effect";
import * as Result from "effect/Result";

import type { Score, Target, TaskState } from "../../harness/core";
import { ScoreValue } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import type { SolverService } from "../../harness/solver";
import { parseSchema, z } from "../../internal/zod";
import type { ResponsesService } from "../../providers/responses-client";
import { WIKI_RECONSTRUCT_META } from "../benchmark-meta";
import { makeSearchBenchmarkLayer } from "../search/core/benchmark";
import { BENCHMARK_LEAK_EXCLUDED_DOMAINS } from "../search/core/blocklist";
import type { SearchSolverOptions } from "../search/core/solver";
import type { Benchmark, BenchmarkPrimaryScore } from "../types";
import { leakedUrls, mergeExcludedDomains, retrievedUrls } from "./blocklist";
import { makeWikiReconstructDatasetLayer, WikiTargetSchema } from "./dataset";
import { extractHtmlDocument, extractPage } from "./extract";
import { WIKI_RECONSTRUCT_INSTRUCTIONS } from "./prompts";
import { makeProxiedSearchSolver } from "./proxy";
import type { WikiReconstructGrade } from "./score";
import {
  gradePage,
  WIKI_RECONSTRUCT_METRIC_NAMES,
  WikiReconstructGradeSchema,
} from "./score";

export const WIKI_RECONSTRUCT_BENCHMARK_ID = WIKI_RECONSTRUCT_META.id;

const WIKI_RECONSTRUCT_TEMPERATURE = 0;

export const WIKI_RECONSTRUCT_PASS_THRESHOLD = 0.5;

const GRADE_METADATA_KEY = "wiki_reconstruct_grade" as const;

const TrajectoryGradeSchema = z.object({
  kind: z.literal("wiki_reconstruct_grade"),
  grade: WikiReconstructGradeSchema,
});

export function gradeCompletion(
  completion: string,
  targetText: string,
  responseItems: readonly unknown[] = []
): Result.Result<WikiReconstructGrade, string> {
  const target = Result.try((): unknown => JSON.parse(targetText));
  if (Result.isFailure(target)) {
    return Result.fail("reference target is not valid JSON");
  }
  const parsed = parseSchema(WikiTargetSchema, target.success);
  if (Result.isFailure(parsed)) {
    return Result.fail(
      `reference target failed validation: ${parsed.failure.message}`
    );
  }
  const reference = extractPage(parsed.success.html, parsed.success.title);
  const candidate = extractPage(extractHtmlDocument(completion));
  const retrieved = retrievedUrls(responseItems);
  return Result.succeed(
    gradePage({
      candidate,
      reference,
      leakedUrls: leakedUrls(completion),
      retrievalLeakedUrls: leakedUrls(retrieved.join("\n")),
      retrievedUrlCount: retrieved.length,
      referenceRevisionId: parsed.success.revisionId,
    })
  );
}

export function withWikipediaExcluded(
  options: SearchSolverOptions
): SearchSolverOptions {
  return {
    ...options,
    lane: {
      ...options.lane,
      excludedDomains: [
        ...mergeExcludedDomains(
          options.lane.excludedDomains,
          BENCHMARK_LEAK_EXCLUDED_DOMAINS
        ),
      ],
    },
  };
}

export function makeWikiReconstructSolver(
  responses: ResponsesService,
  options: SearchSolverOptions
): SolverService {
  const excluded = withWikipediaExcluded(options);
  const solve = makeProxiedSearchSolver(
    responses,
    excluded,
    excluded.lane.excludedDomains ?? []
  );
  return (state) =>
    solve(state).pipe(
      effectMap((solved) => {
        const graded = gradeCompletion(
          solved.output?.completion ?? "",
          solved.sample.target.text,
          solved.responseItems ?? []
        );
        return {
          ...solved,
          sample: {
            ...solved.sample,
            metadata: {
              ...solved.sample.metadata,
              [GRADE_METADATA_KEY]: Result.isSuccess(graded)
                ? graded.success
                : null,
            },
          },
        };
      })
    );
}

export function wikiReconstructScorer(
  state: TaskState,
  _target: Target
): Effect<Score, never> {
  return succeed(scoreFromMetadata(state));
}

function scoreFromMetadata(state: TaskState): Score {
  const parsed = parseSchema(
    WikiReconstructGradeSchema,
    state.sample.metadata?.[GRADE_METADATA_KEY]
  );
  if (Result.isFailure(parsed)) {
    return {
      value: ScoreValue.Incorrect,
      answer: state.output?.completion ?? null,
      explanation: "grade_missing",
    };
  }
  const grade = parsed.success;
  return {
    value:
      grade.overall >= WIKI_RECONSTRUCT_PASS_THRESHOLD
        ? ScoreValue.Correct
        : ScoreValue.Incorrect,
    answer: state.output?.completion ?? null,
    explanation: `overall=${grade.overall.toFixed(4)} output_leak=${String(grade.wikipediaLeak)} retrieval_leak=${String(grade.retrievalLeak)}`,
    trajectory: {
      kind: "judge_runs",
      runs: [{ kind: "wiki_reconstruct_grade", grade }],
    },
  };
}

function gradesOf(result: RunResult): readonly WikiReconstructGrade[] {
  return result.sampleScores.flatMap((sample) => {
    const trajectory = sample.score.trajectory;
    if (trajectory?.kind !== "judge_runs") {
      return [];
    }
    const parsed = parseSchema(TrajectoryGradeSchema, trajectory.runs[0]);
    return Result.isSuccess(parsed) ? [parsed.success.grade] : [];
  });
}

export function wikiReconstructRunLevelScores(result: RunResult): readonly {
  name: string;
  metrics: Readonly<Record<string, { value: number }>>;
}[] {
  const total = result.sampleScores.length;
  if (total === 0) {
    return [];
  }
  const grades = gradesOf(result);
  const mean = (pick: (grade: WikiReconstructGrade) => number): number =>
    grades.reduce((sum, grade) => sum + pick(grade), 0) / total;
  return [
    {
      name: "wiki_reconstruct",
      metrics: {
        overall: { value: mean((grade) => grade.overall) },
        wikipedia_leak_rate: {
          value: mean((grade) => (grade.wikipediaLeak ? 1 : 0)),
        },
        retrieval_leak_rate: {
          value: mean((grade) => (grade.retrievalLeak ? 1 : 0)),
        },
        retrieved_url_count: {
          value: mean((grade) => grade.retrievedUrlCount),
        },
        graded_rate: { value: grades.length / total },
        ...Object.fromEntries(
          WIKI_RECONSTRUCT_METRIC_NAMES.map((name) => [
            name,
            { value: mean((grade) => grade.metrics[name]) },
          ])
        ),
      },
    },
  ];
}

export function wikiReconstructPrimaryScore(
  result: RunResult
): BenchmarkPrimaryScore | undefined {
  const metrics = wikiReconstructRunLevelScores(result)[0]?.metrics;
  return metrics === undefined
    ? undefined
    : {
        value: metrics["overall"]?.value ?? 0,
        weight: result.sampleScores.length,
      };
}

export const WIKI_RECONSTRUCT_BENCHMARK: Benchmark = {
  id: WIKI_RECONSTRUCT_BENCHMARK_ID,
  makeDatasetLayer: makeWikiReconstructDatasetLayer,
  temperature: WIKI_RECONSTRUCT_TEMPERATURE,
  defaultEpochs: WIKI_RECONSTRUCT_META.defaultEpochs,
  makeLayer: (input) =>
    makeSearchBenchmarkLayer(input, {
      benchmarkId: WIKI_RECONSTRUCT_BENCHMARK_ID,
      instructions: WIKI_RECONSTRUCT_INSTRUCTIONS,
      temperature: WIKI_RECONSTRUCT_TEMPERATURE,
      makeDatasetLayer: makeWikiReconstructDatasetLayer,
      makeSolver: makeWikiReconstructSolver,
      scorer: wikiReconstructScorer,
    }),
  runLevelScores: wikiReconstructRunLevelScores,
  primaryScore: wikiReconstructPrimaryScore,
};
