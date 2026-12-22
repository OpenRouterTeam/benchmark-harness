import { gen, map, tapError, sync, tryPromise } from "effect/Effect";
import type { Layer } from "effect/Layer";
import { effect, provide } from "effect/Layer";

import type { BenchmarkRouting } from "../client-routing";
import { routeRequest } from "../client-routing";
import { ModelError } from "../harness/core";
import { Model } from "../harness/model";
import { definedValues } from "../internal/guards";
import { getCurrentSampleId } from "../runtime/request-session-id";
import { getCurrentEpoch } from "../runtime/response-cache";
import type { RetryConfig } from "../runtime/retry";
import {
  messagesToResponses,
  responsesTurnToModelOutput,
  toolDefinitionToResponses,
} from "./messages-to-responses";
import { makeResponsesModelLayer, ResponsesModel } from "./responses-model";

export {
  BENCH_HARNESS_APP_REFERRER,
  BENCH_HARNESS_APP_TITLE,
} from "./app-identity";

export interface OpenRouterModelConfig {
  readonly routing?: BenchmarkRouting;
  readonly model: string;
  readonly models?: readonly string[];
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly sessionId?: string;
  readonly retry?: RetryConfig;
  readonly traceHeaders?: Readonly<Record<string, string>>;
}

export function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/u, "");
  return trimmed.endsWith("/api/v1") ? trimmed : `${trimmed}/api/v1`;
}

export function makeOpenRouterModelLayer(
  config: OpenRouterModelConfig
): Layer<Model> {
  const responsesLayer = makeResponsesModelLayer(
    definedValues({
      model: config.model,
      models: config.models,
      apiKey: config.apiKey,
      baseUrl:
        config.baseUrl !== undefined
          ? normalizeBaseUrl(config.baseUrl)
          : undefined,
      sessionId: config.sessionId,
      retry: config.retry,
      traceHeaders: config.traceHeaders,
    })
  );
  return effect(Model)(
    gen(function* () {
      const responsesModel = yield* ResponsesModel;
      return Model.of({
        generate: (messages, generateConfig) => {
          const { tools, ...rest } = generateConfig;
          const send = (model?: string) =>
            responsesModel.generate(messagesToResponses(messages), {
              ...rest,
              ...definedValues({
                model,
                tools:
                  tools !== undefined
                    ? tools.map(toolDefinitionToResponses)
                    : undefined,
              }),
            });
          const { routing } = config;
          if (routing === undefined) {
            return send().pipe(map(responsesTurnToModelOutput));
          }
          return gen(function* () {
            const receipt = yield* tryPromise({
              try: () =>
                routeRequest(routing, {
                  requestedModel: config.model,
                  messages,
                  toolNames: tools?.map((tool) => tool.function.name) ?? [],
                }),
              catch: () => new ModelError({ message: "Client routing failed" }),
            });
            const sampleId = yield* getCurrentSampleId;
            const epoch = yield* getCurrentEpoch;
            const base = { ...receipt, sampleId, epoch };
            const turn = yield* send(receipt.selectedModel).pipe(
              tapError(() =>
                sync(() =>
                  routing.onReceipt({
                    ...base,
                    failed: true,
                    servedModel: null,
                    costUsd: null,
                  })
                )
              )
            );
            routing.onReceipt({
              ...base,
              failed: false,
              servedModel: turn.servedModel ?? null,
              costUsd: turn.usage?.totalCost ?? null,
            });
            return responsesTurnToModelOutput(turn);
          });
        },
      });
    })
  ).pipe(provide(responsesLayer));
}
