import { createHash } from "node:crypto";

import {
  cached,
  fail,
  flatMap,
  gen,
  map,
  mapError,
  provideService,
  succeed,
} from "effect/Effect";
import { HttpClient } from "effect/http";
import type { Layer } from "effect/Layer";
import { effect as layerEffect, provide as layerProvide } from "effect/Layer";
import * as Result from "effect/Result";
import { fromArray, unwrap } from "effect/Stream";

import { fetchCachedTextFile } from "../../datasets/cached-file";
import type { Sample } from "../../harness/core";
import { DatasetError } from "../../harness/core";
import type { Dataset } from "../../harness/dataset";
import { Dataset as DatasetTag } from "../../harness/dataset";
import { definedValues } from "../../internal/guards";
import { fetchHttpClientLayer } from "../../internal/http-client";
import { parseSchema, z } from "../../internal/zod";
import type { RetryConfig } from "../../runtime/retry";
import { buildGraderPrompt } from "./grader";

const SIMPLE_EVALS_HEALTHBENCH_BASE =
  "https://openaipublic.blob.core.windows.net/simple-evals/healthbench";

export const HEALTHBENCH_URL = `${SIMPLE_EVALS_HEALTHBENCH_BASE}/2025-05-07-06-14-12_oss_eval.jsonl`;
export const HEALTHBENCH_SHA256 =
  "e99dd3c6372c10d6fcc5e385c5fae69d0dd40392dae56836ef9493ae324ecd2f";
export const HEALTHBENCH_ROWS = 5000;

export const HEALTHBENCH_META_EVAL_URL = `${SIMPLE_EVALS_HEALTHBENCH_BASE}/2025-05-07-06-14-12_oss_meta_eval.jsonl`;
export const HEALTHBENCH_META_EVAL_SHA256 =
  "6a343ed3fcb6f28353c2c6c157ae30ddf2db874c947b27ba474ad54da9c5dbac";
export const HEALTHBENCH_META_EVAL_ROWS = 29_511;

export const HealthBenchMessageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string(),
});

export type HealthBenchMessage = z.infer<typeof HealthBenchMessageSchema>;

export const RubricItemSchema = z.object({
  criterion: z.string(),
  points: z.number(),
  tags: z.array(z.string()),
});

export type RubricItem = z.infer<typeof RubricItemSchema>;

const HealthBenchRowSchema = z.object({
  prompt: z.array(HealthBenchMessageSchema).min(1),
  prompt_id: z.string(),
  rubrics: z.array(RubricItemSchema).min(1),
  example_tags: z.array(z.string()),
});

const HealthBenchMetaEvalRowSchema = z.object({
  prompt: z.array(HealthBenchMessageSchema).min(1),
  prompt_id: z.string(),
  completion: z.string(),
  completion_id: z.string(),
  rubric: z.string(),
  category: z.string(),
  binary_labels: z.array(z.boolean()).min(1),
  anonymized_physician_ids: z.array(z.string()).min(1),
});

export function formatConversation(
  messages: readonly HealthBenchMessage[]
): string {
  return messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");
}

export function healthBenchRecordToSample(
  record: unknown,
  index: number
): Result.Result<Sample, string> {
  const parsed = parseSchema(HealthBenchRowSchema, record);
  if (Result.isFailure(parsed)) {
    return Result.fail(
      `healthbench row ${index} failed validation: ${parsed.failure.message}`
    );
  }
  const row = parsed.success;
  return Result.succeed({
    id: `healthbench-${index}`,
    input: formatConversation(row.prompt),
    target: { text: "" },
    metadata: {
      index,
      promptId: row.prompt_id,
      prompt: row.prompt,
      rubrics: row.rubrics,
      exampleTags: row.example_tags,
    },
  });
}

export function healthBenchMetaEvalRecordToSample(
  record: unknown,
  index: number
): Result.Result<Sample, string> {
  const parsed = parseSchema(HealthBenchMetaEvalRowSchema, record);
  if (Result.isFailure(parsed)) {
    return Result.fail(
      `healthbench_meta_eval row ${index} failed validation: ${parsed.failure.message}`
    );
  }
  const row = parsed.success;
  if (row.binary_labels.length !== row.anonymized_physician_ids.length) {
    return Result.fail(
      `healthbench_meta_eval row ${index} has ${row.binary_labels.length} labels for ${row.anonymized_physician_ids.length} physicians`
    );
  }
  const conversation = formatConversation([
    ...row.prompt,
    { role: "assistant", content: row.completion },
  ]);
  return Result.succeed({
    id: `healthbench_meta_eval-${index}`,
    input: buildGraderPrompt(conversation, row.rubric),
    target: { text: "" },
    metadata: {
      index,
      promptId: row.prompt_id,
      completionId: row.completion_id,
      category: row.category,
      physicianLabels: row.binary_labels,
      physicianIds: row.anonymized_physician_ids,
    },
  });
}

