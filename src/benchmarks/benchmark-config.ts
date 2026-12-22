import {
  COST_TIERS,
  IMAGE_DETAIL_VALUES,
  REASONING_EFFORTS,
  stripVariantSuffix,
  SWITCHYARD_ALGORITHMS,
  VIDEO_PROCESSING_MODES,
} from "../harness/constants";
import { ProviderSort } from "../internal/enums";
import type { ValueOf } from "../internal/guards";
import { z, zDefaultedText } from "../internal/zod";
import { SWITCHYARD_MODEL } from "../providers/switchyard-router-plugin";
import {
  PROFBENCH_META,
  TAU3_BENCH_BANKING_META,
  TAU_BENCH_AIRLINE_META,
} from "./benchmark-meta";
import { DracoPanelConfigSchema } from "./draco/schemas";
import {
  PROFBENCH_GRADER_PROMPTS,
  PROFBENCH_JUDGE_SOLVERS,
} from "./profbench/grader-prompts";
import { SearchLaneConfigSchema } from "./search/core/config";
import { BankingRetrievalConfigSchema } from "./tau3-bench-banking/retrieval-config";
import { ToolCallSchemaFuzzGenerator } from "./toolcall-schema-fuzz/options";

export const GEMINI_MEDIA_RESOLUTIONS = [
  "MEDIA_RESOLUTION_UNSPECIFIED",
  "MEDIA_RESOLUTION_LOW",
  "MEDIA_RESOLUTION_MEDIUM",
  "MEDIA_RESOLUTION_HIGH",
] as const;

export type GeminiMediaResolution = ValueOf<typeof GEMINI_MEDIA_RESOLUTIONS>;

const HARNESS_OWNED_REQUEST_FIELDS = [
  "tools",
  "model",
  "models",
  "provider",
  "input",
  "messages",
  "stream",
] as const;

export const InferenceOverrideSchema = z.object({
  temperature: z.number().optional(),
  maxTokens: z.number().optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS),
  costTier: z.enum(COST_TIERS).optional(),
  timeoutMs: z.number().optional(),
  sort: z.nativeEnum(ProviderSort).optional(),
  providerOrder: z.array(z.string()).optional(),
  providerOnly: z.array(z.string()).optional(),
  providerIgnore: z.array(z.string()).optional(),
  allowFallbacks: z.boolean().optional(),
  cloudflareVersion: z.string().optional(),
  experimentIds: z
    .array(z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/))
    .min(1)
    .max(16)
    .optional(),
  costQualityTradeoff: z.number().int().min(0).max(10).optional(),
  pinModel: z.boolean().optional(),
  switchyardAlgorithm: z.enum(SWITCHYARD_ALGORITHMS).optional(),
  extraBody: z
    .record(z.string(), z.unknown())
    .refine(
      (body) =>
        HARNESS_OWNED_REQUEST_FIELDS.every(
          (field) => body[field] === undefined
        ),
      {
        message: `extraBody may not set ${HARNESS_OWNED_REQUEST_FIELDS.join(", ")}: the harness owns those request fields (tool definitions, model and provider pins, prompt input) and a configured value would silently replace them`,
      }
    )
    .describe(
      `Extra JSON fields merged into every model request (for example plugins or deferred_tools). Reserved keys are rejected: ${HARNESS_OWNED_REQUEST_FIELDS.join(", ")}.`
    )
    .optional(),
});

export type InferenceOverride = z.infer<typeof InferenceOverrideSchema>;

export type FixedTemperatureInferenceOverride = Omit<
  InferenceOverride,
  "temperature"
>;

export function inferenceOverrideFrom(
  config: InferenceOverride
): InferenceOverride {
  return {
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    reasoningEffort: config.reasoningEffort,
    costTier: config.costTier,
    timeoutMs: config.timeoutMs,
    sort: config.sort,
    providerOrder: config.providerOrder,
    providerOnly: config.providerOnly,
    providerIgnore: config.providerIgnore,
    allowFallbacks: config.allowFallbacks,
    cloudflareVersion: config.cloudflareVersion,
    experimentIds: config.experimentIds,
    costQualityTradeoff: config.costQualityTradeoff,
    pinModel: config.pinModel,
    switchyardAlgorithm: config.switchyardAlgorithm,
    extraBody: config.extraBody,
  };
}

