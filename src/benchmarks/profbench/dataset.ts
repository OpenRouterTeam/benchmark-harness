import { gen, succeed } from "effect/Effect";
import { HttpClient } from "effect/http";
import type { Layer } from "effect/Layer";
import { effect, provide } from "effect/Layer";
import * as Result from "effect/Result";
import type { Stream } from "effect/Stream";
import { drop, flatMap, fromIterable, take } from "effect/Stream";

import { resolveCacheStore } from "../../datasets/cache-store";
import type { HfDatasetConfig } from "../../datasets/huggingface";
import { makeHfPageFetcher, paginateHfRows } from "../../datasets/huggingface";
import type { DatasetError, Sample } from "../../harness/core";
import { ScoreValue } from "../../harness/core";
import type { DatasetStreamOptions } from "../../harness/dataset";
import { Dataset } from "../../harness/dataset";
import type { RunResult } from "../../harness/run";
import { definedValues } from "../../internal/guards";
import { fetchHttpClientLayer } from "../../internal/http-client";
import { parseOrThrow, parseSchema, z } from "../../internal/zod";
import type { RetryConfig } from "../../runtime/retry";
import type {
  ProfbenchGraderPrompt,
  ProfbenchJudgeSolver,
} from "./grader-prompts";

export const PROFBENCH_DATASET = "nvidia/ProfBench";
export const PROFBENCH_TASKS = 40;
export const PROFBENCH_RESPONSE_MODELS = ["o3", "grok4", "r1-0528"] as const;
export const PROFBENCH_JUDGE_SAMPLES = 3486;

export const WEIGHT_SCALE = {
  Critical: 4,
  Major: 3,
  Minor: 2,
  Additional: 1,
} as const;

const CriterionRecordSchema = z.object({
  criterion_description: z.string().min(1),
  criterion_weight: z.enum(["Critical", "Major", "Minor", "Additional"]),
  criterion_type: z.array(z.string()),
  o3_fulfilment: z.boolean(),
  grok4_fulfilment: z.boolean(),
  "r1-0528_fulfilment": z.boolean(),
});

const RecordSchema = z.object({
  task_id: z.string().min(1),
  domain: z.string().min(1),
  prompt: z.string().min(1),
  o3_response: z.string(),
  grok4_response: z.string(),
  "r1-0528_response": z.string(),
  rubrics: z.array(CriterionRecordSchema).min(1),
});

export const ProfbenchCriterionSchema = z.object({
  description: z.string(),
  weight: z.number(),
  types: z.array(z.string()),
});

export type ProfbenchCriterion = z.infer<typeof ProfbenchCriterionSchema>;

function parseRecord(
  record: Readonly<Record<string, unknown>>
): z.infer<typeof RecordSchema> {
  return parseOrThrow(RecordSchema, record, "invalid ProfBench row");
}

export function profbenchReportSamples(
  record: Readonly<Record<string, unknown>>
): readonly Sample[] {
  const row = parseRecord(record);
  return [
    {
      id: `profbench-${row.task_id}`,
      input: row.prompt,
      target: { text: "" },
      metadata: {
        taskId: row.task_id,
        domain: row.domain,
        rubric: row.rubrics.map((c) => ({
          description: c.criterion_description,
          weight: WEIGHT_SCALE[c.criterion_weight],
          types: c.criterion_type,
        })),
      },
    },
  ];
}

const VERIFIED_GUIDANCE =
  "Avoid two opposite mistakes. First, do not give credit for method alone: if the response's own numbers, its earlier steps or the task show that the result, or an input it depends on, is wrong, or the matching value is contradicted elsewhere in the response, the criterion is not satisfied. Second, do not withhold credit without evidence: if the response does what the criterion asks and nothing shows an error, the criterion is satisfied even if you cannot independently verify every input. Only errors that affect what this criterion checks count; ignore errors elsewhere in the response. Ignore rounding-level numeric differences that do not change the conclusion. Equivalent forms (units, notation, algebraically equivalent expressions) count. ";

export function buildJudgePrompt(
  response: string,
  criterion: string,
  task?: string,
  variant: ProfbenchGraderPrompt = "upstream"
): string {
  const guidance = variant === "verified" ? VERIFIED_GUIDANCE : "";
  return `${judgedResponse(response, task)}\n\nEvaluate whether the response above satisfies this criterion: ${criterion}. ${guidance}Set met to true if the criterion is satisfied and false if it is not.`;
}

