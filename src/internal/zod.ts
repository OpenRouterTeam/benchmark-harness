import * as Result from "effect/Result";
import type { ZodError, ZodType } from "zod";
import { z } from "zod";
export { z };

export type ZodShape<T> = {
  [key in keyof T]: ZodType<T[key]>;
};

export function parseSchema<Input, Output>(
  schema: ZodType<Output, Input>,
  value: unknown
): Result.Result<Output, ZodError> {
  const ret = schema.safeParse(value);
  if (!ret.success) {
    return Result.fail(ret.error);
  }
  return Result.succeed(ret.data);
}

export function parseOrThrow<Input, Output>(
  schema: ZodType<Output, Input>,
  value: unknown,
  label: string
): Output {
  const ret = schema.safeParse(value);
  if (!ret.success) {
    throw new TypeError(`${label}: ${firstZodIssueMessage(ret.error)}`);
  }
  return ret.data;
}

export function firstZodIssueMessage(error: ZodError): string {
  const issue = error.issues[0];
  if (!issue) {
    return error.message;
  }
  const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
  return `${path}${issue.message}`;
}

export function zInt(): z.ZodNumber {
  return z.number().int();
}

export function zDefaultedText(
  defaultValue: string
): z.ZodDefault<z.ZodPreprocess<z.ZodDefault<z.ZodString>>> {
  return z
    .preprocess(
      (value) =>
        typeof value === "string" && value.trim() === "" ? undefined : value,
      z.string().default(defaultValue)
    )
    .default(defaultValue);
}
