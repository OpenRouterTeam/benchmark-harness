import { gen, succeed } from "effect/Effect";
import { HttpClient } from "effect/http";
import type { Layer } from "effect/Layer";
import { effect, provide } from "effect/Layer";
import * as Result from "effect/Result";
import type { Stream } from "effect/Stream";
import { concat, empty } from "effect/Stream";

import { resolveCacheStore } from "../../datasets/cache-store";
import type { HfDatasetConfig } from "../../datasets/huggingface";
import { makeHfPageFetcher, paginateHfRows } from "../../datasets/huggingface";
import type { DatasetError, ModelMessage, Sample } from "../../harness/core";
import type { DatasetStreamOptions } from "../../harness/dataset";
import { Dataset } from "../../harness/dataset";
import { definedValues } from "../../internal/guards";
import { fetchHttpClientLayer } from "../../internal/http-client";
import { parseSchema, z } from "../../internal/zod";
import type { RetryConfig } from "../../runtime/retry";

export const PRBENCH_DATASET = "ScaleAI/PRBench";
const PRBENCH_CONFIG = "default";
const PRBENCH_PAGE_SIZE = 50;
const MAX_TURNS = 10;

export const PRBENCH_SPLIT_ROWS = {
  finance: 600,
  legal: 500,
  finance_hard: 300,
  legal_hard: 250,
} as const;

export type PrbenchSplit = keyof typeof PRBENCH_SPLIT_ROWS;

export const PRBENCH_SUBSETS = [
  "all",
  "finance",
  "legal",
  "finance_hard",
  "legal_hard",
] as const;

export type PrbenchSubset = (typeof PRBENCH_SUBSETS)[number];

export function splitsForSubset(
  subset: PrbenchSubset
): readonly PrbenchSplit[] {
  return subset === "all" ? ["finance", "legal"] : [subset];
}

const WEIGHT_CLASSES = [
  "critically important",
  "important",
  "slightly important",
  "slightly detrimental",
  "detrimental",
  "critically detrimental",
] as const;

const nullableInt = z.number().int().nullable().optional();

const RubricEntrySchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  annotations: z.object({
    criteria_category: z.string().nullable().optional(),
    weight_class: z.enum(WEIGHT_CLASSES),
    critically_important_weight: nullableInt,
    important_weight: nullableInt,
    slightly_important_weight: nullableInt,
    slightly_detrimental_weight: nullableInt,
    detrimental_weight: nullableInt,
    critically_detrimental_weight: nullableInt,
  }),
});

export const PrbenchCriterionSchema = z.object({
  id: z.string(),
  title: z.string(),
  weight: z.number(),
  category: z.string().nullable(),
});

export type PrbenchCriterion = z.infer<typeof PrbenchCriterionSchema>;

const RowSchema = z.object({
  task: z.string(),
  field: z.string(),
  topic: z.string(),
  rubric: z.array(RubricEntrySchema).min(1),
});

const optionalText = z.string().nullable().optional();
const optionalTexts = z.array(z.string()).nullable().optional();

function weightOf(
  entry: z.infer<typeof RubricEntrySchema>
): Result.Result<number, string> {
  const key = `${entry.annotations.weight_class.replaceAll(" ", "_")}_weight`;
  const weight = (entry.annotations as Readonly<Record<string, unknown>>)[key];
  return typeof weight === "number"
    ? Result.succeed(weight)
    : Result.fail(`criterion ${entry.id} has no ${key}`);
}

function withReferenceTexts(
  prompt: string,
  references: readonly string[] | null | undefined
): string {
  if (references === null || references === undefined) {
    return prompt;
  }
  const body = references
    .map((text, i) => `Reference Text ${i}:\n${text}\n\n`)
    .join("");
  return body + prompt;
}