export const ModelBenchmarkBaseSchema = z.object({
  model: z.string(),
  models: z.array(z.string().min(1)).optional(),
  endpointId: z.string().optional(),
  ...InferenceOverrideSchema.shape,
  maxRetries: z.number().optional(),
});

export const FixedTemperatureBenchmarkBaseSchema =
  ModelBenchmarkBaseSchema.omit({
    temperature: true,
  });

export const GpqaOptionsSchema = z.object({
  integrityRubric: z
    .boolean()
    .optional()
    .describe(
      "Also judge each completion for token-level corruption with a decisions model and report it as a separate integrity metric (flagged rate and mean P(not intact)). Accuracy is unchanged."
    ),
  excludeSampleIds: z
    .array(z.string().regex(/^gpqa_diamond-\d+$/))
    .optional()
    .describe(
      "Sample ids (gpqa_diamond-<index>) to drop from the dataset before running."
    ),
});

export const GpqaBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("gpqa_diamond"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...GpqaOptionsSchema.shape,
});

export type GpqaBenchmarkConfig = z.infer<typeof GpqaBenchmarkConfigSchema>;

export const MmluProOptionsSchema = z.object({});

export const MmluProBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("mmlu_pro"),
  ...ModelBenchmarkBaseSchema.shape,
  ...MmluProOptionsSchema.shape,
});

export type MmluProBenchmarkConfig = z.infer<
  typeof MmluProBenchmarkConfigSchema
>;

export const TauBenchOptionsSchema = z.object({
  userModel: zDefaultedText(TAU_BENCH_AIRLINE_META.userModel),
  userReasoningEffort: z.enum(REASONING_EFFORTS).default("medium"),
});

export const TauBenchAirlineConfigSchema = z.object({
  benchmarkId: z.literal("tau_bench_verified_airline"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...TauBenchOptionsSchema.shape,
});

export type TauBenchAirlineConfig = z.infer<typeof TauBenchAirlineConfigSchema>;

export const Tau3BenchBankingOptionsSchema = z.object({
  userModel: zDefaultedText(TAU3_BENCH_BANKING_META.userModel),
  userReasoningEffort: z.enum(REASONING_EFFORTS).default("medium"),
  retrievalConfig: BankingRetrievalConfigSchema,
});

export const Tau3BenchBankingConfigSchema = z.object({
  benchmarkId: z.literal("tau3_bench_banking"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...Tau3BenchBankingOptionsSchema.shape,
});

export type Tau3BenchBankingConfig = z.infer<
  typeof Tau3BenchBankingConfigSchema
>;

export const MmmuProVisionOptionsSchema = z.object({
  imageDetail: z.enum(IMAGE_DETAIL_VALUES).optional(),
  mediaResolution: z.enum(GEMINI_MEDIA_RESOLUTIONS).optional(),
  datasetRevision: z.string().optional(),
});

export const MmmuProVisionBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("mmmu_pro_vision"),
  ...ModelBenchmarkBaseSchema.shape,
  ...MmmuProVisionOptionsSchema.shape,
});

export type MmmuProVisionBenchmarkConfig = z.infer<
  typeof MmmuProVisionBenchmarkConfigSchema
>;

export const DracoBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("draco"),
  panelConfig: DracoPanelConfigSchema,
  artifactDir: z.string().optional(),
  maxRetries: z.number().optional(),
});

export type DracoBenchmarkConfig = z.infer<typeof DracoBenchmarkConfigSchema>;

export const IfStructOptionsSchema = z.object({});

export const IfStructBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("ifstruct"),
  ...ModelBenchmarkBaseSchema.shape,
  ...IfStructOptionsSchema.shape,
});

export type IfStructBenchmarkConfig = z.infer<
  typeof IfStructBenchmarkConfigSchema
>;

export const ToolCallFormatsOptionsSchema = z.object({});

