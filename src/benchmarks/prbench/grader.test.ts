import { describe, expect, it } from "bun:test";

import { assertFailure, assertSuccess } from "../../internal/testing";
import { buildGraderPrompt, parseGraderVerdict } from "./grader";

describe("buildGraderPrompt", () => {
  it("fills both placeholders literally", () => {
    const prompt = buildGraderPrompt("user: $& hi", "mentions $1");
    expect(prompt).toContain("# Conversation\nuser: $& hi\n");
    expect(prompt).toContain("# Rubric item\nmentions $1\n");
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

  it("rejects a non-boolean verdict", () => {
    assertFailure(parseGraderVerdict('{"criteria_met": "true"}'));
  });
});
