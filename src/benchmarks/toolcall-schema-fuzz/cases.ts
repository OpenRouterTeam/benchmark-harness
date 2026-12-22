import { TOOLCALL_SCHEMA_FUZZ_REALISTIC_CASES } from "./realistic/wordings";
import type { ToolCallSchemaFuzzCase } from "./tool-case";

export function toolCallSchemaFuzzCases(): readonly ToolCallSchemaFuzzCase[] {
  return TOOLCALL_SCHEMA_FUZZ_REALISTIC_CASES;
}

export type CaseLookup = ReadonlyMap<string, ToolCallSchemaFuzzCase>;

export function caseLookup(
  cases: readonly ToolCallSchemaFuzzCase[]
): CaseLookup {
  return new Map(cases.map((entry) => [entry.id, entry]));
}
