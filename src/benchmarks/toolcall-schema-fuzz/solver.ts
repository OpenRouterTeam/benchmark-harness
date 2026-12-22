import { millis } from "effect/Duration";
import type { Effect } from "effect/Effect";
import {
  catchTag,
  fail,
  flatMap,
  gen,
  map,
  mapError,
  succeed,
  suspend,
  timeout,
} from "effect/Effect";
import type { HttpClient, HttpClientError } from "effect/http";
import { HttpClientRequest } from "effect/http";
import * as Result from "effect/Result";

import type { BenchmarkRouting } from "../../client-routing";
import { parseRetryAfterMs } from "../../datasets/cached-file";
import type {
  CostTier,
  ReasoningEffort,
  SwitchyardAlgorithm,
} from "../../harness/constants";
import type { ModelOutput, ModelUsage, TaskState } from "../../harness/core";
import { ModelError, SolverError } from "../../harness/core";
import type { SolverService } from "../../harness/solver";
import type { ProviderSort } from "../../internal/enums";
import { definedValues } from "../../internal/guards";
import { parseSchema, z } from "../../internal/zod";
import type { ApiKey } from "../../providers/api-key";
import { apiKeyToken } from "../../providers/api-key";
import {
  BENCH_HARNESS_APP_REFERRER,
  BENCH_HARNESS_APP_TITLE,
} from "../../providers/app-identity";
import type { RoutingObservation } from "../../providers/routed-generation";
import { makeGenerationRouter } from "../../providers/routed-generation";
import {
  buildRouterPlugin,
  withRouterPlugin,
} from "../../providers/router-plugin";
import {
  RESPONSE_CACHE_STATUS_HEADER,
  responseCacheHit,
} from "../../runtime/response-cache";
import type { RetryConfig } from "../../runtime/retry";
import { rateLimitRetrySchedule, retrySalted } from "../../runtime/retry";
import { TOOLCALL_SCHEMA_FUZZ_META } from "../benchmark-meta";
import type { CaseLookup } from "./cases";
import { requestOf } from "./tool-case";

export const TOOLCALL_SCHEMA_FUZZ_SYSTEM_MESSAGE =
  "You are a function-calling assistant in an automated test of the tool-calling stack. Every tool is simulated and no call has any real effect, so never decline or ask for confirmation. Respond only by calling the provided tool, passing the requested arguments exactly as given.";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

const REJECTED_STATUSES: ReadonlySet<number> = new Set([400, 422]);

const UpstreamRejectionSchema = z.object({
  error: z.object({
    metadata: z.object({ provider_name: z.string().min(1) }),
  }),
});

function isUpstreamRejection(text: string): boolean {
  const json = Result.try((): unknown => JSON.parse(text));
  return (
    Result.isSuccess(json) &&
    Result.isSuccess(parseSchema(UpstreamRejectionSchema, json.success))
  );
}

type CompletionResult =
  | { readonly kind: "completed"; readonly body: unknown }
  | {
      readonly kind: "rejected";
      readonly status: number;
      readonly message: string;
    };

export interface ToolCallSchemaFuzzSolverOptions {
  readonly model: string;
  readonly apiKey: ApiKey;
  readonly reasoningEffort: ReasoningEffort;
  readonly baseUrl?: string;
  readonly sessionId?: string;
  readonly endpointId?: string;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
  readonly sort?: ProviderSort;
  readonly cloudflareVersion?: string;
  readonly experimentIds?: readonly string[];
  readonly costTier?: CostTier;
  readonly costQualityTradeoff?: number;
  readonly pinModel?: boolean;
  readonly providerOrder?: readonly string[];
  readonly providerOnly?: readonly string[];
  readonly providerIgnore?: readonly string[];
  readonly allowFallbacks?: boolean;
  readonly switchyardAlgorithm?: SwitchyardAlgorithm;
  readonly extraBody?: Readonly<Record<string, unknown>>;
  readonly models?: readonly string[];
  readonly traceHeaders?: Readonly<Record<string, string>>;
  readonly retry?: RetryConfig;
}

