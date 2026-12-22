import { Service } from "effect/Context";
import { TaggedError } from "effect/Data";
import type { Effect } from "effect/Effect";
import {
  catch as catch_,
  fail,
  flatMap,
  forEach,
  gen,
  map,
  retry,
  serviceOption,
  succeed,
  sync,
  tryPromise,
} from "effect/Effect";
import { isNone } from "effect/Option";
import * as Result from "effect/Result";
import {
  max,
  recurs,
  setInputType,
  spaced,
  while as while_,
} from "effect/Schedule";

import { unknownErrorToString } from "../internal/errors";
import { definedValues, isDefinedAndNotNull } from "../internal/guards";
import { wLog } from "../internal/log";
import { parseSchema, z } from "../internal/zod";
import type { ApiKey } from "../providers/api-key";
import { resolveApiKey } from "../providers/api-key";
import { filterTraceHeaders } from "../runner/trace-headers";
import type { GenerationIdEntry } from "./generation-ids";
import { getCollectedGenerationIdEntries } from "./generation-ids";

export interface ReplayedUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly reasoningTokens: number;
  readonly totalCost: number;
  readonly generationTimeMs: number;
}

export interface ResolvedSourceGeneration {
  readonly sourceId: string;
  readonly usage?: ReplayedUsage;
}

export interface GenerationResolverService {
  readonly resolveSourceGeneration: (
    generationId: string,
    options?: { readonly includeUsage?: boolean }
  ) => Effect<ResolvedSourceGeneration | undefined>;
}

export class GenerationResolver extends Service<
  GenerationResolver,
  GenerationResolverService
>()("@openrouter/bench-harness/generation-resolver") {}

const GenerationLookupSchema = z.object({
  data: z.object({
    response_cache_source_id: z.string().nullish(),
    native_tokens_prompt: z.number().nullish(),
    native_tokens_completion: z.number().nullish(),
    native_tokens_reasoning: z.number().nullish(),
    total_cost: z.number().nullish(),
    generation_time: z.number().nullish(),
  }),
});

type GenerationLookupData = z.infer<typeof GenerationLookupSchema>["data"];

class GenerationLookupError extends TaggedError("GenerationLookupError")<{
  readonly message: string;
  readonly retryable: boolean;
}> {}

function isRetryableLookupStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 429 || status >= 500;
}

export interface GenerationResolverConfig {
  readonly apiKey: ApiKey;
  readonly baseUrl?: string;
  readonly pollIntervalMs?: number;
  readonly maxAttempts?: number;
  readonly traceHeaders?: Readonly<Record<string, string>>;
}

const DEFAULT_POLL_INTERVAL_MS = 5000;
const DEFAULT_MAX_ATTEMPTS = 12;
const RESOLVE_CONCURRENCY = 8;

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, "");
  return trimmed.endsWith("/api/v1") ? trimmed : `${trimmed}/api/v1`;
}

function usageFromLookup(
  data: GenerationLookupData,
  generationId: string
): ReplayedUsage {
  const hasUsageFields =
    isDefinedAndNotNull(data.native_tokens_prompt) ||
    isDefinedAndNotNull(data.native_tokens_completion) ||
    isDefinedAndNotNull(data.total_cost);
  if (!hasUsageFields) {
    wLog("Source generation has no usage fields, folding zeros", {
      generation_id: generationId,
    });
  }
  const inputTokens = data.native_tokens_prompt ?? 0;
  const outputTokens = data.native_tokens_completion ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    reasoningTokens: data.native_tokens_reasoning ?? 0,
    totalCost: data.total_cost ?? 0,
    generationTimeMs: data.generation_time ?? 0,
  };
}

