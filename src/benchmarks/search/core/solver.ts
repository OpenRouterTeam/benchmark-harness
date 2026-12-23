import type { ResponsesRequest, StreamEvents } from "@openrouter/sdk/models";
import { responsesRequestToJSON } from "@openrouter/sdk/models/responsesrequest";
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
  timeoutOrElse,
} from "effect/Effect";

import type { BenchmarkRouting } from "../../../client-routing";
import type {
  CostTier,
  ReasoningEffort,
  SwitchyardAlgorithm,
} from "../../../harness/constants";
import type { ResponseItem, TaskState } from "../../../harness/core";
import { MessageRole, ModelError } from "../../../harness/core";
import type { ProgressReporterService } from "../../../harness/progress";
import { ProgressReporter } from "../../../harness/progress";
import type { SolverService } from "../../../harness/solver";
import { mergeModelUsages } from "../../../harness/usage";
import { runHarnessSync } from "../../../internal/effect-logger";
import type { ProviderSort } from "../../../internal/enums";
import {
  definedValues,
  isRecord,
  isUnknownArray,
} from "../../../internal/guards";
import type {
  ResponsesResult,
  ResponsesSendOptions,
  ResponsesService,
} from "../../../providers/responses-client";
import {
  extractCitations,
  toModelError,
  usageFromResponses,
  unwrapStreamEvent,
} from "../../../providers/responses-client";
import { makeGenerationRouter } from "../../../providers/routed-generation";
import {
  buildRouterPlugin,
  mergePluginsById,
  withRouterPlugin,
} from "../../../providers/router-plugin";
import type { RetryConfig } from "../../../runtime/retry";
import { rateLimitRetrySchedule, retrySalted } from "../../../runtime/retry";
import type { SearchLaneConfig } from "./config";
import { makeSearchProgressTracker } from "./progress";
import { buildSearchRequestBody } from "./request";

export const DEFAULT_SEARCH_TIMEOUT_MS = 420000;

const EMPTY_SEARCH_RESPONSE_MESSAGE = "search response had no answer text";
function pluginsInWireShape(body: ResponsesRequest): readonly unknown[] {
  const wireBody: unknown = JSON.parse(responsesRequestToJSON(body));
  const wirePlugins = isRecord(wireBody) ? wireBody["plugins"] : undefined;
  return isUnknownArray(wirePlugins) ? wirePlugins : [];
}

export function routerExtraBody(
  body: ResponsesRequest,
  opts: Pick<
    SearchSolverOptions,
    | "model"
    | "costTier"
    | "costQualityTradeoff"
    | "switchyardAlgorithm"
    | "extraBody"
  >
): Readonly<Record<string, unknown>> | undefined {
  const plugin = buildRouterPlugin(opts.model, opts);
  const callerPlugins = opts.extraBody?.["plugins"];
  if (plugin === undefined) {
    return Array.isArray(callerPlugins)
      ? {
          ...opts.extraBody,
          plugins: mergePluginsById(pluginsInWireShape(body), callerPlugins),
        }
      : opts.extraBody;
  }
  const configured = mergePluginsById(
    pluginsInWireShape(body),
    Array.isArray(callerPlugins) ? callerPlugins : []
  );
  return {
    ...opts.extraBody,
    plugins: withRouterPlugin(configured, plugin),
  };
}

export interface SearchSolverOptions {
  readonly routing?: BenchmarkRouting;
  readonly model: string;
  readonly models?: readonly string[];
  readonly instructions: string;
  readonly lane: SearchLaneConfig;
  readonly timeoutMs?: number;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly reasoningEffort: ReasoningEffort;
  readonly endpointId?: string;
  readonly sort?: ProviderSort;
  readonly providerOrder?: readonly string[];
  readonly providerOnly?: readonly string[];
  readonly providerIgnore?: readonly string[];
  readonly allowFallbacks?: boolean;
  readonly versionOverride?: string;
  readonly experimentIds?: readonly string[];
  readonly costQualityTradeoff?: number;
  readonly costTier?: CostTier;
  readonly switchyardAlgorithm?: SwitchyardAlgorithm;
  readonly extraBody?: Readonly<Record<string, unknown>>;
  readonly retry?: RetryConfig;
}