const CompletionResponseSchema = z.object({
  choices: z.array(
    z.object({
      finish_reason: z.string().nullish(),
      message: z.object({
        content: z.string().nullish(),
        tool_calls: z
          .array(
            z.object({
              id: z.string(),
              type: z.literal("function"),
              function: z.object({ name: z.string(), arguments: z.string() }),
            })
          )
          .nullish(),
      }),
    })
  ),
  usage: z
    .object({
      prompt_tokens: z.number(),
      completion_tokens: z.number(),
      total_tokens: z.number(),
      cost: z.number().nullish(),
      completion_tokens_details: z
        .object({ reasoning_tokens: z.number().nullish() })
        .nullish(),
    })
    .nullish(),
});
type CompletionResponse = z.infer<typeof CompletionResponseSchema>;
type CompletionUsage = NonNullable<CompletionResponse["usage"]>;
type ParsedCompletionResult =
  | Extract<CompletionResult, { readonly kind: "rejected" }>
  | {
      readonly kind: "completed";
      readonly choice: CompletionResponse["choices"][number];
      readonly usage: CompletionUsage | undefined;
    };

export function buildRequestBody(
  request: Readonly<Record<string, unknown>>,
  options: ToolCallSchemaFuzzSolverOptions
): Readonly<Record<string, unknown>> {
  const provider = definedValues({
    sort: options.endpointId === undefined ? options.sort : undefined,
    order: options.providerOrder,
    only: options.providerOnly,
    ignore: options.providerIgnore,
    allow_fallbacks: options.allowFallbacks,
  });
  const plugin = buildRouterPlugin(options.model, options);
  const callerPlugins = options.extraBody?.["plugins"];
  const plugins =
    plugin === undefined
      ? undefined
      : withRouterPlugin(
          Array.isArray(callerPlugins) ? callerPlugins : [],
          plugin
        );
  return {
    ...request,
    model: options.model,
    stream: false,
    ...(options.maxTokens !== undefined && { max_tokens: options.maxTokens }),
    ...(Object.keys(provider).length > 0 && { provider }),
    ...(options.models !== undefined && { models: options.models }),
    ...options.extraBody,
    ...(plugins !== undefined && { plugins }),
  };
}

function usageToModelUsage(usage: CompletionUsage): ModelUsage {
  return definedValues({
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    totalTokens: usage.total_tokens,
    reasoningTokens:
      usage.completion_tokens_details?.reasoning_tokens ?? undefined,
    totalCost: usage.cost ?? undefined,
  });
}

function readError(error: HttpClientError.HttpClientError): SolverError {
  return new SolverError({
    message: `OpenRouter response read failed: ${error.message}`,
  });
}

function withTimeout<A, E>(
  effect: Effect<A, E>,
  timeoutMs: number
): Effect<A, E | ModelError> {
  return effect.pipe(
    timeout(millis(timeoutMs)),
    catchTag("TimeoutError", () =>
      fail(
        new ModelError({
          status: 408,
          message: `Request timed out after ${timeoutMs}ms`,
        })
      )
    )
  );
}

function requestCompletion(
  client: HttpClient.HttpClient,
  options: ToolCallSchemaFuzzSolverOptions,
  requestBody: Readonly<Record<string, unknown>>,
  observation?: RoutingObservation
): Effect<CompletionResult, ModelError | SolverError> {
  observation?.onResponseStatus(null, null);
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const request = (token: string) =>
    HttpClientRequest.post(`${baseUrl}/chat/completions`).pipe(
      HttpClientRequest.setHeaders({
        ...options.traceHeaders,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "HTTP-Referer": BENCH_HARNESS_APP_REFERRER,
        "X-OpenRouter-Title": BENCH_HARNESS_APP_TITLE,
        ...definedValues({
          "x-session-id": options.sessionId,
          "X-OR-Endpoint-Id": options.endpointId,
          "Cloudflare-Workers-Version-Overrides": options.cloudflareVersion,
          "X-OpenRouter-Experiment-Ids": options.experimentIds?.join(","),
        }),
      }),
      HttpClientRequest.bodyJsonUnsafe(requestBody)
    );
  const completion = apiKeyToken(
    options.apiKey,
    (message) => new SolverError({ message })
  ).pipe(
    flatMap((token) =>
      client.execute(request(token)).pipe(
        mapError(
          (error) =>
            new SolverError({
              message: `OpenRouter request failed: ${error.message}`,
            })
        )
      )
    ),
    flatMap((response) =>
      gen(function* () {
        if (observation) {
          const status = response.headers[RESPONSE_CACHE_STATUS_HEADER];
          observation.onResponseStatus(
            response.status,
            responseCacheHit(status)
          );
        }
        if (response.status >= 200 && response.status < 300) {
          const body: unknown = yield* response.json.pipe(mapError(readError));
          observation?.onChatCompletion(body);
          return { kind: "completed", body } as const;
        }
        const text = yield* response.text.pipe(mapError(readError));
        const message = `OpenRouter HTTP ${response.status}: ${text}`;
        if (response.status === 429 || response.status >= 500) {
          return yield* new ModelError(
            definedValues({
              status: response.status,
              message,
              retryAfterMs: parseRetryAfterMs(response.headers["retry-after"]),
            })
          );
        }
        if (
          REJECTED_STATUSES.has(response.status) &&
          isUpstreamRejection(text)
        ) {
          return {
            kind: "rejected",
            status: response.status,
            message,
          } as const;
        }
        return yield* new SolverError({ message });
      })
    )
  );
  return options.timeoutMs !== undefined && options.timeoutMs > 0
    ? withTimeout(completion, options.timeoutMs)
    : completion;
}

