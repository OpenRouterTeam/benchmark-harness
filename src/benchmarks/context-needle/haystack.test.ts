import { describe, expect, it } from "bun:test";

import { buildHaystack, ladderTargets } from "./haystack";

describe("ladderTargets", () => {
  it("doubles from the first rung and ends at the filled window", () => {
    expect(ladderTargets(262_144)).toEqual([32_768, 65_536, 131_072, 235_929]);
  });

  it("returns only the top rung when the window is below the first rung", () => {
    expect(ladderTargets(32_000)).toEqual([28_800]);
  });
});

describe("buildHaystack", () => {
  const haystack = buildHaystack({
    targetTokens: 9000,
    tokensPerRecord: 45,
    seed: 7,
  });

  it("is deterministic in its seed", () => {
    expect(
      buildHaystack({ targetTokens: 9000, tokensPerRecord: 45, seed: 7 })
    ).toEqual(haystack);
    expect(
      buildHaystack({ targetTokens: 9000, tokensPerRecord: 45, seed: 8 }).codes
    ).not.toEqual(haystack.codes);
  });

  it("never reuses a code within a haystack", () => {
    for (let seed = 0; seed < 2000; seed++) {
      const { codes } = buildHaystack({
        targetTokens: 270,
        tokensPerRecord: 45,
        seed,
      });
      expect(new Set(codes).size).toBe(codes.length);
    }
  });

  it("plants each code once at 1%, 50% and 99% depth", () => {
    const lines = haystack.prompt.split("\n");
    expect(haystack.records).toBe(200);
    const positions = haystack.codes.map((code) => {
      const at = lines.findIndex((line) => line.includes(code));
      expect(lines.filter((line) => line.includes(code))).toHaveLength(1);
      return at;
    });
    expect(positions).toEqual([3, 102, 201]);
  });
});