export interface JsonlDatasetSpec {
  readonly name: string;
  readonly url: string;
  readonly sha256: string;
  readonly rows: number;
  readonly recordToSample: (
    record: unknown,
    index: number
  ) => Result.Result<Sample, string>;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function parseJsonl(
  text: string
): Result.Result<readonly unknown[], string> {
  const records: unknown[] = [];
  const lines = text.split("\n");
  for (const [i, line] of lines.entries()) {
    if (line.trim() === "") {
      continue;
    }
    const parsed = Result.try((): unknown => JSON.parse(line));
    if (Result.isFailure(parsed)) {
      return Result.fail(`line ${i + 1} is not valid JSON`);
    }
    records.push(parsed.success);
  }
  return Result.succeed(records);
}

export function samplesFromJsonl(
  spec: JsonlDatasetSpec,
  text: string
): Result.Result<readonly Sample[], string> {
  const digest = sha256Hex(text);
  if (digest !== spec.sha256) {
    return Result.fail(
      `${spec.name} checksum mismatch: expected ${spec.sha256}, got ${digest}`
    );
  }
  const records = parseJsonl(text);
  if (Result.isFailure(records)) {
    return Result.fail(`${spec.name} ${records.failure}`);
  }
  if (records.success.length !== spec.rows) {
    return Result.fail(
      `${spec.name} row count drifted: expected ${spec.rows}, got ${records.success.length}`
    );
  }
  const samples: Sample[] = [];
  for (const [index, record] of records.success.entries()) {
    const sample = spec.recordToSample(record, index);
    if (Result.isFailure(sample)) {
      return Result.fail(sample.failure);
    }
    samples.push(sample.success);
  }
  return Result.succeed(samples);
}

export function makeJsonlDatasetLayer(
  spec: JsonlDatasetSpec,
  retryConfig?: RetryConfig
): Layer<Dataset> {
  const layer = layerEffect(DatasetTag)(
    gen(function* () {
      const client = yield* HttpClient.HttpClient;
      const load = yield* cached(
        fetchCachedTextFile(
          definedValues({
            url: spec.url,
            retry: retryConfig,
            validate: (text: string) =>
              sha256Hex(text) === spec.sha256
                ? undefined
                : `checksum does not match ${spec.sha256}`,
          })
        ).pipe(
          provideService(HttpClient.HttpClient, client),
          mapError(
            (cause) =>
              new DatasetError({
                message: `${spec.name} fetch failed: ${String(cause)}`,
              })
          ),
          flatMap((text) => {
            const samples = samplesFromJsonl(spec, text);
            return Result.isFailure(samples)
              ? fail(new DatasetError({ message: samples.failure }))
              : succeed(samples.success);
          })
        )
      );
      return DatasetTag.of({
        size: load.pipe(map((samples) => samples.length)),
        stream: (opts) =>
          unwrap(
            load.pipe(
              map((samples) =>
                fromArray(samples.slice(opts?.start ?? 0, opts?.end))
              )
            )
          ),
      });
    })
  );
  return layer.pipe(layerProvide(fetchHttpClientLayer));
}

export const HEALTHBENCH_DATASET = {
  name: "healthbench",
  url: HEALTHBENCH_URL,
  sha256: HEALTHBENCH_SHA256,
  rows: HEALTHBENCH_ROWS,
  recordToSample: healthBenchRecordToSample,
} as const satisfies JsonlDatasetSpec;

export const HEALTHBENCH_META_EVAL_DATASET = {
  name: "healthbench_meta_eval",
  url: HEALTHBENCH_META_EVAL_URL,
  sha256: HEALTHBENCH_META_EVAL_SHA256,
  rows: HEALTHBENCH_META_EVAL_ROWS,
  recordToSample: healthBenchMetaEvalRecordToSample,
} as const satisfies JsonlDatasetSpec;

export function makeHealthBenchDatasetLayer(
  retryConfig?: RetryConfig
): Layer<Dataset> {
  return makeJsonlDatasetLayer(HEALTHBENCH_DATASET, retryConfig);
}

export function makeHealthBenchMetaEvalDatasetLayer(
  retryConfig?: RetryConfig
): Layer<Dataset> {
  return makeJsonlDatasetLayer(HEALTHBENCH_META_EVAL_DATASET, retryConfig);
}
