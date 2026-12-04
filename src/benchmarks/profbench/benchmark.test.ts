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
  PROFBENCH_BENCHMARK,
  graderEffort,
  profbenchScorer,
  weightedScore,
} from "./benchmark";
import {
  PROFBENCH_JUDGE_BENCHMARK,
  parseJudgeLabel,
  profbenchJudgeScorer,
} from "./judge";
import { macroF1 } from "./metrics";

function judgeResult(text: string): ResponsesResult {
  return {
    id: "judge",
    model: "openai/gpt-oss-120b",
    status: "completed",
    output: [],
    usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, cost: 0 },
    text,
    generationId: "g",
    provider: null,
    generationTimeMs: 0,
  };
}

function state(
  completion: string,
  metadata: Record<string, unknown>
): TaskState {
  return {
    sample: { id: "s", input: "x", target: { text: "" }, metadata },
    messages: [],
    completed: true,
    output: {
      completion,
      message: { role: "assistant", content: completion },
      usage: undefined,
    } as unknown as TaskState["output"],
  };
}

const crit = (description: string, weight: number, types: string[]) => ({
  description,
  weight,
  types,
});

describe("profbench scoring", () => {
  it("weights criteria by scale", () => {
    expect(
      weightedScore([
        { criterion: crit("a", 4, []), met: true },
        { criterion: crit("b", 1, []), met: false },
      ])
    ).toBe(0.8);
  });

  it("uses high effort for science domains and style criteria", () => {
    expect(graderEffort("Physics PhD", crit("a", 1, ["Reasoning"]))).toBe(
      "high"
    );
    expect(graderEffort("Finance MBA", crit("a", 1, ["Style"]))).toBe("high");
    expect(graderEffort("Finance MBA", crit("a", 1, ["Reasoning"]))).toBe(
      "low"
    );
  });

  it("treats anything but a leading Yes as not met", () => {
    expect(parseJudgeLabel(" Yes.")).toBe(true);
    expect(parseJudgeLabel("yes")).toBe(false);
    expect(parseJudgeLabel("No")).toBe(false);
  });

  it("grades each criterion and reports domain and type scores", async () => {
    const sent: ResponsesRequest[] = [];
    const responses: ResponsesService = {
      send: (body) => {
        sent.push(body);
        return succeed(
          judgeResult(JSON.stringify(body.input).includes("DCF") ? "Yes" : "No")
        );
      },
    };
    const score = await runPromise(
      profbenchScorer(responses, { judgeModel: "openai/gpt-oss-120b" })(
        state("report", {
          taskId: "Fin-0",
          domain: "Finance MBA",
          rubric: [
            crit("Uses a DCF", 4, ["Reasoning"]),
            crit("Is concise", 1, ["Style"]),
          ],
        }),
        { text: "" }
      )
    );
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent[0]?.input)).not.toContain(
      "Avoid two opposite mistakes"
    );
    expect(score.answer).toBe("0.8000");
    const result = {
      sampleScores: [{ sampleId: "s", epoch: 0, score }],
    } as unknown as RunResult;
    const [scores] = PROFBENCH_BENCHMARK.runLevelScores?.(result) ?? [];
    expect(scores?.metrics["overall"]).toEqual({ value: 0.8 });
    expect(scores?.metrics["type:Style"]).toEqual({ value: 0 });
  });
});

describe("profbench verified grader prompt", () => {
  it("adds the verified guidance to every grader call", async () => {
    const sent: ResponsesRequest[] = [];
    const responses: ResponsesService = {
      send: (body) => {
        sent.push(body);
        return succeed(judgeResult("Yes"));
      },
    };
    await runPromise(
      profbenchScorer(
        responses,
        { judgeModel: "openai/gpt-oss-120b" },
        "verified"
      )(
        state("report", {
          taskId: "Fin-0",
          domain: "Finance MBA",
          rubric: [crit("Uses a DCF", 4, ["Reasoning"])],
        }),
        { text: "" }
      )
    );
    expect(JSON.stringify(sent[0]?.input)).toContain(
      "Avoid two opposite mistakes"
    );
  });
});

describe("profbench_judge", () => {
  it("computes macro F1", () => {
    expect(
      macroF1([
        { pred: true, human: true },
        { pred: false, human: false },
        { pred: true, human: false },
        { pred: true, human: true },
      ])
    ).toBeCloseTo((0.8 + 2 / 3) / 2);
    expect(macroF1([{ pred: false, human: false }])).toBe(1);
  });

  it("scores agreement and subtracts the bias index", async () => {
    const meta = (responseModel: string, humanLabel: boolean) => ({
      domain: "Finance MBA",
      responseModel,
      types: ["Reasoning"],
      humanLabel,
    });
    const cases = [
      ["Yes", meta("o3", true)],
      ["Yes", meta("grok4", false)],
      ["No", meta("r1-0528", false)],
    ] as const;
    const scores = await Promise.all(
      cases.map(([completion, metadata]) =>
        runPromise(
          profbenchJudgeScorer(state(completion, metadata), { text: "" })
        )
      )
    );
    expect(scores.map((s) => s.value)).toEqual([
      ScoreValue.Correct,
      ScoreValue.Incorrect,
      ScoreValue.Correct,
    ]);
    const result = {
      sampleScores: scores.map((score, i) => ({
        sampleId: `s${i}`,
        epoch: 0,
        score,
      })),
    } as unknown as RunResult;
    const [run] = PROFBENCH_JUDGE_BENCHMARK.runLevelScores?.(result) ?? [];
    expect(run?.metrics["bias:grok4"]).toEqual({ value: 1 });
    const partial = {
      sampleScores: result.sampleScores.slice(0, 2),
    } as unknown as RunResult;
    const [partialRun] =
      PROFBENCH_JUDGE_BENCHMARK.runLevelScores?.(partial) ?? [];
    expect(partialRun?.metrics["mf1_bi"]).toBeUndefined();
    expect(run?.metrics["bias_index"]).toEqual({ value: 1 });
    expect(run?.metrics["mf1_bi"]?.value).toBeCloseTo(
      (run?.metrics["macro_f1"]?.value ?? 0) - 1
    );
  });
});