export const ToolCallFormatsBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("toolcall_formats"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...ToolCallFormatsOptionsSchema.shape,
});

export type ToolCallFormatsBenchmarkConfig = z.infer<
  typeof ToolCallFormatsBenchmarkConfigSchema
>;

export const ContextNeedleOptionsSchema = z.object({
  contextLength: z
    .number()
    .int()
    .positive()
    .describe(
      "Claimed context window of the endpoint under test; the ladder tops out at fillFraction of it."
    ),
  tokensPerRecord: z
    .number()
    .positive()
    .optional()
    .describe(
      "Measured prompt tokens per haystack record for this model's tokenizer, used to size each rung."
    ),
  seed: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("Seed for the haystack records and needle codes."),
  minTokens: z
    .number()
    .int()
    .positive()
    .optional()
    .describe("Size of the first rung; each next rung doubles it."),
  fillFraction: z
    .number()
    .gt(0)
    .lte(1)
    .optional()
    .describe("Top rung as a fraction of contextLength."),
});

export const ContextNeedleBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("context_needle"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...ContextNeedleOptionsSchema.shape,
});

export type ContextNeedleBenchmarkConfig = z.infer<
  typeof ContextNeedleBenchmarkConfigSchema
>;

export const ToolCallSchemaFuzzOptionsSchema = z.object({
  generator: z
    .enum(ToolCallSchemaFuzzGenerator)
    .default(ToolCallSchemaFuzzGenerator.Realistic),
});

export const ToolCallSchemaFuzzBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("toolcall_schema_fuzz"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...ToolCallSchemaFuzzOptionsSchema.shape,
});

export type ToolCallSchemaFuzzBenchmarkConfig = z.infer<
  typeof ToolCallSchemaFuzzBenchmarkConfigSchema
>;

export const SearchBenchmarkOptionsSchema = z.object({
  lane: SearchLaneConfigSchema.default(
    () => ({ webSearch: "server-tool", engine: "auto" }) as const
  ),
  providerOrder: z.array(z.string()).optional(),
  providerOnly: z.array(z.string()).optional(),
  allowFallbacks: z.boolean().optional(),
});

export const BrowseCompBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("search_browsecomp"),
  ...ModelBenchmarkBaseSchema.shape,
  ...SearchBenchmarkOptionsSchema.shape,
});

export type BrowseCompBenchmarkConfig = z.infer<
  typeof BrowseCompBenchmarkConfigSchema
>;

export const HleBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("search_hle"),
  ...ModelBenchmarkBaseSchema.shape,
  ...SearchBenchmarkOptionsSchema.shape,
});

export type HleBenchmarkConfig = z.infer<typeof HleBenchmarkConfigSchema>;

export const DsqaBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("search_dsqa"),
  ...ModelBenchmarkBaseSchema.shape,
  ...SearchBenchmarkOptionsSchema.shape,
});

export type DsqaBenchmarkConfig = z.infer<typeof DsqaBenchmarkConfigSchema>;

export const WideSearchBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("search_widesearch"),
  ...ModelBenchmarkBaseSchema.shape,
  ...SearchBenchmarkOptionsSchema.shape,
});

export type WideSearchBenchmarkConfig = z.infer<
  typeof WideSearchBenchmarkConfigSchema
>;

export const VgiBenchOptionsSchema = z.object({
  downscaledVideos: z.boolean().default(false),
  videoProcessing: z.enum(VIDEO_PROCESSING_MODES).optional(),
  youtubeVideos: z.boolean().default(false),
  datasetRevision: z.string().optional(),
});

export const VgiBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("vgi_bench"),
  ...FixedTemperatureBenchmarkBaseSchema.shape,
  ...VgiBenchOptionsSchema.shape,
});

export type VgiBenchmarkConfig = z.infer<typeof VgiBenchmarkConfigSchema>;

export const ProfbenchOptionsSchema = z.object({
  graderModel: zDefaultedText(PROFBENCH_META.graderModel).describe(
    "Model that grades each report against every expert rubric criterion."
  ),
  graderPrompt: z
    .enum(PROFBENCH_GRADER_PROMPTS)
    .default("upstream")
    .describe(
      "upstream: the paper's Yes/No prompt. verified: also require correct inputs and a result consistent with the whole response."
    ),
});

