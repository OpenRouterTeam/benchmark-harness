import { describe, expect, it } from "bun:test";

import type { ResponsesRequest } from "@openrouter/sdk/models";
import { runPromise, succeed } from "effect/Effect";
import * as Result from "effect/Result";

import { ScoreValue } from "../../harness/core";
import type { TaskState } from "../../harness/core";
import type { RunResult } from "../../harness/run";
import type {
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
  decisionsJudgeSolver,
  parseJudgeVerdict,
  profbenchJudgeScorer,
} from "./judge";
import { macroF1 } from "./metrics";

const YES = '{"met":true}';
const NO = '{"met":false}';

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

  it("reads the met field and rejects free-text verdicts", () => {
    expect(parseJudgeVerdict('{"met":true}')).toEqual(Result.succeed(true));
    expect(parseJudgeVerdict('{"met":false}')).toEqual(Result.succeed(false));
    expect(Result.isFailure(parseJudgeVerdict("**Yes**"))).toBe(true);
    expect(Result.isFailure(parseJudgeVerdict(""))).toBe(true);
    expect(Result.isFailure(parseJudgeVerdict('{"met":"yes"}'))).toBe(true);
  });

  it("grades each criterion and reports domain and type scores", async () => {
    const sent: ResponsesRequest[] = [];
    const responses: ResponsesService = {
      send: (body) => {
        sent.push(body);
        return succeed(
          judgeResult(JSON.stringify(body.input).includes("DCF") ? YES : NO)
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
        return succeed(judgeResult(YES));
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
    expect(sent[0]?.text?.format).toMatchObject({
      type: "json_schema",
      name: "profbench_verdict",
    });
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

  it("skips a sample whose reply is not a structured verdict", async () => {
    const score = await runPromise(
      profbenchJudgeScorer(
        state("**Yes**", {
          domain: "Finance MBA",
          responseModel: "o3",
          types: ["Reasoning"],
          humanLabel: true,
        }),
        { text: "" }
      )
    );
    expect(score.value).toBe(ScoreValue.Skipped);
  });

  it("scores agreement and subtracts the bias index", async () => {
    const meta = (responseModel: string, humanLabel: boolean) => ({
      domain: "Finance MBA",
      responseModel,
      types: ["Reasoning"],
      humanLabel,
    });
    const cases = [
      [YES, meta("o3", true)],
      [YES, meta("grok4", false)],
      [NO, meta("r1-0528", false)],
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

describe("profbench_judge decisions solver", () => {
  const meta = {
    domain: "Finance MBA",
    responseModel: "o3",
    types: [],
    humanLabel: true,
    decisionsInstructions: "Does the response satisfy this criterion: X?",
  };
  const sample = {
    id: "s",
    input: "Response:\n\nr",
    target: { text: "" },
    metadata: meta,
  };
  const usage = { inputTokens: 10, outputTokens: 0, totalCost: 0.001 };

  async function solve(
    answer: Parameters<typeof decisionsJudgeSolver>[0] extends (
      ...args: never[]
    ) => infer R
      ? R
      : never
  ) {
    const seen: string[] = [];
    const solver = decisionsJudgeSolver((stateText, instructions) => {
      seen.push(stateText, instructions);
      return answer;
    });
    const solved = await runPromise(
      solver({ sample, messages: [], completed: false }) as never
    );
    return { solved: solved as TaskState, seen };
  }

  it("sends the report as state and the criterion as instructions", async () => {
    const { seen } = await solve(
      succeed({ answer: { kind: "noul", probability: 0.7 }, usage })
    );
    expect(seen).toEqual([sample.input, meta.decisionsInstructions]);
  });

  it("marks met at P(true) >= 0.5 and records cost", async () => {
    const { solved } = await solve(
      succeed({ answer: { kind: "noul", probability: 0.5 }, usage })
    );
    expect(JSON.parse(solved.output?.completion ?? "")).toEqual({
      met: true,
      probability: 0.5,
    });
    expect(solved.output?.usage?.totalCost).toBe(0.001);
    const score = await runPromise(profbenchJudgeScorer(solved, sample.target));
    expect(score.value).toBe(ScoreValue.Correct);
  });

  it("records the decisions call latency as generation time", async () => {
    const { solved } = await solve(
      succeed({
        answer: { kind: "noul", probability: 0.7 },
        usage,
        latencyMs: 420,
      })
    );
    expect(solved.output?.generationTimeMs).toBe(420);
  });

  it("marks not met below 0.5", async () => {
    const { solved } = await solve(
      succeed({ answer: { kind: "noul", probability: 0.49 }, usage })
    );
    const score = await runPromise(profbenchJudgeScorer(solved, sample.target));
    expect(score.answer).toBe("No");
  });

  it("skips a refusal instead of counting it as not met", async () => {
    const { solved } = await solve(
      succeed({ answer: { kind: "refusal" }, usage })
    );
    const score = await runPromise(profbenchJudgeScorer(solved, sample.target));
    expect(score.value).toBe(ScoreValue.Skipped);
  });
});
