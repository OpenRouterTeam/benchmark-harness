import { describe, expect, it } from "bun:test";

import { runPromise } from "effect/Effect";

import { ScoreValue } from "../../harness/core";
import type { TaskState } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import { assertSuccess } from "../../internal/testing";
import { healthBenchMetaEvalRecordToSample } from "./dataset";
import {
  HEALTHBENCH_META_EVAL_BENCHMARK,
  healthBenchMetaEvalScorer,
} from "./meta-eval";

function stateWith(completion: string, labels: readonly boolean[]): TaskState {
  const sample = healthBenchMetaEvalRecordToSample(
    {
      prompt: [{ role: "user", content: "q" }],
      completion: "a",
      rubric: "r",
      binary_labels: labels,
      anonymized_physician_ids: labels.map((_, i) => `p${i}`),
      category: "cluster:c",
      prompt_id: "p",
      completion_id: "c",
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
    } as unknown as TaskState["output"],
  };
}

describe("healthBenchMetaEvalScorer", () => {
  it("records the grader label against physician labels", async () => {
    const score = await runPromise(
      healthBenchMetaEvalScorer(
        stateWith('{"explanation": "e", "criteria_met": false}', [false, true]),
        { text: "" }
      )
    );
    expect(score.value).toBe(ScoreValue.Correct);
    expect(score.answer).toBe("false");
  });
  it("skips unparseable grader output", async () => {
    const score = await runPromise(
      healthBenchMetaEvalScorer(stateWith("yes", [true]), { text: "" })
    );
    expect(score.value).toBe(ScoreValue.Skipped);
  });
});

describe("HealthBench meta-eval run-level scores", () => {
  it("uses pairwise balanced F1 as the primary score", () => {
    const rows = [
      { graderLabel: true, physicianLabels: [true, false] },
      { graderLabel: false, physicianLabels: [false, false] },
    ];
    const result = {
      sampleScores: rows.map((row, i) => ({
        sampleId: `healthbench_meta_eval-${i}`,
        epoch: 0,
        score: {
          value: ScoreValue.Correct,
          answer: String(row.graderLabel),
          explanation: JSON.stringify({ ...row, category: "cluster:c" }),
        },
      })),
    } as unknown as RunResult;
    const primary = HEALTHBENCH_META_EVAL_BENCHMARK.primaryScore?.(result);
    expect(primary?.value).toBeCloseTo((2 / 3 + 0.8) / 2);
    const [scores] =
      HEALTHBENCH_META_EVAL_BENCHMARK.runLevelScores?.(result) ?? [];
    expect(
      scores?.metrics["cluster:c: pairwise_model_f1_balanced"]?.value
    ).toBeCloseTo((2 / 3 + 0.8) / 2);
  });
});
