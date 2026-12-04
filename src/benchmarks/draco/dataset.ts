import type { Layer } from "effect/Layer";
import * as Result from "effect/Result";

import type { HfDatasetConfig } from "../../datasets/huggingface";
import { makeHfDatasetLayer } from "../../datasets/huggingface";
import type { Sample } from "../../harness/core";
import type { Dataset } from "../../harness/dataset";
import { definedValues, isRecord } from "../../internal/guards";
import { parseOrThrow } from "../../internal/zod";
import type { RetryConfig } from "../../runtime/retry";
import { extractCriteria } from "./criteria";
import { CriterionSchema, DracoTaskSchema } from "./schemas";

export const DRACO_DATASET_REPO = "perplexity-ai/draco";

export const DRACO_DATASET_CONFIG = "default";

export const DRACO_DATASET_SPLIT = "test";

function parseAnswer(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    const parsed = Result.try(() => JSON.parse(raw));
    if (Result.isSuccess(parsed) && isRecord(parsed.success)) {
      return parsed.success;
    }
  }
  if (isRecord(raw)) {
    return raw;
  }
  return {};
}

export function dracoRecordToSample(
  record: Readonly<Record<string, unknown>>,
  index: number
): Sample {
  const taskFields = parseOrThrow(
    DracoTaskSchema.pick({ problem: true, domain: true }),
    record,
    `DRACO row ${index} failed validation`
  );
  const { problem, domain } = taskFields;
  const id = typeof record["id"] === "string" ? record["id"] : `draco-${index}`;
  const answer = parseAnswer(record["answer"]);
  const criteria = extractCriteria(answer);
  const validatedCriteria = parseOrThrow(
    CriterionSchema.array(),
    criteria,
    `DRACO row ${index} (id=${id}) produced invalid criteria`
  );
  return {
    id,
    input: problem,
    target: { text: "" },
    metadata: {
      domain,
      index,
      criteria: validatedCriteria,
      rawAnswer: answer,
    },
  };
}

export const DRACO_DATASET = {
  dataset: DRACO_DATASET_REPO,
  config: DRACO_DATASET_CONFIG,
  split: DRACO_DATASET_SPLIT,
  recordToSample: dracoRecordToSample,
} as const satisfies Omit<HfDatasetConfig, "pageSize">;

export function makeDracoDatasetLayer(
  retryConfig?: RetryConfig
): Layer<Dataset> {
  return makeHfDatasetLayer({
    ...DRACO_DATASET,
    ...definedValues({
      retry: retryConfig,
    }),
  });
}
