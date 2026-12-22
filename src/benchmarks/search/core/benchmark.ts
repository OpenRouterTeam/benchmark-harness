import { gen } from "effect/Effect";
import type { HttpClient } from "effect/http";
import type { Layer } from "effect/Layer";
import { effect, mergeAll, provide } from "effect/Layer";

import type { Dataset } from "../../../harness/dataset";
import type { ScorerService } from "../../../harness/scorer";
import { Scorer } from "../../../harness/scorer";
import type { SolverService } from "../../../harness/solver";
import { Solver } from "../../../harness/solver";
import { definedValues } from "../../../internal/guards";
import { layerFail as fail } from "../../../internal/layer";
import type { ResponsesService } from "../../../providers/responses-client";
import {
  makeResponsesLayer,
  Responses,
} from "../../../providers/responses-client";
import type { RetryConfig } from "../../../runtime/retry";
import type { SearchBenchmarkConfig } from "../../benchmark-config";
import { isSearchBenchmarkConfig } from "../../benchmark-config";
import type { BenchmarkRunInput } from "../../types";
import type { SearchSolverOptions } from "./solver";

export const DEFAULT_SEARCH_MAX_OUTPUT_TOKENS = 128000;

interface SearchBenchmarkLayerDefinition {
  readonly benchmarkId: string;
  readonly instructions: string;
  readonly temperature: number;
  readonly makeDatasetLayer: (retry?: RetryConfig) => Layer<Dataset>;
  readonly makeSolver: (
    responses: ResponsesService,
    options: SearchSolverOptions
  ) => SolverService;
  readonly makeScorer: (
    responses: ResponsesService,
    options: SearchSolverOptions
  ) => ScorerService;
  readonly maxOutputTokens?: number;
}

export function searchSolverOptionsFromConfig({
  config,
  instructions,
  temperature,
  retry,
  maxOutputTokens = DEFAULT_SEARCH_MAX_OUTPUT_TOKENS,
  maxOutputTokensCeiling,
}: {
  readonly config: SearchBenchmarkConfig;
  readonly instructions: string;
  readonly temperature: number;
  readonly retry?: RetryConfig;
  readonly maxOutputTokens?: number;
  readonly maxOutputTokensCeiling?: number;
}): SearchSolverOptions {
  const requestedMaxOutputTokens = config.maxTokens ?? maxOutputTokens;
  return definedValues({
    model: config.model,
    models: config.models,
    instructions,
    lane: config.lane,
    maxOutputTokens:
      maxOutputTokensCeiling === undefined
        ? requestedMaxOutputTokens
        : Math.min(requestedMaxOutputTokens, maxOutputTokensCeiling),
    temperature: config.temperature ?? temperature,
    timeoutMs: config.timeoutMs,
    reasoningEffort: config.reasoningEffort,
    endpointId: config.endpointId,
    sort: config.sort,
    providerOrder: config.providerOrder,
    providerOnly: config.providerOnly,
    providerIgnore: config.providerIgnore,
    allowFallbacks: config.allowFallbacks,
    versionOverride: config.cloudflareVersion,
    experimentIds: config.experimentIds,
    costQualityTradeoff: config.costQualityTradeoff,
    costTier: config.costTier,
    switchyardAlgorithm: config.switchyardAlgorithm,
    extraBody: config.extraBody,
    retry,
  });
}

export function makeSearchBenchmarkLayer(
  input: BenchmarkRunInput,
  definition: SearchBenchmarkLayerDefinition
): Layer<Dataset | Solver | Scorer, Error, HttpClient.HttpClient> {
  const config = input.benchmarkConfig;
  if (
    !isSearchBenchmarkConfig(config) ||
    config.benchmarkId !== definition.benchmarkId
  ) {
    return fail(
      new Error(`${definition.benchmarkId} received mismatched benchmarkConfig`)
    );
  }
  const responsesLayer = makeResponsesLayer(
    definedValues({
      apiKey: input.apiKey,
      baseUrl: input.baseUrl,
      sessionId: input.sessionId,
      traceHeaders: input.traceHeaders,
    })
  );
  const options = searchSolverOptionsFromConfig(
    definedValues({
      config,
      instructions: definition.instructions,
      temperature: definition.temperature,
      retry: input.modelRetry,
      maxOutputTokens: definition.maxOutputTokens,
      maxOutputTokensCeiling: input.maxOutputTokensCeiling,
    })
  );
  const solverLayer = effect(Solver)(
    gen(function* () {
      const responses = yield* Responses;
      return Solver.of(
        definition.makeSolver(responses, {
          ...options,
          ...definedValues({ routing: input.routing }),
        })
      );
    })
  );
  const scorerLayer = effect(Scorer)(
    gen(function* () {
      const responses = yield* Responses;
      return Scorer.of(definition.makeScorer(responses, options));
    })
  );
  return mergeAll(
    definition.makeDatasetLayer(input.datasetRetry),
    mergeAll(solverLayer, scorerLayer).pipe(provide(responsesLayer))
  );
}
