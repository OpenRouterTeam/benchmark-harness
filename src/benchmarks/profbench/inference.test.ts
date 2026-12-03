import { describe, expect, it } from "bun:test";

import { inferenceFromConfig } from "./inference";

describe("inferenceFromConfig", () => {
  it("forwards router pinning", () => {
    expect(inferenceFromConfig({ pinModel: true }).pinModel).toBe(true);
  });
});
