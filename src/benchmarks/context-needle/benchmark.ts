import { succeed as effectSucceed } from "effect/Effect";
import type { Layer } from "effect/Layer";
import { succeed as layerSucceed } from "effect/Layer";
import { fromIterable, map as streamMap } from "effect/Stream";

import type { Sample } from "../../harness/core";
import { Dataset } from "../../harness/dataset";
import { generate } from "../../harness/solver";
import { definedValues } from "../../internal/guards";
import type { ContextNeedleBenchmarkConfig } from "../benchmark-config";
import { inferenceOverrideFrom } from "../benchmark-config";
import { CONTEXT_NEEDLE_META } from "../benchmark-meta";
import { defineSingleTurnBenchmark } from "../define-single-turn-benchmark";
import type { Benchmark } from "../types";
import {
  buildHaystack,
  DEFAULT_TOKENS_PER_RECORD,
  ladderTargets,
} from "./haystack";
import { contextNeedleScorer } from "./scorer";

const DEFAULT_CONTEXT_LENGTH = 131_072;

export interface ContextNeedleDatasetOptions {
  readonly contextLength: number;
  readonly tokensPerRecord?: number;
  readonly seed?: number;
  readonly minTokens?: number;
  readonly fillFraction?: number;
}

export function contextNeedleSample(
  targetTokens: number,
  opts: ContextNeedleDatasetOptions
): Sample {
  const seed = opts.seed ?? 0;
  const haystack = buildHaystack({
    targetTokens,
    tokensPerRecord: opts.tokensPerRecord ?? DEFAULT_TOKENS_PER_RECORD,
    seed: seed * 1_000_003 + targetTokens,
  });
  return {
    id: `${CONTEXT_NEEDLE_META.id}-${targetTokens}`,
    input: haystack.prompt,
    target: { text: JSON.stringify(haystack.codes) },
    metadata: {
      targetTokens,
      records: haystack.records,
      contextLength: opts.contextLength,
      seed,
    },
  };
}

export function makeContextNeedleDatasetLayer(
  opts: ContextNeedleDatasetOptions = { contextLength: DEFAULT_CONTEXT_LENGTH }
): Layer<Dataset> {
  const targets = ladderTargets(
    opts.contextLength,
    definedValues({
      minTokens: opts.minTokens,
      fillFraction: opts.fillFraction,
    })
  );
  return layerSucceed(
    Dataset,
    Dataset.of({
      stream: (range) =>
        fromIterable(targets.slice(range?.start, range?.end)).pipe(
          streamMap((tokens) => contextNeedleSample(tokens, opts))
        ),
      size: effectSucceed(targets.length),
    })
  );
}

export const CONTEXT_NEEDLE_BENCHMARK: Benchmark = defineSingleTurnBenchmark({
  id: CONTEXT_NEEDLE_META.id,
  temperature: CONTEXT_NEEDLE_META.temperature,
  defaultEpochs: CONTEXT_NEEDLE_META.defaultEpochs,
  isConfig: (config): config is ContextNeedleBenchmarkConfig =>
    config.benchmarkId === CONTEXT_NEEDLE_META.id,
  makeDatasetLayer: () => makeContextNeedleDatasetLayer(),
  makeDatasetLayerForConfig: (config) =>
    makeContextNeedleDatasetLayer(
      definedValues({
        contextLength: config.contextLength,
        tokensPerRecord: config.tokensPerRecord,
        seed: config.seed,
        minTokens: config.minTokens,
        fillFraction: config.fillFraction,
      })
    ),
  scorer: contextNeedleScorer,
  makeSolver: (model, config) =>
    generate(model, {
      ...definedValues(inferenceOverrideFrom(config)),
      ...definedValues({ endpointId: config.endpointId }),
      temperature: CONTEXT_NEEDLE_META.temperature,
    }),
});
