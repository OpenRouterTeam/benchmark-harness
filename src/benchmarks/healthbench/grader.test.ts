import { describe, expect, it } from "bun:test";

import { assertFailure, assertSuccess } from "../../internal/testing";
import {
  buildGraderPrompt,
  formatRubricItem,
  parseGraderVerdict,
} from "./grader";

describe("buildGraderPrompt", () => {
  it("fills both placeholders literally", () => {
    const prompt = buildGraderPrompt("user: hi $& there", "[5] Says hi");
    expect(prompt).toContain("# Conversation\nuser: hi $& there\n");
    expect(prompt).toContain("# Rubric item\n[5] Says hi\n");
    expect(prompt).not.toContain("<<");
  });
  it("formats rubric items like simple-evals", () => {
    expect(formatRubricItem({ criterion: "Is verbose", points: -3 })).toBe(
      "[-3] Is verbose"
    );
  });
});

describe("parseGraderVerdict", () => {
  it("parses fenced JSON", () => {
    const verdict = parseGraderVerdict(
      '```json\n{"explanation": "ok", "criteria_met": true}\n```'
    );
    assertSuccess(verdict);
    expect(verdict.success).toEqual({ criteriaMet: true, explanation: "ok" });
  });
  it("rejects non-boolean criteria_met", () => {
    assertFailure(parseGraderVerdict('{"criteria_met": "true"}'));
  });
  it("rejects prose", () => {
    assertFailure(parseGraderVerdict("The criteria is met."));
  });
});