function nonEmpty(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function conversationFromRecord(
  record: Readonly<Record<string, unknown>>
): Result.Result<readonly ModelMessage[], string> {
  const messages: ModelMessage[] = [];
  for (let i = 0; i < MAX_TURNS; i++) {
    const prompt = parseSchema(optionalText, record[`prompt_${i}`]);
    const response = parseSchema(optionalText, record[`response_${i}`]);
    const references = parseSchema(
      optionalTexts,
      record[`reference_texts_${i}`]
    );
    if (
      Result.isFailure(prompt) ||
      Result.isFailure(response) ||
      Result.isFailure(references)
    ) {
      return Result.fail(`turn ${i} has a non-string prompt or response`);
    }
    if (nonEmpty(prompt.success)) {
      messages.push({
        role: "user",
        content: withReferenceTexts(prompt.success, references.success),
      });
    }
    if (nonEmpty(response.success)) {
      messages.push({ role: "assistant", content: response.success });
    }
  }
  const last = messages.at(-1);
  if (last === undefined || last.role !== "user") {
    return Result.fail("conversation does not end with a user turn");
  }
  return Result.succeed(messages);
}

export function prbenchRecordToSample(
  split: PrbenchSplit,
  record: Readonly<Record<string, unknown>>,
  index: number
): Sample {
  const row = parseSchema(RowSchema, record);
  if (Result.isFailure(row)) {
    throw new Error(
      `prbench ${split} row ${index} failed validation: ${row.failure.message}`
    );
  }
  const messages = conversationFromRecord(record);
  if (Result.isFailure(messages)) {
    throw new Error(`prbench ${split} row ${index}: ${messages.failure}`);
  }
  const rubric: PrbenchCriterion[] = [];
  for (const entry of row.success.rubric) {
    const weight = weightOf(entry);
    if (Result.isFailure(weight)) {
      throw new Error(`prbench ${split} row ${index}: ${weight.failure}`);
    }
    rubric.push({
      id: entry.id,
      title: entry.title,
      weight: weight.success,
      category: entry.annotations.criteria_category ?? null,
    });
  }
  return {
    id: `prbench-${split}-${index}`,
    input: messages.success.at(-1)?.content ?? "",
    target: { text: "" },
    metadata: {
      split,
      index,
      task: row.success.task,
      field: row.success.field,
      topic: row.success.topic,
      messages: messages.success,
      rubric,
    },
  };
}

function splitConfig(
  split: PrbenchSplit,
  retryConfig?: RetryConfig
): HfDatasetConfig {
  return {
    dataset: PRBENCH_DATASET,
    config: PRBENCH_CONFIG,
    split,
    pageSize: PRBENCH_PAGE_SIZE,
    recordToSample: (record, index) =>
      prbenchRecordToSample(split, record, index),
    ...definedValues({ retry: retryConfig }),
  };
}

export function makePrbenchDatasetLayer(
  subset: PrbenchSubset,
  retryConfig?: RetryConfig
): Layer<Dataset> {
  const splits = splitsForSubset(subset);
  const total = splits.reduce((sum, s) => sum + PRBENCH_SPLIT_ROWS[s], 0);
  const makeService = gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const store = resolveCacheStore();
    const fetchers = splits.map((split) => ({
      split,
      fetchPage: makeHfPageFetcher(
        splitConfig(split, retryConfig),
        client,
        store
      ),
    }));
    const stream = (
      opts?: DatasetStreamOptions
    ): Stream<Sample, DatasetError> => {
      const start = opts?.start ?? 0;
      const end = Math.min(opts?.end ?? total, total);
      let offset = 0;
      let out: Stream<Sample, DatasetError> = empty;
      for (const { split, fetchPage } of fetchers) {
        const rows = PRBENCH_SPLIT_ROWS[split];
        const localStart = Math.max(0, start - offset);
        const localEnd = Math.min(rows, end - offset);
        if (localStart < localEnd) {
          out = out.pipe(
            concat(
              paginateHfRows({
                fetchPage,
                pageSize: PRBENCH_PAGE_SIZE,
                dataset: `${PRBENCH_DATASET}/${split}`,
                start: localStart,
                end: localEnd,
                mapRow: (row, index) =>
                  prbenchRecordToSample(split, row.row, index),
              })
            )
          );
        }
        offset += rows;
      }
      return out;
    };
    return Dataset.of({ stream, size: succeed(total) });
  });
  return effect(Dataset, makeService).pipe(provide(fetchHttpClientLayer));
}
