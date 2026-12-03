import { describe, expect, it } from "bun:test";

import { prbenchRecordToSample, splitsForSubset } from "./dataset";

const criterion = (
  id: string,
  weightClass: string,
  weights: Record<string, number>
) => ({
  id,
  title: `criterion ${id}`,
  annotations: {
    criteria_category: "Legal Accuracy",
    weight_class: weightClass,
    critically_important_weight: null,
    important_weight: null,
    slightly_important_weight: null,
    slightly_detrimental_weight: null,
    detrimental_weight: null,
    critically_detrimental_weight: null,
    ...weights,
  },
});

const ROW = {
  task: "t1",
  turns: 2,
  field: "Legal",
  topic: "Family Law",
  rubric: [
    criterion("a", "critically important", { critically_important_weight: 9 }),
    criterion("b", "detrimental", { detrimental_weight: -4 }),
  ],
  prompt_0: "First question",
  response_0: "First answer",
  reference_texts_0: [],
  prompt_1: "Second question",
  reference_texts_1: ["Doc A", "Doc B"],
  response_1: null,
  prompt_2: null,
};

describe("prbenchRecordToSample", () => {
  it("builds the conversation with reference texts and weighted criteria", () => {
    const sample = prbenchRecordToSample("legal", ROW, 3);
    expect(sample.id).toBe("prbench-legal-3");
    expect(sample.metadata).toMatchObject({
      task: "t1",
      field: "Legal",
      topic: "Family Law",
      messages: [
        { role: "user", content: "First question" },
        { role: "assistant", content: "First answer" },
        {
          role: "user",
          content:
            "Reference Text 0:\nDoc A\n\nReference Text 1:\nDoc B\n\nSecond question",
        },
      ],
      rubric: [
        { id: "a", weight: 9, category: "Legal Accuracy" },
        { id: "b", weight: -4, category: "Legal Accuracy" },
      ],
    });
  });

  it("rejects a criterion whose weight class has no weight", () => {
    const row = {
      ...ROW,
      rubric: [criterion("a", "important", { critically_important_weight: 9 })],
    };
    expect(() => prbenchRecordToSample("legal", row, 0)).toThrow(
      "no important_weight"
    );
  });

  it("rejects a conversation that ends with an assistant turn", () => {
    expect(() =>
      prbenchRecordToSample("legal", { ...ROW, response_1: "done" }, 0)
    ).toThrow("does not end with a user turn");
  });
});

describe("splitsForSubset", () => {
  it("maps all to the finance and legal splits", () => {
    expect(splitsForSubset("all")).toEqual(["finance", "legal"]);
    expect(splitsForSubset("legal_hard")).toEqual(["legal_hard"]);
  });
});
