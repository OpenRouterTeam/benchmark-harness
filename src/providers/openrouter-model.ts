import { gen, map } from "effect/Effect";
import type { Layer } from "effect/Layer";
import { effect, provide } from "effect/Layer";

import type { BenchmarkRouting } from "../client-routing";
import { Model } from "../harness/model";
import { definedValues } from "../internal/guards";
import type { RetryConfig } from "../runtime/retry";
import type { ApiKey } from "./api-key";
import {
  messagesToResponses,
  responsesTurnToModelOutput,
  toolDefinitionToResponses,
} from "./messages-to-responses";
import { makeResponsesModelLayer, ResponsesModel } from "./responses-model";
import { makeGenerationRouter } from "./routed-generation";

export {
  BENCH_HARNESS_APP_REFERRER,
  BENCH_HARNESS_APP_TITLE,
} from "./app-identity";

export interface OpenRouterModelConfig {
  readonly routing?: BenchmarkRouting;
  readonly model: string;
  readonly models?: readonly string[];
  readonly apiKey: ApiKey;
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
      const generate = makeGenerationRouter(config.routing);
      return Model.of({
        generate: (messages, generateConfig) => {
          const { tools, ...rest } = generateConfig;
          return generate(
            {
              requestedModel: config.model,
              messages,
              toolNames: tools?.map((tool) => tool.function.name) ?? [],
            },
            (model, observation) =>
              responsesModel.generate(
                messagesToResponses(messages),
                {
                  ...rest,
                  ...definedValues({
                    model: observation ? model : undefined,
                    tools: tools?.map(toolDefinitionToResponses),
                  }),
                },
                observation
              )
          ).pipe(map(responsesTurnToModelOutput));
        },
      });
    })
  ).pipe(provide(responsesLayer));
}