export const ProfbenchBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("profbench"),
  ...ModelBenchmarkBaseSchema.shape,
  ...ProfbenchOptionsSchema.shape,
});

export type ProfbenchBenchmarkConfig = z.infer<
  typeof ProfbenchBenchmarkConfigSchema
>;

export const ProfbenchJudgeOptionsSchema = z.object({
  solver: z
    .enum(PROFBENCH_JUDGE_SOLVERS)
    .default("chat")
    .describe(
      "chat: the model answers through structured output. decisions: the model is a Decisions API model and answers one noul question; met means P(true) >= 0.5."
    ),
  includePrompt: z
    .boolean()
    .default(false)
    .describe(
      "Show the judge the original task prompt before the response. Upstream omits it."
    ),
  graderPrompt: z
    .enum(PROFBENCH_GRADER_PROMPTS)
    .default("verified")
    .describe(
      "verified (default): the prompt rewritten for a judge that sees only the response and one criterion. It withholds credit for a right method on wrong inputs, gives credit when nothing shows an error, and ignores errors outside the criterion and rounding. upstream: the paper's prompt."
    ),
});

export const ProfbenchJudgeBenchmarkConfigSchema = z.object({
  benchmarkId: z.literal("profbench_judge"),
  ...ModelBenchmarkBaseSchema.shape,
  ...ProfbenchJudgeOptionsSchema.shape,
});

export type ProfbenchJudgeBenchmarkConfig = z.infer<
  typeof ProfbenchJudgeBenchmarkConfigSchema
>;

export type SearchBenchmarkConfig =
  | BrowseCompBenchmarkConfig
  | HleBenchmarkConfig
  | DsqaBenchmarkConfig
  | WideSearchBenchmarkConfig;

export const KeplerBenchmarkRunConfigSchema = z.discriminatedUnion(
  "benchmarkId",
  [
    GpqaBenchmarkConfigSchema,
    MmluProBenchmarkConfigSchema,
    TauBenchAirlineConfigSchema,
    Tau3BenchBankingConfigSchema,
    MmmuProVisionBenchmarkConfigSchema,
    DracoBenchmarkConfigSchema,
    IfStructBenchmarkConfigSchema,
    ToolCallFormatsBenchmarkConfigSchema,
    ToolCallSchemaFuzzBenchmarkConfigSchema,
    ContextNeedleBenchmarkConfigSchema,
    BrowseCompBenchmarkConfigSchema,
    HleBenchmarkConfigSchema,
    DsqaBenchmarkConfigSchema,
    WideSearchBenchmarkConfigSchema,
    VgiBenchmarkConfigSchema,
    ProfbenchBenchmarkConfigSchema,
    ProfbenchJudgeBenchmarkConfigSchema,
  ]
);

export type KeplerBenchmarkRunConfig = z.infer<
  typeof KeplerBenchmarkRunConfigSchema
>;

type KeplerModelBenchmarkConfig = Extract<
  KeplerBenchmarkRunConfig,
  {
    model: string;
  }
>;

export type ModelBenchmarkId = KeplerModelBenchmarkConfig["benchmarkId"];

export const BENCHMARK_OPTIONS_SCHEMAS = {
  gpqa_diamond: GpqaOptionsSchema,
  mmlu_pro: MmluProOptionsSchema,
  tau_bench_verified_airline: TauBenchOptionsSchema,
  tau3_bench_banking: Tau3BenchBankingOptionsSchema,
  mmmu_pro_vision: MmmuProVisionOptionsSchema,
  ifstruct: IfStructOptionsSchema,
  toolcall_formats: ToolCallFormatsOptionsSchema,
  toolcall_schema_fuzz: ToolCallSchemaFuzzOptionsSchema,
  context_needle: ContextNeedleOptionsSchema,
  search_browsecomp: SearchBenchmarkOptionsSchema,
  search_hle: SearchBenchmarkOptionsSchema,
  search_dsqa: SearchBenchmarkOptionsSchema,
  search_widesearch: SearchBenchmarkOptionsSchema,
  vgi_bench: VgiBenchOptionsSchema,
  profbench: ProfbenchOptionsSchema,
  profbench_judge: ProfbenchJudgeOptionsSchema,
} as const satisfies Record<ModelBenchmarkId, z.ZodObject<z.ZodRawShape>>;

