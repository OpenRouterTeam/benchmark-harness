import type { Effect } from "effect/Effect";
import {
  flatMap as effectFlatMap,
  map as effectMap,
  promise,
  succeed,
} from "effect/Effect";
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
import type { WikiTarget } from "./dataset";
import { makeWikiReconstructDatasetLayer, WikiTargetSchema } from "./dataset";
import { extractHtmlDocument, extractPage } from "./extract";
import { WIKI_RECONSTRUCT_INSTRUCTIONS } from "./prompts";
import { makeProxiedSearchSolver } from "./proxy";
import { renderPage, stripStyles } from "./render";
import type { WikiReconstructGrade } from "./score";
import {
  SCORE_GROUP_NAMES,
  gradePage,
  WIKI_RECONSTRUCT_METRIC_NAMES,
  WikiReconstructGradeSchema,
} from "./score";
import type { StyledPair } from "./visual";

export const WIKI_RECONSTRUCT_BENCHMARK_ID = WIKI_RECONSTRUCT_META.id;

const WIKI_RECONSTRUCT_TEMPERATURE = 0;

export const WIKI_RECONSTRUCT_PASS_THRESHOLD = 0.5;

const GRADE_METADATA_KEY = "wiki_reconstruct_grade" as const;

const TrajectoryGradeSchema = z.object({
  kind: z.literal("wiki_reconstruct_grade"),
  grade: WikiReconstructGradeSchema,
});

export interface RenderedPair {
  readonly candidate: StyledPair;
  readonly reference: StyledPair;
}

function parseTarget(targetText: string): Result.Result<WikiTarget, string> {
  const target = Result.try((): unknown => JSON.parse(targetText));
  if (Result.isFailure(target)) {
    return Result.fail("reference target is not valid JSON");
  }
  const parsed = parseSchema(WikiTargetSchema, target.success);
  return Result.isFailure(parsed)
    ? Result.fail(
        `reference target failed validation: ${parsed.failure.message}`
      )
    : Result.succeed(parsed.success);
}

async function renderStyledPair(html: string): Promise<StyledPair | undefined> {
  const [styled, plain] = await Promise.all([
    renderPage(html),
    renderPage(stripStyles(html)),
  ]);
  return Result.isSuccess(styled) && Result.isSuccess(plain)
    ? { styled: styled.success, plain: plain.success }
    : undefined;
}

export async function renderPair(
  completion: string,
  targetText: string
): Promise<RenderedPair | undefined> {
  const parsed = parseTarget(targetText);
  if (Result.isFailure(parsed) || parsed.success.styledHtml === undefined) {
    return undefined;
  }
  const [candidate, reference] = await Promise.all([
    renderStyledPair(extractHtmlDocument(completion)),
    renderStyledPair(parsed.success.styledHtml),
  ]);
  return candidate === undefined || reference === undefined
    ? undefined
    : { candidate, reference };
}

export function gradeCompletion(
  completion: string,
  targetText: string,
  responseItems: readonly unknown[] = [],
  rendered?: RenderedPair
): Result.Result<WikiReconstructGrade, string> {
  const parsed = parseTarget(targetText);
  if (Result.isFailure(parsed)) {
    return Result.fail(parsed.failure);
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
      rendered,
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
      effectFlatMap((solved) =>
        promise(() =>
          renderPair(solved.output?.completion ?? "", solved.sample.target.text)
        ).pipe(effectMap((rendered) => ({ solved, rendered })))
      ),
      effectMap(({ solved, rendered }) => {
        const graded = gradeCompletion(
          solved.output?.completion ?? "",
          solved.sample.target.text,
          solved.responseItems ?? [],
          rendered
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
    explanation: `overall=${grade.overall.toFixed(4)} ${SCORE_GROUP_NAMES.map((group) => `${group}=${grade.groups[group]?.toFixed(4) ?? "null"}`).join(" ")} output_leak=${String(grade.wikipediaLeak)} retrieval_leak=${String(grade.retrievalLeak)}`,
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
  const presentMean = (
    pick: (grade: WikiReconstructGrade) => number | null
  ): number => {
    const values = grades.flatMap((grade) => {
      const value = pick(grade);
      return value === null ? [] : [value];
    });
    return values.length === 0
      ? 0
      : values.reduce((sum, value) => sum + value, 0) / values.length;
  };
  return [
    {
      name: "wiki_reconstruct",
      metrics: {
        overall: { value: mean((grade) => grade.overall) },
        ...Object.fromEntries(
          SCORE_GROUP_NAMES.map((group) => [
            `group_${group}`,
            { value: presentMean((grade) => grade.groups[group]) },
          ])
        ),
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
        rendered_rate: { value: mean((grade) => (grade.rendered ? 1 : 0)) },
        ...Object.fromEntries(
          WIKI_RECONSTRUCT_METRIC_NAMES.map((name) => [
            name,
            { value: presentMean((grade) => grade.metrics[name]) },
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