export interface SearchSolverMetadata {
  readonly citations: readonly {
    url: string;
    title: string;
  }[];
  readonly responseStatus: string | null;
  readonly provider: string | null;
  readonly generationId: string | null;
}

export const SEARCH_SOLVER_METADATA_KEY = "search" as const;

export function searchSolver(
  responses: ResponsesService,
  opts: SearchSolverOptions
): SolverService {
  const generate = makeGenerationRouter(opts.routing);
  return (state) =>
    gen(function* () {
      const reporter = yield* ProgressReporter;
      const { epoch } = state;
      const sendSort = opts.sort !== undefined && opts.endpointId === undefined;
      const body = buildSearchRequestBody(
        definedValues({
          model: opts.model,
          models: opts.models,
          instructions: opts.instructions,
          problem: state.sample.input,
          lane: opts.lane,
          maxOutputTokens: opts.maxOutputTokens,
          temperature: opts.temperature,
          reasoningEffort: opts.reasoningEffort,
          sort: sendSort ? opts.sort : undefined,
          providerOrder: opts.providerOrder,
          providerOnly: opts.providerOnly,
          providerIgnore: opts.providerIgnore,
          allowFallbacks: opts.allowFallbacks,
        })
      );
      const extraBody = routerExtraBody(body, opts);
      const extraHeaders =
        opts.endpointId === undefined &&
        !opts.lane.providerFlags?.length &&
        opts.experimentIds === undefined
          ? undefined
          : definedValues({
              "X-OR-Endpoint-Id": opts.endpointId,
              "X-Provider-Flags":
                opts.lane.providerFlags !== undefined &&
                opts.lane.providerFlags.length > 0
                  ? opts.lane.providerFlags.join(",")
                  : undefined,
              "X-OpenRouter-Experiment-Ids": opts.experimentIds?.join(","),
            });
      const sendOptions = (): ResponsesSendOptions =>
        definedValues({
          timeoutMs: opts.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
          extraHeaders,
          extraBody,
          versionOverride: opts.versionOverride,
        });
      const { result, attemptResults, request } = yield* generate(
        {
          requestedModel: opts.model,
          messages: [
            { role: "system", content: opts.instructions },
            { role: "user", content: state.sample.input },
          ],
          toolNames: body.tools?.map((tool) => tool.type) ?? [],
        },
        (model, observation) => {
          const request = { ...body, model };
          return sendWithRetry({
            responses,
            body: request,
            options: () => {
              observation?.onResponseStatus(null, null);
              const progress =
                epoch !== undefined
                  ? makeStreamEventReporter(reporter, state.sample.id, epoch)
                  : undefined;
              return {
                ...sendOptions(),
                ...definedValues({
                  onResponseStatus: observation?.onResponseStatus,
                }),
                onStreamEvent(event) {
                  progress?.(event);
                  if (observation) {
                    const raw = unwrapStreamEvent(event);
                    if (isRecord(raw)) {
                      observation.onStreamEvent(raw);
                    }
                  }
                },
              };
            },
            retryConfig: opts.retry,
            timeoutMs: opts.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
          }).pipe(map((output) => ({ ...output, request })));
        }
      );
      return completedState({
        state,
        request,
        extraBody,
        result,
        attemptResults,
        text: result.text.trim(),
      });
    });
}

function sendWithRetry({
  responses,
  body,
  options,
  retryConfig,
  timeoutMs,
}: {
  readonly responses: ResponsesService;
  readonly body: ResponsesRequest;
  readonly options: () => ResponsesSendOptions;
  readonly retryConfig?: RetryConfig;
  readonly timeoutMs: number;
}): Effect<
  {
    readonly result: ResponsesResult;
    readonly attemptResults: readonly ResponsesResult[];
  },
  ModelError