export function makeOpenRouterGenerationResolver(
  config: GenerationResolverConfig
): GenerationResolverService {
  const baseUrl = normalizeBaseUrl(config.baseUrl ?? "https://openrouter.ai");
  const traceHeaders = filterTraceHeaders(config.traceHeaders);
  const pollIntervalMs = config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const maxAttempts = config.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const pollSchedule = (attempts: number) =>
    max([
      spaced(`${pollIntervalMs} millis`),
      recurs(Math.max(attempts - 1, 0)),
    ]).pipe(
      setInputType<GenerationLookupError>(),
      while_(({ input }) => input.retryable)
    );
  const lookupOnce = (
    generationId: string
  ): Effect<GenerationLookupData, GenerationLookupError> =>
    tryPromise({
      try: async (
        signal
      ): Promise<{ readonly status: number } | { readonly json: unknown }> => {
        const response = await fetch(
          `${baseUrl}/generation?id=${encodeURIComponent(generationId)}`,
          {
            headers: {
              ...traceHeaders,
              Authorization: `Bearer ${await resolveApiKey(config.apiKey)}`,
            },
            redirect: "error",
            signal,
          }
        );
        if (!response.ok) {
          await response.body?.cancel();
          return { status: response.status };
        }
        return { json: (await response.json()) as unknown };
      },
      catch: (cause) =>
        new GenerationLookupError({
          message: unknownErrorToString(cause),
          retryable: true,
        }),
    }).pipe(
      flatMap((result) => {
        if ("status" in result) {
          return fail(
            new GenerationLookupError({
              message: `generation lookup returned ${result.status}`,
              retryable: isRetryableLookupStatus(result.status),
            })
          );
        }
        const parsed = parseSchema(GenerationLookupSchema, result.json);
        return Result.isFailure(parsed)
          ? fail(
              new GenerationLookupError({
                message: unknownErrorToString(parsed.failure),
                retryable: false,
              })
            )
          : succeed(parsed.success.data);
      })
    );
  const lookupGeneration = (
    generationId: string
  ): Effect<GenerationLookupData, GenerationLookupError> =>
    lookupOnce(generationId).pipe(retry(pollSchedule(maxAttempts)));
  const lookupSourceUsage = (
    sourceId: string
  ): Effect<ReplayedUsage | undefined> =>
    lookupGeneration(sourceId).pipe(
      map((data): ReplayedUsage | undefined => usageFromLookup(data, sourceId)),
      catch_((error) =>
        sync(() => {
          wLog("Failed to fetch source generation usage", {
            generation_id: sourceId,
            error: error.message,
          });
          return undefined;
        })
      )
    );
  return {
    resolveSourceGeneration: (generationId, options) =>
      lookupGeneration(generationId).pipe(
        flatMap((data) => {
          const dummySourceId = data.response_cache_source_id;
          const sourceId =
            dummySourceId === null ||
            dummySourceId === undefined ||
            dummySourceId.length === 0
              ? generationId
              : dummySourceId;
          if (options?.includeUsage === false) {
            return succeed<ResolvedSourceGeneration>({ sourceId });
          }
          if (sourceId === generationId) {
            return succeed<ResolvedSourceGeneration>({
              sourceId,
              usage: usageFromLookup(data, generationId),
            });
          }
          return lookupSourceUsage(sourceId).pipe(
            map((usage): ResolvedSourceGeneration =>
              definedValues({
                sourceId,
                usage,
              })
            )
          );
        }),
        catch_((error) =>
          sync(() => {
            wLog("Failed to resolve cache-hit source generation", {
              generation_id: generationId,
              error: error.message,
            });
            return undefined;
          })
        )
      ),
  };
}

export interface ResolvedGenerations {
  readonly ids: readonly string[];
  readonly replayedUsage?: ReplayedUsage;
}

interface ResolvedEntry {
  readonly id: string;
  readonly usage?: ReplayedUsage;
}

function resolveEntry(
  entry: GenerationIdEntry,
  resolver: GenerationResolverService
): Effect<ResolvedEntry> {
  if (entry.isResolvedSource && !entry.countsTowardUsage) {
    return succeed({ id: entry.id });
  }
  return entry.isCacheHit
    ? resolver
        .resolveSourceGeneration(entry.id, {
          includeUsage: entry.countsTowardUsage,
        })
        .pipe(
          map((resolved): ResolvedEntry =>
            resolved === undefined
              ? { id: entry.id }
              : definedValues({
                  id: resolved.sourceId,
                  usage: resolved.usage,
                })
          )
        )
    : succeed({ id: entry.id });
}

function sumReplayedUsage(
  acc: ReplayedUsage | undefined,
  usage: ReplayedUsage | undefined
): ReplayedUsage | undefined {
  if (usage === undefined) {
    return acc;
  }
  if (acc === undefined) {
    return usage;
  }
  return {
    inputTokens: acc.inputTokens + usage.inputTokens,
    outputTokens: acc.outputTokens + usage.outputTokens,
    totalTokens: acc.totalTokens + usage.totalTokens,
    reasoningTokens: acc.reasoningTokens + usage.reasoningTokens,
    totalCost: acc.totalCost + usage.totalCost,
    generationTimeMs: acc.generationTimeMs + usage.generationTimeMs,
  };
}

export const resolveCollectedGenerations: Effect<ResolvedGenerations> = gen(
  function* () {
    const entries = yield* getCollectedGenerationIdEntries;
    const resolver = yield* serviceOption(GenerationResolver);
    if (isNone(resolver) || entries.every((entry) => !entry.isCacheHit)) {
      return { ids: entries.map((entry) => entry.id) };
    }
    const resolved = yield* forEach(
      entries,
      (entry) => resolveEntry(entry, resolver.value),
      { concurrency: RESOLVE_CONCURRENCY }
    );
    let replayedUsage: ReplayedUsage | undefined;
    for (const entry of resolved) {
      replayedUsage = sumReplayedUsage(replayedUsage, entry.usage);
    }
    return definedValues({
      ids: resolved.map((entry) => entry.id),
      replayedUsage,
    });
  }
);
