import { describe, expect, it } from "bun:test";

import { gen, provide, runPromiseExit } from "effect/Effect";
import { isSuccess } from "effect/Exit";

import { Dataset } from "../../harness/dataset";
import { ToolCallSchemaFuzzOptionsSchema } from "../benchmark-config";
import { TOOLCALL_SCHEMA_FUZZ_BENCHMARK } from "./benchmark";

function datasetSize() {
  const layer = TOOLCALL_SCHEMA_FUZZ_BENCHMARK.makeDatasetLayer();
  return runPromiseExit(
    gen(function* () {
      const dataset = yield* Dataset;
      return yield* dataset.size;
    }).pipe(provide(layer))
  );
}

describe("TOOLCALL_SCHEMA_FUZZ_BENCHMARK", () => {
  it("builds the realistic dataset", async () => {
    const exit = await datasetSize();
    expect(isSuccess(exit) ? exit.value : undefined).toBe(2668);
  });

  it("still accepts generator realistic and rejects removed generators", () => {
    expect(
      ToolCallSchemaFuzzOptionsSchema.safeParse({ generator: "realistic" })
        .success
    ).toBe(true);
    expect(
      ToolCallSchemaFuzzOptionsSchema.safeParse({ generator: "sentinel" })
        .success
    ).toBe(false);
  });
});