> {
  const blankResults: ResponsesResult[] = [];
  let lastBlankResult: ResponsesResult | undefined;
  let lastBlankError: ModelError | undefined;
  return retrySalted(
    suspend(() => responses.send(body, options())).pipe(
      mapError(toModelError),
      timeoutOrElse({
        duration: `${timeoutMs} millis`,
        orElse: () =>
          fail(
            new ModelError({
              status: 504,
              message: `search response exceeded the ${timeoutMs}ms wall-clock deadline`,
            })
          ),
      }),
      flatMap((result) => {
        if (result.status !== "completed") {
          return fail(
            new ModelError({
              status: 503,
              message: `search response ended with status ${result.status ?? "unknown"}`,
            })
          );
        }
        if (result.text.trim() === "") {
          blankResults.push(result);
          lastBlankResult = result;
          lastBlankError = new ModelError({
            status: 503,
            message: EMPTY_SEARCH_RESPONSE_MESSAGE,
          });
          return fail(lastBlankError);
        }
        return succeed(result);
      })
    ),
    rateLimitRetrySchedule(retryConfig ?? {})
  ).pipe(
    catchTag("ModelError", (error) =>
      error === lastBlankError && lastBlankResult !== undefined
        ? succeed(lastBlankResult)
        : fail(error)
    ),
    map((result) => ({
      result,
      attemptResults:
        result.text.trim() === "" ? blankResults : [...blankResults, result],
    }))
  );
}

function makeStreamEventReporter(
  reporter: ProgressReporterService,
  sampleId: string,
  epoch: number
): (event: StreamEvents) => void {
  const track = makeSearchProgressTracker();
  return (event) => {
    const step = track(event);
    if (step !== undefined) {
      runHarnessSync(reporter.onAgentStep(step, sampleId, epoch));
    }
  };
}

function completedState({
  state,
  request,
  extraBody,
  result,
  attemptResults,
  text,
}: {
  readonly state: TaskState;
  readonly request: ResponsesRequest;
  readonly extraBody: Readonly<Record<string, unknown>> | undefined;
  readonly result: ResponsesResult;
  readonly attemptResults: readonly ResponsesResult[];
  readonly text: string;
}): TaskState {
  const citations = extractCitations(result.output).map(({ url, title }) => ({
    url,
    title,
  }));
  const usage = mergeModelUsages(
    attemptResults.map((attempt) => usageFromResponses(attempt.usage))
  );
  const generationTimeMs = attemptResults.reduce(
    (total, attempt) => total + attempt.generationTimeMs,
    0
  );
  const metadata: SearchSolverMetadata = {
    citations,
    responseStatus: result.status,
    provider: result.provider,
    generationId: result.generationId,
  };
  return definedValues({
    sample: {
      ...state.sample,
      metadata: {
        ...state.sample.metadata,
        [SEARCH_SOLVER_METADATA_KEY]: metadata,
      },
    },
    messages: [
      { role: MessageRole.User, content: state.sample.input },
      ...(text !== ""
        ? [{ role: MessageRole.Assistant, content: text } as const]
        : []),
    ],
    responseItems: responseItemsForCall(request, result),
    requestBody: { ...request, ...extraBody },
    output: definedValues({
      completion: text,
      message: { role: MessageRole.Assistant, content: text },
      usage,
      generationTimeMs: generationTimeMs > 0 ? generationTimeMs : undefined,
    }),
    completed: true,
    epoch: state.epoch,
  });
}

function responseItemsForCall(
  request: ResponsesRequest,
  result: ResponsesResult
): readonly ResponseItem[] {
  const inputItems = Array.isArray(request.input)
    ? request.input.filter(isRecord)
    : [];
  return [...inputItems, ...result.output];
}
