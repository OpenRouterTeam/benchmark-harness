import { succeed } from "effect/Effect";

import { ScoreValue } from "../../harness/core";
import type { ScorerService } from "../../harness/scorer";
import { NEEDLE_DEPTHS } from "./haystack";

export function parseNeedleTarget(text: string): readonly string[] {
  const parsed: unknown = JSON.parse(text);
  if (
    !Array.isArray(parsed) ||
    parsed.length !== NEEDLE_DEPTHS.length ||
    !parsed.every((code) => typeof code === "string")
  ) {
    throw new TypeError("context_needle target must be a JSON array of codes");
  }
  return parsed;
}

export const contextNeedleScorer: ScorerService = (state, target) => {
  const completion = state.output?.completion ?? "";
  const codes = parseNeedleTarget(target.text);
  const hits = codes.map((code) => completion.includes(code));
  const found = hits.filter(Boolean).length;
  return succeed({
    value: found === codes.length ? ScoreValue.Correct : ScoreValue.Incorrect,
    answer: completion,
    explanation: `recalled ${found}/${codes.length} needles`,
    metadata: {
      found,
      hits: Object.fromEntries(
        NEEDLE_DEPTHS.map((depth, i) => [String(depth), hits[i]!])
      ),
      targetTokens: state.sample.metadata?.["targetTokens"],
      inputTokens: state.output?.usage?.inputTokens ?? null,
    },
  });
};
