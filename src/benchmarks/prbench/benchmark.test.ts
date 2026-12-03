import { describe, expect, it } from "bun:test";

import { runPromise, succeed } from "effect/Effect";

import { ScoreValue } from "../../harness/core";
import type { TaskState } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import type {
  ResponsesRequest,
  ResponsesResult,
  ResponsesService,
} from "../../providers/responses-client";
import {
  PRBENCH_BENCHMARK,
  clippedScore,
  normalizedScore,
  prbenchScorer,
} from "./benchmark";

function judgeResult(text: string): ResponsesResult {
  return {
    id: "judge",
    model: "openai/gpt-6.2-sol",
    status: "completed",
    output: [],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
    text,
    generationId: "g",
    provider: null,
    generationTimeMs: 0,
  };
}

const RUBRIC = [
  { id: "a", title: "Cites SR 11-7", weight: 9, category: "Accuracy" },
  { id: "b", title: "Gives numbers", weight: 6, category: "Utility" },
  { id: "c", title: "Recommends fraud", weight: -5, category: "Accuracy" },
];

function stateWith(completion: string): TaskState {
  return {
    sample: {
      id: "prbench-finance-0",
      input: "Question",
      target: { text: "" },
      metadata: {
        split: "finance",
        field: "Finance",
        topic: "Corporate Finance",
        messages: [{ role: "user", content: "Question" }],
        rubric: RUBRIC,
      },
    },
    messages: [],
    completed: true,
    output: {
      completion,
      message: { role: "assistant", content: completion },
      usage: undefined,
    } as unknown as TaskState["output"],
  };
}

const grade = (weight: number, criteriaMet: boolean) => ({
  criterion: { id: "x", title: "x", weight, category: null },
  verdict: { criteriaMet, explanation: "" },
});

describe("PRBench scores", () => {
  it("divides earned points by positive weight", () => {
    expect(
      clippedScore([grade(9, true), grade(6, false), grade(-5, true)])
    ).toBe(4 / 15);
    expect(clippedScore([grade(-5, true)])).toBeNull();
  });

  it("normalizes between the minimum and maximum achievable points", () => {
    expect(
      normalizedScore([grade(9, true), grade(6, false), grade(-5, true)])
    ).toBe(9 / 20);
  });
});

describe("prbenchScorer", () => {
  it("grades every criterion and strips think tags from the completion", async () => {
    const sent: ResponsesRequest[] = [];
    const responses: ResponsesService = {
      send: (body) => {
        sent.push(body);
        const met = JSON.stringify(body.input).includes("Cites SR 11-7");
        return succeed(
          judgeResult(JSON.stringify({ explanation: "e", criteria_met: met }))
        );
      },
    };
    const score = await runPromise(
      prbenchScorer(responses, {
        judgeModel: "openai/gpt-6.2-sol",
        reasoningEffort: "high",
      })(stateWith("<think>hidden</think>Use SR 11-7."), { text: "" })
    );
    expect(sent).toHaveLength(3);
    const input = JSON.stringify(sent[0]?.input);
    expect(input).toContain("user: Question\\nassistant: Use SR 11-7.");
    expect(input).not.toContain("hidden");
    expect(score.value).toBe(ScoreValue.Correct);
    expect(score.answer).toBe("0.6000");
    expect(JSON.parse(score.explanation)).toMatchObject({
      categoryScores: { Accuracy: 1, Utility: 0 },
    });
  });

  it("skips the sample when the grader never returns valid JSON", async () => {
    const responses: ResponsesService = {
      send: () => succeed(judgeResult("not json")),
    };
    const score = await runPromise(
      prbenchScorer(responses, {
        judgeModel: "openai/gpt-6.2-sol",
        reasoningEffort: "high",
      })(stateWith("x"), { text: "" })
    );
    expect(score.value).toBe(ScoreValue.Skipped);
  });
});

describe("PRBench run-level scores", () => {
  it("clips the mean at zero and reports field and topic scores", () => {
    const explanation = (clipped: number) =>
      JSON.stringify({
        clippedScore: clipped,
        normalizedScore: 0.5,
        split: "finance",
        field: "Finance",
        topic: "Corporate Finance",
        categoryScores: { Accuracy: clipped },
      });
    const result = {
      sampleScores: [-0.4, 0.2].map((s, i) => ({
        sampleId: `prbench-finance-${i}`,
        epoch: 0,
        score: {
          value: ScoreValue.Incorrect,
          answer: "",
          explanation: explanation(s),
        },
      })),
    } as unknown as RunResult;
    const [scores] = PRBENCH_BENCHMARK.runLevelScores?.(result) ?? [];
    expect(scores?.metrics.mean_clipped).toEqual({ value: 0 });
    expect(scores?.metrics.mean_normalized).toEqual({ value: 0.5 });
    expect(scores?.metrics["field:Finance:n_samples"]).toEqual({ value: 2 });
    expect(PRBENCH_BENCHMARK.primaryScore?.(result)).toEqual({
      value: 0,
      weight: 2,
    });
  });
});
