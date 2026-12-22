import type { RoutingResponse } from "../client-routing";
import { isRecord } from "../internal/guards";
import { usageFromResponses } from "./responses-client";

type Observation = Pick<
  RoutingResponse,
  "servedModel" | "usage" | "costUsd" | "responseCacheHit" | "httpStatus"
>;

function empty(): Observation {
  return {
    servedModel: null,
    responseCacheHit: null,
    httpStatus: null,
    costUsd: null,
    usage: {
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    },
  };
}

function tokens(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

export function routingFeedback() {
  let observation = empty();
  return {
    failed: () =>
      observation.httpStatus !== null && observation.httpStatus >= 400,
    onChatCompletion(body: unknown) {
      if (!isRecord(body)) {
        return;
      }
      const usage = body["usage"];
      const raw = isRecord(usage) ? usage : {};
      this.onStreamEvent({
        response: {
          model: body["model"],
          usage: {
            input_tokens: raw["prompt_tokens"],
            output_tokens: raw["completion_tokens"],
            total_tokens: raw["total_tokens"],
            input_tokens_details: raw["prompt_tokens_details"],
            output_tokens_details: raw["completion_tokens_details"],
            cost: raw["cost"],
          },
        },
      });
    },
    onResponseStatus(
      httpStatus: number | null,
      responseCacheHit: boolean | null
    ) {
      observation = { ...empty(), httpStatus, responseCacheHit };
    },
    onStreamEvent(event: Record<string, unknown>) {
      const response = event["response"];
      if (!isRecord(response)) {
        return;
      }
      const model = response["model"];
      if (typeof model === "string" && model.length > 0) {
        observation = { ...observation, servedModel: model };
      }
      const raw = response["usage"];
      if (!isRecord(raw)) {
        return;
      }
      const details = raw["inputTokensDetails"] ?? raw["input_tokens_details"];
      const input = isRecord(details) ? details : {};
      const usage = usageFromResponses(raw);
      const prior = observation.usage;
      const cost = usage?.totalCost;
      observation = {
        ...observation,
        costUsd:
          cost !== undefined && Number.isFinite(cost) && cost >= 0
            ? cost
            : observation.costUsd,
        usage: {
          inputTokens: tokens(usage?.inputTokens) ?? prior.inputTokens,
          outputTokens: tokens(usage?.outputTokens) ?? prior.outputTokens,
          totalTokens: tokens(usage?.totalTokens) ?? prior.totalTokens,
          reasoningTokens:
            tokens(usage?.reasoningTokens) ?? prior.reasoningTokens,
          cachedTokens:
            tokens(input["cachedTokens"] ?? input["cached_tokens"]) ??
            prior.cachedTokens,
          cacheWriteTokens:
            tokens(input["cacheWriteTokens"] ?? input["cache_write_tokens"]) ??
            prior.cacheWriteTokens,
        },
      };
    },
    read: () => observation,
  };
}
