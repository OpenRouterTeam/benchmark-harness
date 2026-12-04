import { isRecord } from "./guards";

export type JsonSchema = Readonly<Record<string, unknown>>;

export function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  if (typeof value === "string") {
    return `string ${JSON.stringify(value)}`;
  }
  return typeof value;
}

export function matchesType(value: unknown, type: unknown): boolean {
  switch (type) {
    case "string": {
      return typeof value === "string";
    }
    case "number": {
      return typeof value === "number" && Number.isFinite(value);
    }
    case "integer": {
      return typeof value === "number" && Number.isInteger(value);
    }
    case "boolean": {
      return typeof value === "boolean";
    }
    case "null": {
      return value === null;
    }
    case "array": {
      return Array.isArray(value);
    }
    case "object": {
      return isRecord(value) && !Array.isArray(value);
    }
    default: {
      return false;
    }
  }
}

export function schemaAt(
  schema: JsonSchema,
  key: string
): JsonSchema | undefined {
  const value = schema[key];
  return isRecord(value) ? value : undefined;
}
