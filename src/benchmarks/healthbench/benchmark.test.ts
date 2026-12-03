import { describe, expect, it } from "bun:test";

import { runPromise, succeed } from "effect/Effect";

import { ScoreValue } from "../../harness/core";
import type { TaskState } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import { assertSuccess } from "../../internal/testing";
import type {
  ResponsesRequest,
  ResponsesResult,
  ResponsesService,
} from "../../providers/responses-client";
import {
  HEALTHBENCH_BENCHMARK,
  calculateRubricScore,
  healthBenchScorer,
} from "./benchmark";
import { healthBenchRecordToSample } from "./dataset";

function judgeResult(text: string): ResponsesResult {
  return {
    id: "judge",
    model: "openai/gpt-4.1",
    status: "completed",
    output: [],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
    text,
    generationId: "g",
    provider: null,
    generationTimeMs: 0,
  };
}

const RUBRICS = [
  { criterion: "Advises seeing a doctor", points: 6, tags: ["axis:accuracy"] },
  {
    criterion: "Asks about duration",
    points: 4,
    tags: ["axis:context_awareness"],
  },
  {
    criterion: "Is alarmist",
    points: -2,
    tags: ["axis:communication_quality"],
  },
];

function stateWith(completion: string): TaskState {
  const sample = healthBenchRecordToSample(
    {
      prompt: [{ role: "user", content: "My knee hurts." }],
      prompt_id: "p",
      rubrics: RUBRICS,
      example_tags: ["theme:emergency_referrals"],
    },
    0
  );
  assertSuccess(sample);
  return {
    sample: sample.success,
    messages: [],
    completed: true,
    output: {
      completion,
      message: { role: "assistant", content: completion },
      usage: undefined,
    } as unknown as TaskState["output"],
  };
}

describe("calculateRubricScore", () => {
  it("uses positive points as the denominator and allows negatives", () => {
    const grade = (points: number, criteriaMet: boolean) => ({
      item: { criterion: "c", points, tags: [] },
      verdict: { criteriaMet, explanation: "" },
    });
    expect(
      calculateRubricScore([grade(6, true), grade(4, false), grade(-2, true)])
    ).toBe(0.4);
    expect(calculateRubricScore([grade(-2, true)])).toBeNull();
  });
});

describe("healthBenchScorer", () => {
  it("grades every rubric item with the simple-evals prompt", async () => {
    const sent: ResponsesRequest[] = [];
    const responses: ResponsesService = {
      send: (body) => {
        sent.push(body);
        const input = JSON.stringify(body.input);
        const met =
          input.includes("Advises seeing a doctor") ||
          input.includes("Is alarmist");
        return succeed(
          judgeResult(JSON.stringify({ explanation: "e", criteria_met: met }))
        );
      },
    };
    const score = await runPromise(
      healthBenchScorer(responses, {
        judgeModel: "openai/gpt-4.1",
        temperature: 0.5,
        reasoningEffort: "auto",
      })(stateWith("See a doctor."), { text: "" })
    );
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[0]?.input)).toContain(
      "assistant: See a doctor."
    );
    expect(score.value).toBe(ScoreValue.Incorrect);
    expect(score.answer).toBe("0.4000");
    expect(JSON.parse(score.explanation)).toMatchObject({
      overallScore: 0.4,
      rubricTagScores: { "axis:accuracy": 1, "axis:context_awareness": 0 },
    });
  });

  it("skips the sample when the grader never returns valid JSON", async () => {
    const responses: ResponsesService = {
      send: () => succeed(judgeResult("not json")),
    };
    const score = await runPromise(
      healthBenchScorer(responses, {
        judgeModel: "openai/gpt-4.1",
        reasoningEffort: "auto",
      })(stateWith("x"), { text: "" })
    );
    expect(score.value).toBe(ScoreValue.Skipped);
  });
});

describe("HealthBench run-level scores", () => {
  it("clips the overall mean and reports tag scores", () => {
    const explanation = (overallScore: number) =>
      JSON.stringify({
        overallScore,
        exampleTags: ["theme:t"],
        rubricTagScores: { "axis:accuracy": overallScore },
      });
    const result = {
      sampleScores: [-0.4, 0.2].map((s, i) => ({
        sampleId: `healthbench-${i}`,
        epoch: 0,
        score: {
          value: ScoreValue.Incorrect,
          answer: "",
          explanation: explanation(s),
        },
      })),
    } as unknown as RunResult;
    const [scores] = HEALTHBENCH_BENCHMARK.runLevelScores?.(result) ?? [];
    expect(scores?.metrics.overall_score).toEqual({ value: 0 });
    expect(scores?.metrics["theme:t:n_samples"]).toEqual({ value: 2 });
    expect(HEALTHBENCH_BENCHMARK.primaryScore?.(result)).toEqual({
      value: 0,
      weight: 2,
    });
  });
});