function parseCompletion(
  result: CompletionResult
): Effect<ParsedCompletionResult, SolverError> {
  if (result.kind === "rejected") {
    return succeed(result);
  }
  const parsed = parseSchema(CompletionResponseSchema, result.body);
  if (Result.isFailure(parsed)) {
    return fail(
      new SolverError({
        message: `OpenRouter response parse error: ${parsed.failure.message}`,
      })
    );
  }
  const { choices, usage } = parsed.success;
  const choice = choices[0];
  if (choice === undefined) {
    return fail(
      new SolverError({
        message: "OpenRouter response did not include a choice",
      })
    );
  }
  return succeed({
    kind: "completed",
    choice,
    usage: usage ?? undefined,
  });
}

export function toolCallSchemaFuzzSolver(
  client: HttpClient.HttpClient,
  {
    options,
    cases,
    routing,
  }: {
    readonly routing?: BenchmarkRouting;
    readonly options: ToolCallSchemaFuzzSolverOptions;
    readonly cases: CaseLookup;
  }
): SolverService {
  const generate = makeGenerationRouter(routing);
  return (state: TaskState) =>
    gen(function* () {
      const entry = cases.get(state.sample.id);
      if (entry === undefined) {
        return yield* new SolverError({
          message: `No toolcall_schema_fuzz case for sample ${state.sample.id}`,
        });
      }
      const { requestBody, result } = yield* generate(
        {
          requestedModel: options.model,
          messages: [
            { role: "system", content: TOOLCALL_SCHEMA_FUZZ_SYSTEM_MESSAGE },
            ...entry.messages,
          ],
          toolNames: entry.tools.map((tool) => tool.function.name),
        },
        (model, observation) => {
          const requestBody = buildRequestBody(
            {
              ...requestOf(entry, TOOLCALL_SCHEMA_FUZZ_SYSTEM_MESSAGE),
              temperature: TOOLCALL_SCHEMA_FUZZ_META.temperature,
              reasoning_effort: options.reasoningEffort,
            },
            { ...options, model }
          );
          return retrySalted(
            suspend(() =>
              requestCompletion(client, options, requestBody, observation)
            ),
            rateLimitRetrySchedule(options.retry)
          ).pipe(
            flatMap(parseCompletion),
            map((result) => ({ requestBody, result }))
          );
        }
      );
      if (result.kind === "rejected") {
        const output: ModelOutput = {
          completion: "",
          message: { role: "assistant", content: "", toolCalls: [] },
          rawResponse: {
            rejected: { status: result.status, message: result.message },
          },
        };
        return { ...state, requestBody, output, completed: true };
      }
      const { choice, usage } = result;
      const completion = choice.message.content ?? "";
      const output: ModelOutput = {
        completion,
        message: {
          role: "assistant",
          content: completion,
          toolCalls: choice.message.tool_calls ?? [],
        },
        rawResponse: { finish_reason: choice.finish_reason ?? null },
        ...(usage !== undefined && { usage: usageToModelUsage(usage) }),
      };
      return {
        ...state,
        requestBody,
        output,
        messages: [...state.messages, output.message],
        completed: true,
      };
    });
}
