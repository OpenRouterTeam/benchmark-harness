import type { Effect } from "effect/Effect";
import { fail, flatMap, gen, mapError, succeed } from "effect/Effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Result from "effect/Result";

import { definedValues } from "../internal/guards";
import { parseSchema, z } from "../internal/zod";
import type { ApiKey } from "../providers/api-key";
import { apiKeyToken } from "../providers/api-key";

export const DEFAULT_OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

export interface DecisionsTarget {
  readonly apiKey: ApiKey;
  readonly baseUrl?: string;
}

export interface DecisionChoiceQuestion {
  readonly type: "choice";
  readonly instructions: string;
  readonly criteria: Readonly<Record<string, string>>;
}

export class DecisionsError extends Error {
  readonly _tag = "DecisionsError";
  override readonly name = "DecisionsError";
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export interface DecisionNoulQuestion {
  readonly type: "noul";
  readonly instructions: string;
}

export interface DecisionsUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalCost?: number;
}

export type DecisionNoulAnswer =
  | { readonly kind: "noul"; readonly probability: number }
  | { readonly kind: "refusal" };

const NoulResponseSchema = z.object({
  answers: z.record(
    z.string(),
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("noul"), noul: z.number().min(0).max(1) }),
      z.object({ type: z.literal("refusal") }),
    ])
  ),
  usage: z.object({
    input_tokens: z.number(),
    output_tokens: z.number(),
    cost: z.number().optional(),
  }),
});

const DecisionsResponseSchema = z.object({
  answers: z.record(
    z.string(),
    z.object({ probabilities: z.record(z.string(), z.number()) })
  ),
});

export function decisionsUrl(baseUrl?: string): string {
  const trimmed = (baseUrl ?? DEFAULT_OPENROUTER_BASE_URL).replace(/\/+$/, "");
  const base = trimmed.endsWith("/api/v1") ? trimmed : `${trimmed}/api/v1`;
  return new URL("../alpha/decisions", `${base}/`).toString();
}

function postDecisions(
  client: HttpClient.HttpClient,
  target: DecisionsTarget,
  body: Readonly<Record<string, unknown>>
): Effect<unknown, DecisionsError> {
  const request = (token: string) =>
    HttpClientRequest.post(decisionsUrl(target.baseUrl)).pipe(
      HttpClientRequest.setHeaders({
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      }),
      HttpClientRequest.bodyJsonUnsafe(body)
    );
  return apiKeyToken(
    target.apiKey,
    (message) => new DecisionsError(message)
  ).pipe(
    flatMap((token) =>
      client
        .execute(request(token))
        .pipe(
          mapError(
            (error) =>
              new DecisionsError(`decisions request failed: ${error.message}`)
          )
        )
    ),
    flatMap((response) =>
      gen(function* () {
        if (response.status < 200 || response.status >= 300) {
          const text = yield* response.text.pipe(mapError(readError));
          return yield* fail(
            new DecisionsError(
              `decisions HTTP ${response.status}: ${text.slice(0, 300)}`,
              response.status
            )
          );
        }
        const json: unknown = yield* response.json.pipe(mapError(readError));
        return json;
      })
    )
  );
}

export function decisionChoiceProbabilities(
  client: HttpClient.HttpClient,
  target: DecisionsTarget,
  model: string,
  state: Readonly<Record<string, string>>,
  question: DecisionChoiceQuestion
): Effect<Readonly<Record<string, number>>, DecisionsError> {
  return postDecisions(client, target, {
    model,
    state,
    questions: { level: question },
  }).pipe(
    flatMap((body) => {
      const parsed = parseSchema(DecisionsResponseSchema, body);
      if (Result.isFailure(parsed)) {
        return fail(new DecisionsError("decisions response had no answers"));
      }
      const level = parsed.success.answers["level"];
      return level === undefined
        ? fail(new DecisionsError("decisions response had no level answer"))
        : succeed(level.probabilities);
    })
  );
}

export function decisionNoul(
  client: HttpClient.HttpClient,
  target: DecisionsTarget,
  model: string,
  state: string,
  question: DecisionNoulQuestion
): Effect<
  { readonly answer: DecisionNoulAnswer; readonly usage: DecisionsUsage },
  DecisionsError
> {
  return postDecisions(client, target, {
    model,
    state,
    questions: { answer: question },
  }).pipe(
    flatMap((body) => {
      const parsed = parseSchema(NoulResponseSchema, body);
      if (Result.isFailure(parsed)) {
        return fail(
          new DecisionsError("decisions response had no noul answer")
        );
      }
      const answer = parsed.success.answers["answer"];
      if (answer === undefined) {
        return fail(new DecisionsError("decisions response had no answer"));
      }
      const { usage } = parsed.success;
      return succeed({
        answer:
          answer.type === "noul"
            ? { kind: "noul" as const, probability: answer.noul }
            : { kind: "refusal" as const },
        usage: definedValues({
          inputTokens: usage.input_tokens,
          outputTokens: usage.output_tokens,
          totalCost: usage.cost,
        }),
      });
    })
  );
}

function readError(error: { readonly message: string }): DecisionsError {
  return new DecisionsError(`decisions response unreadable: ${error.message}`);
}
