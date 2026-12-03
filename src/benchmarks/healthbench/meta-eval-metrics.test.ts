import { describe, expect, it } from "bun:test";

import { computeRaterMetrics } from "./meta-eval-metrics";

describe("computeRaterMetrics", () => {
  it("matches simple-evals pairwise precision/recall/F1 and balanced F1", () => {
    const metrics = computeRaterMetrics(
      [
        { selfPred: true, otherPreds: [true, false], cluster: "c1" },
        { selfPred: false, otherPreds: [false, false], cluster: "c1" },
        { selfPred: false, otherPreds: [true], cluster: "c2" },
      ],
      "model"
    );
    expect(metrics.get("pairwise_model_precision_pos")).toEqual({
      n: 2,
      value: 0.5,
    });
    expect(metrics.get("pairwise_model_recall_pos")).toEqual({
      n: 2,
      value: 0.5,
    });
    expect(metrics.get("pairwise_model_precision_neg")).toEqual({
      n: 3,
      value: 2 / 3,
    });
    expect(metrics.get("pairwise_model_recall_neg")).toEqual({
      n: 3,
      value: 2 / 3,
    });
    expect(metrics.get("pairwise_model_f1_pos")?.value).toBeCloseTo(0.5);
    expect(metrics.get("pairwise_model_f1_balanced")?.value).toBeCloseTo(
      (0.5 + 2 / 3) / 2
    );
    expect(metrics.get("c2: pairwise_model_recall_pos")).toEqual({
      n: 1,
      value: 0,
    });
    expect(metrics.get("c2: pairwise_model_f1_pos")).toBeUndefined();
    expect(metrics.get("c2: pairwise_model_f1_balanced")).toBeUndefined();
  });
});
