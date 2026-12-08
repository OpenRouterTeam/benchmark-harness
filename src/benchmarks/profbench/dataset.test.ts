import { describe, expect, it } from "bun:test";

import { profbenchJudgeSamples, profbenchReportSamples } from "./dataset";

const ROW = {
  task_id: "Fin-0",
  domain: "Finance MBA",
  prompt: "Value the company.",
  o3_response: "o3 report",
  grok4_response: "grok report",
  "r1-0528_response": "r1 report",
  rubrics: [
    {
      criterion_description: "Uses a DCF",
      criterion_weight: "Critical",
      criterion_type: ["Reasoning"],
      o3_fulfilment: true,
      grok4_fulfilment: false,
      "r1-0528_fulfilment": true,
    },
    {
      criterion_description: "Is concise",
      criterion_weight: "Additional",
      criterion_type: ["Style"],
      o3_fulfilment: false,
      grok4_fulfilment: false,
      "r1-0528_fulfilment": true,
    },
  ],
};

describe("profbenchReportSamples", () => {
  it("maps weight classes to upstream scales", () => {
    const [sample] = profbenchReportSamples(ROW);
    expect(sample?.input).toBe("Value the company.");
    expect(sample?.metadata).toMatchObject({
      taskId: "Fin-0",
      rubric: [
        { description: "Uses a DCF", weight: 4, types: ["Reasoning"] },
        { description: "Is concise", weight: 1, types: ["Style"] },
      ],
    });
  });

  it("rejects rows with unknown weight classes", () => {
    const bad = {
      ...ROW,
      rubrics: [{ ...ROW.rubrics[0], criterion_weight: "Huge" }],
    };
    expect(() => profbenchReportSamples(bad)).toThrow("invalid ProfBench row");
  });
});

describe("profbenchJudgeSamples", () => {
  it("emits one sample per response and criterion, defaulting to the verified prompt", () => {
    const samples = profbenchJudgeSamples(ROW, false, "upstream");
    expect(samples).toHaveLength(6);
    const grok = samples.find((s) => s.id === "profbench-judge-Fin-0-grok4-0");
    expect(grok?.input).toBe(
      "Response:\n\ngrok report\n\nEvaluate whether the response above satisfies this criterion: Uses a DCF. Set met to true if the criterion is satisfied and false if it is not."
    );
    const withTask = profbenchJudgeSamples(ROW, true, "upstream")[0];
    expect(withTask?.input).toStartWith(
      "Task:\n\nValue the company.\n\nResponse:\n\no3 report"
    );
    const verified = profbenchJudgeSamples(ROW)[0];
    expect(verified?.input).toContain("Avoid two opposite mistakes");
    expect(verified?.input).toEndWith(
      "Set met to true if the criterion is satisfied and false if it is not."
    );
    expect(grok?.metadata).toMatchObject({
      responseModel: "grok4",
      humanLabel: false,
    });
  });
});

describe("profbench_judge decisions samples", () => {
  it("splits the report into state and the criterion into instructions", () => {
    const [first] = profbenchJudgeSamples(ROW, true, "verified", "decisions");
    expect(first?.input).toBe(
      "Task:\n\nValue the company.\n\nResponse:\n\no3 report"
    );
    const instructions = first?.metadata?.["decisionsInstructions"];
    expect(instructions).toStartWith(
      "Does the response satisfy this criterion: Uses a DCF? Avoid two opposite mistakes."
    );
  });

  it("keeps chat samples free of decisions instructions", () => {
    const [first] = profbenchJudgeSamples(ROW);
    expect(first?.metadata?.["decisionsInstructions"]).toBeUndefined();
  });
});
