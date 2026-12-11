import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";

import {
  fromUnknown,
  layer as configProviderLayer,
} from "effect/ConfigProvider";
import type { Effect } from "effect/Effect";
import { flatMap, provide, runPromise } from "effect/Effect";

import { fetchStub } from "../../../../test/helpers/fetch-stub";
import { Dataset } from "../../../harness/dataset";
import { assertFailure, assertSuccess } from "../../../internal/testing";
import {
  dsqaRecordToSample,
  makeDsqaDatasetLayer,
  parseDsqaDataset,
} from "./dataset";

const RECORD = {
  problem: "Which country matches the criteria?",
  answer: "New Zealand",
  problem_category: "Politics & Government",
  answer_type: "Single Answer" as const,
};

function csv(
  records: readonly {
    readonly [Key in keyof typeof RECORD]: string;
  }[]
): string {
  return [
    "problem,problem_category,answer,answer_type",
    ...records.map(
      (record) =>
        `"${record.problem}","${record.problem_category}","${record.answer}","${record.answer_type}"`
    ),
  ].join("\n");
}

const headersByRequest: Record<string, string>[] = [];

let restoreFetch: (() => void) | undefined;

function stubFetch(): void {
  const original = globalThis.fetch;
  globalThis.fetch = fetchStub((input, init) => {
    const request =
      input instanceof Request ? input : new Request(String(input), init);
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    headersByRequest.push(headers);
    return Promise.resolve(new Response("not the pinned DSQA dataset"));
  });
  restoreFetch = () => {
    globalThis.fetch = original;
    restoreFetch = undefined;
  };
}

function fetchDatasetSize(): Effect<number, unknown, never> {
  return Dataset.pipe(
    flatMap((dataset) => dataset.size),
    provide(makeDsqaDatasetLayer({ maxRetries: 0, baseDelayMs: 0 }))
  );
}
describe("DSQA dataset", () => {
  afterEach(() => {
    restoreFetch?.();
    restoreFetch = undefined;
    headersByRequest.length = 0;
  });
  it("maps official fields with stable absolute identity", () => {
    expect(dsqaRecordToSample(RECORD, 417)).toEqual({
      id: "dsqa-417",
      input: "Which country matches the criteria?",
      target: { text: "New Zealand" },
      metadata: {
        problem_category: "Politics & Government",
        prompt_type: "Single Answer",
      },
    });
  });
  it("validates the pinned CSV checksum and row count", () => {
    const text = csv([RECORD, RECORD]);
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    const result = parseDsqaDataset(text, sha256, 2);
    assertSuccess(result);
    expect(result.success).toHaveLength(2);
  });
  it("fails closed on checksum drift", () => {
    const result = parseDsqaDataset(csv([RECORD]), "wrong", 1);
    assertFailure(result);
    expect(result.failure).toContain("DSQA checksum mismatch");
  });
  it("rejects malformed official rows", () => {
    const text = csv([{ ...RECORD, answer_type: "Unknown" }]);
    const sha256 = createHash("sha256").update(text, "utf8").digest("hex");
    const result = parseDsqaDataset(text, sha256, 1);
    assertFailure(result);
    expect(result.failure).toContain("failed validation");
  });
  it("sends the configured HF authorization header from the dataset layer", async () => {
    stubFetch();
    await expect(
      runPromise(
        provide(
          fetchDatasetSize(),
          configProviderLayer(fromUnknown({ HF_TOKEN: "hf_test_token" }))
        )
      )
    ).rejects.toThrow("checksum mismatch");
    expect(headersByRequest[0]?.["authorization"]).toBe("Bearer hf_test_token");
  });
  it("omits the HF authorization header when no token is configured", async () => {
    stubFetch();
    await expect(
      runPromise(
        provide(fetchDatasetSize(), configProviderLayer(fromUnknown({})))
      )
    ).rejects.toThrow("checksum mismatch");
    expect(headersByRequest[0]?.["authorization"]).toBeUndefined();
  });
});