const KEPLER_BENCHMARK_ID_SET: ReadonlySet<string> = new Set(
  KeplerBenchmarkRunConfigSchema.options.flatMap((schema) => {
    const benchmarkId = schema.shape.benchmarkId;
    return benchmarkId instanceof z.ZodLiteral ? [benchmarkId.value] : [];
  })
);

const InjectedBenchmarkIdSchema = z
  .string()
  .min(1)
  .refine(
    (benchmarkId) => !KEPLER_BENCHMARK_ID_SET.has(benchmarkId),
    "Injected benchmark ids must not reuse Kepler benchmark ids"
  );

export const InjectedBenchmarkRunConfigSchema = z.object({
  benchmarkId: InjectedBenchmarkIdSchema,
  ...ModelBenchmarkBaseSchema.shape,
  options: z.record(z.string(), z.unknown()).default({}),
});

export type InjectedBenchmarkRunConfig = z.infer<
  typeof InjectedBenchmarkRunConfigSchema
>;

export const BenchmarkRunConfigSchema = z
  .union([KeplerBenchmarkRunConfigSchema, InjectedBenchmarkRunConfigSchema])
  .refine(
    (config) =>
      !("model" in config) ||
      config.switchyardAlgorithm === undefined ||
      stripVariantSuffix(config.model) === SWITCHYARD_MODEL,
    {
      message: `requires model ${SWITCHYARD_MODEL}`,
      path: ["switchyardAlgorithm"],
    }
  );

export type BenchmarkRunConfig = z.infer<typeof BenchmarkRunConfigSchema>;

export type ModelBenchmarkConfig =
  | KeplerModelBenchmarkConfig
  | InjectedBenchmarkRunConfig;

export function isModelBenchmarkConfig(
  config: BenchmarkRunConfig
): config is ModelBenchmarkConfig {
  return "model" in config;
}

export function isKeplerBenchmarkConfig(
  config: BenchmarkRunConfig
): config is KeplerBenchmarkRunConfig {
  return KEPLER_BENCHMARK_ID_SET.has(config.benchmarkId);
}

export function isInjectedBenchmarkConfig(
  config: BenchmarkRunConfig
): config is InjectedBenchmarkRunConfig {
  return !isKeplerBenchmarkConfig(config);
}

const SEARCH_BENCHMARK_ID_SET: ReadonlySet<string> = new Set([
  "search_browsecomp",
  "search_hle",
  "search_dsqa",
  "search_widesearch",
] satisfies readonly ModelBenchmarkId[]);

export function isSearchBenchmarkConfig(
  config: BenchmarkRunConfig
): config is SearchBenchmarkConfig {
  return SEARCH_BENCHMARK_ID_SET.has(config.benchmarkId);
}

export function knownBenchmarkOptionKeys(
  benchmarkId: ModelBenchmarkId
): ReadonlySet<string> {
  return new Set([
    ...Object.keys(BENCHMARK_OPTIONS_SCHEMAS[benchmarkId].shape),
    ...Object.keys(ModelBenchmarkBaseSchema.shape),
    "benchmarkId",
  ]);
}

export function isModelBenchmarkId(id: string): id is ModelBenchmarkId {
  return Object.hasOwn(BENCHMARK_OPTIONS_SCHEMAS, id);
}

export function modelFromConfig(
  config: BenchmarkRunConfig
): string | undefined {
  return isModelBenchmarkConfig(config) ? config.model : undefined;
}

export function endpointIdFromConfig(
  config: BenchmarkRunConfig
): string | undefined {
  return isModelBenchmarkConfig(config) ? config.endpointId : undefined;
}
