import { describe, expect, it } from "bun:test";

import * as Result from "effect/Result";

import { claimTaskToSample, parseClaimTasks } from "./dataset";

const line = JSON.stringify({
  id: "t1",
  question: "q",
  items: 1,
  fields: [{ name: "price_usd", type: "number" }],
});

describe("parseClaimTasks", () => {
  it("parses JSONL tasks with defaults", () => {
    const parsed = parseClaimTasks(`${line}\n\n`);
    expect(Result.isSuccess(parsed)).toBe(true);
    if (Result.isSuccess(parsed)) {
      expect(parsed.success[0]?.fields[0]?.required).toBe(true);
      expect(claimTaskToSample(parsed.success[0]!).id).toBe(
        "search_claimcheck-t1"
      );
    }
  });

  it("names the failing line", () => {
    const parsed = parseClaimTasks(`${line}\n{"id":""}`);
    expect(
      Result.isFailure(parsed) && parsed.failure.startsWith("line 2:")
    ).toBe(true);
  });
});
