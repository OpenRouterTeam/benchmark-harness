import { gen, map, tapError, tryPromise } from "effect/Effect";
import type { Layer } from "effect/Layer";
import { effect, provide } from "effect/Layer";

import type { BenchmarkRouting, RoutingResponse } from "../client-routing";
import { createRoutingSession } from "../client-routing";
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
import { routingFeedback } from "./routing-feedback";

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
      const { routing } = config;
      const session =
        routing !== undefined ? createRoutingSession(routing) : undefined;
      return Model.of({
        generate: (messages, generateConfig) => {
          const { tools, ...rest } = generateConfig;
          const send = (
            model?: string,
            observation?: ReturnType<typeof routingFeedback>
          ) =>
            responsesModel.generate(
              messagesToResponses(messages),
              {
                ...rest,
                ...definedValues({
                  model,
                  tools:
                    tools !== undefined
                      ? tools.map(toolDefinitionToResponses)
                      : undefined,
                }),
              },
              observation
            );
          if (routing === undefined || session === undefined) {
            return send().pipe(map(responsesTurnToModelOutput));
          }
          return gen(function* () {
            const receipt = yield* tryPromise({
              try: () =>
                session.route({
                  requestedModel: config.model,
                  messages,
                  toolNames: tools?.map((tool) => tool.function.name) ?? [],
                }),
              catch: () => new ModelError({ message: "Client routing failed" }),
            });
            const sampleId = yield* getCurrentSampleId;
            const epoch = yield* getCurrentEpoch;
            const base = { ...receipt, sampleId, epoch };
            const startedAt = performance.now();
            const observation = routingFeedback();
            const report = (failed: boolean) =>
              tryPromise({
                try: async () => {
                  const response: RoutingResponse = {
                    requestedModel: receipt.requestedModel,
                    selectedModel: receipt.selectedModel,
                    latencyMs: performance.now() - startedAt,
                    ...observation.read(),
                    failed,
                  };
                  routing.onReceipt({
                    ...base,
                    ...response,
                    usage: { ...response.usage },
                  });
                  await session.onResponse(response);
                },
                catch: () =>
                  new ModelError({ message: "Client routing failed" }),
              });
            const turn = yield* send(receipt.selectedModel, observation).pipe(
              tapError(() => report(true))
            );
            yield* report(false);
            return responsesTurnToModelOutput(turn);
          });
        },
      });
    })
  ).pipe(provide(responsesLayer));
}
