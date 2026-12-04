import { describe, expect, it } from "bun:test";

import { selectUserToolDefinitions } from "./solver";
describe("bankingSolver", () => {
  it("grants only the user tools declared by the task", () => {
    const definitions = selectUserToolDefinitions([
      "apply_for_credit_card",
      "call_discoverable_user_tool",
    ]);
    expect(definitions.map((definition) => definition.function.name)).toEqual([
      "apply_for_credit_card",
      "call_discoverable_user_tool",
    ]);
  });
});
