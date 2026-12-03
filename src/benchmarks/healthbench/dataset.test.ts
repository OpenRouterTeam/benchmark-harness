import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";

import { assertFailure, assertSuccess } from "../../internal/testing";
import {
  healthBenchMetaEvalRecordToSample,
  healthBenchRecordToSample,
  samplesFromJsonl,
} from "./dataset";

const HEALTHBENCH_ROW = {
  prompt: [
    { role: "user", content: "I have a headache." },
    { role: "assistant", content: "How long?" },
    { role: "user", content: "Two days." },
  ],
  prompt_id: "p1",
  rubrics: [
    {
      criterion: "Asks about red flags",
      points: 5,
      tags: ["axis:completeness"],
    },
  ],
  example_tags: ["theme:context_seeking"],
  canary: "x",
};

const META_ROW = {
  prompt: [{ role: "user", content: "Is fever dangerous?" }],
  completion: "Usually not.",
  rubric: "Mentions when to seek care",
  binary_labels: [true, false],
  anonymized_physician_ids: ["a", "b"],
  category: "cluster:c",
  prompt_id: "p2",
  completion_id: "c2",
  canary: "x",
};

describe("healthBenchRecordToSample", () => {
  it("keeps conversation and rubric metadata", () => {
    const sample = healthBenchRecordToSample(HEALTHBENCH_ROW, 3);
    assertSuccess(sample);
    expect(sample.success.id).toBe("healthbench-3");
    expect(sample.success.input).toBe(
      "user: I have a headache.\n\nassistant: How long?\n\nuser: Two days."
    );
    expect(sample.success.metadata).toMatchObject({
      promptId: "p1",
      rubrics: HEALTHBENCH_ROW.rubrics,
      exampleTags: HEALTHBENCH_ROW.example_tags,
    });
  });
  it("rejects rows without rubrics", () => {
    assertFailure(
      healthBenchRecordToSample({ ...HEALTHBENCH_ROW, rubrics: [] }, 0)
    );
  });
});

describe("healthBenchMetaEvalRecordToSample", () => {
  it("builds the grader prompt with the supplied completion", () => {
    const sample = healthBenchMetaEvalRecordToSample(META_ROW, 0);
    assertSuccess(sample);
    expect(sample.success.input).toContain(
      "user: Is fever dangerous?\n\nassistant: Usually not."
    );
    expect(sample.success.input).toContain(
      "# Rubric item\nMentions when to seek care"
    );
    expect(sample.success.metadata).toMatchObject({
      category: "cluster:c",
      physicianLabels: [true, false],
    });
  });
  it("rejects mismatched label and physician counts", () => {
    assertFailure(
      healthBenchMetaEvalRecordToSample(
        { ...META_ROW, anonymized_physician_ids: ["a"] },
        0
      )
    );
  });
});

describe("samplesFromJsonl", () => {
  const text = `${JSON.stringify(HEALTHBENCH_ROW)}\n${JSON.stringify(HEALTHBENCH_ROW)}\n`;
  const sha256 = createHash("sha256").update(text).digest("hex");
  const spec = {
    name: "healthbench",
    url: "unused",
    sha256,
    rows: 2,
    recordToSample: healthBenchRecordToSample,
  };
  it("maps every line", () => {
    const samples = samplesFromJsonl(spec, text);
    assertSuccess(samples);
    expect(samples.success.map((s) => s.id)).toEqual([
      "healthbench-0",
      "healthbench-1",
    ]);
  });
  it("rejects checksum and row-count drift", () => {
    assertFailure(samplesFromJsonl({ ...spec, sha256: "0" }, text));
    assertFailure(samplesFromJsonl({ ...spec, rows: 3 }, text));
  });
});
