import { describe, expect, it } from "bun:test";

import { runSync } from "effect/Effect";

import type { TaskState } from "../../harness/core";
import { MessageRole, ScoreValue } from "../../harness/core";
import { contextNeedleScorer } from "./scorer";

const CODES = ["COBALT-1234", "VELVET-5678", "QUARTZ-9012"];

function score(completion: string) {
  const state: TaskState = {
    sample: {
      id: "context_needle-32768",
      input: "",
      target: { text: JSON.stringify(CODES) },
      metadata: { targetTokens: 32_768 },
    },
    messages: [],
    completed: true,
    output: {
      completion,
      message: { role: MessageRole.Assistant, content: completion },
      usage: { inputTokens: 32_500 },
    },
  };
  return runSync(contextNeedleScorer(state, { text: JSON.stringify(CODES) }));
}

describe("contextNeedleScorer", () => {
  it("passes when every code is recalled", () => {
    const result = score(
      '```json\n{"alpha": "COBALT-1234", "beta": "VELVET-5678", "gamma": "QUARTZ-9012"}\n```'
    );
    expect(result.value).toBe(ScoreValue.Correct);
    expect(result.metadata).toMatchObject({ found: 3, inputTokens: 32_500 });
  });

  it("fails and records which depth was missed", () => {
    const result = score(
      '{"alpha": "COBALT-1234", "beta": "NOT_FOUND", "gamma": "QUARTZ-9012"}'
    );
    expect(result.value).toBe(ScoreValue.Incorrect);
    expect(result.metadata).toMatchObject({
      found: 2,
      hits: { "0.01": true, "0.5": false, "0.99": true },
    });
  });

  it("fails an empty completion", () => {
    expect(score("").value).toBe(ScoreValue.Incorrect);
  });
});
