import type { InferenceOverride } from "../benchmark-config";

export function inferenceFromConfig(
  config: InferenceOverride
): InferenceOverride {
  return {
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    reasoningEffort: config.reasoningEffort,
    timeoutMs: config.timeoutMs,
    sort: config.sort,
    providerOnly: config.providerOnly,
    providerOrder: config.providerOrder,
    providerIgnore: config.providerIgnore,
    allowFallbacks: config.allowFallbacks,
    cloudflareVersion: config.cloudflareVersion,
    experimentIds: config.experimentIds,
    costTier: config.costTier,
    costQualityTradeoff: config.costQualityTradeoff,
    pinModel: config.pinModel,
    switchyardAlgorithm: config.switchyardAlgorithm,
    extraBody: config.extraBody,
  };
}