export function judgedResponse(response: string, task?: string): string {
  const prefix = task === undefined ? "" : `Task:\n\n${task}\n\n`;
  return `${prefix}Response:\n\n${response}`;
}

export function buildDecisionsInstructions(
  criterion: string,
  variant: ProfbenchGraderPrompt = "upstream"
): string {
  const guidance = variant === "verified" ? ` ${VERIFIED_GUIDANCE.trim()}` : "";
  return `Does the response satisfy this criterion: ${criterion}?${guidance}`;
}

export function profbenchJudgeSamples(
  record: Readonly<Record<string, unknown>>,
  includePrompt = false,
  graderPrompt: ProfbenchGraderPrompt = "verified",
  solver: ProfbenchJudgeSolver = "chat"
): readonly Sample[] {
  const row = parseRecord(record);
  const task = includePrompt ? row.prompt : undefined;
  return row.rubrics.flatMap((c, i) =>
    PROFBENCH_RESPONSE_MODELS.map((model): Sample => {
      const response = row[`${model}_response`];
      const criterion = c.criterion_description;
      return {
        id: `profbench-judge-${row.task_id}-${model}-${i}`,
        input:
          solver === "decisions"
            ? judgedResponse(response, task)
            : buildJudgePrompt(response, criterion, task, graderPrompt),
        target: { text: c[`${model}_fulfilment`] ? "Yes" : "No" },
        metadata: {
          taskId: row.task_id,
          domain: row.domain,
          responseModel: model,
          types: c.criterion_type,
          humanLabel: c[`${model}_fulfilment`],
          ...(solver === "decisions"
            ? {
                decisionsInstructions: buildDecisionsInstructions(
                  criterion,
                  graderPrompt
                ),
              }
            : {}),
        },
      };
    })
  );
}

function makeProfbenchLayer(
  toSamples: (record: Readonly<Record<string, unknown>>) => readonly Sample[],
  total: number,
  retryConfig?: RetryConfig
): Layer<Dataset> {
  const config: HfDatasetConfig = {
    dataset: PROFBENCH_DATASET,
    config: "default",
    split: "test",
    pageSize: PROFBENCH_TASKS,
    recordToSample: () => {
      throw new Error("unused");
    },
    ...definedValues({ retry: retryConfig }),
  };
  const makeService = gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const fetchPage = makeHfPageFetcher(config, client, resolveCacheStore());
    const stream = (
      opts?: DatasetStreamOptions
    ): Stream<Sample, DatasetError> => {
      const start = opts?.start ?? 0;
      const end = Math.min(opts?.end ?? total, total);
      return paginateHfRows({
        fetchPage,
        pageSize: PROFBENCH_TASKS,
        dataset: PROFBENCH_DATASET,
        start: 0,
        end: PROFBENCH_TASKS,
        mapRow: (row) => toSamples(row.row),
      }).pipe(
        flatMap((samples) => fromIterable(samples)),
        drop(start),
        take(Math.max(0, end - start))
      );
    };
    return Dataset.of({ stream, size: succeed(total) });
  });
  return effect(Dataset, makeService).pipe(provide(fetchHttpClientLayer));
}

export function makeProfbenchDatasetLayer(
  retryConfig?: RetryConfig
): Layer<Dataset> {
  return makeProfbenchLayer(
    profbenchReportSamples,
    PROFBENCH_TASKS,
    retryConfig
  );
}

export function makeProfbenchJudgeDatasetLayer(
  retryConfig?: RetryConfig,
  includePrompt = false,
  graderPrompt: ProfbenchGraderPrompt = "verified",
  solver: ProfbenchJudgeSolver = "chat"
): Layer<Dataset> {
  return makeProfbenchLayer(
    (record) =>
      profbenchJudgeSamples(record, includePrompt, graderPrompt, solver),
    PROFBENCH_JUDGE_SAMPLES,
    retryConfig
  );
}

export function parseScoreExplanations<T>(
  result: RunResult,
  schema: z.ZodType<T>
): readonly T[] {
  const out: T[] = [];
  for (const ss of result.sampleScores) {
    if (ss.score.value === ScoreValue.Skipped) {
      continue;
    }
    const json = Result.try((): unknown => JSON.parse(ss.score.explanation));
    if (Result.isFailure(json)) {
      continue;
    }
    const parsed = parseSchema(schema, json.success);
    if (Result.isSuccess(parsed)) {
      out.push(parsed.success);
    }
  }
  return out;
}
