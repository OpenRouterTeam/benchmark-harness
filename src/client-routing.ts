import { z } from "zod";

export const MAX_ROUTING_STATE_BYTES = 65_536;

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

const textEncoder = new TextEncoder();

const model = z.string().min(1).max(256).regex(/^\S+$/u);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u);
const decision = z.strictObject({
  model,
  state: z.unknown().optional(),
});
const message = z.object({ role: z.string(), content: z.string() });
const request = z.object({
  requestedModel: model,
  messages: z.array(message),
  toolNames: z.array(z.string()),
});
const measurement = z.number().nonnegative().nullable();
const tokens = z.number().int().nonnegative().nullable();
const routingUsageSchema = z.strictObject({
  inputTokens: tokens,
  outputTokens: tokens,
  totalTokens: tokens,
  cachedTokens: tokens,
  cacheWriteTokens: tokens,
  reasoningTokens: tokens,
});
const routingResponseSchema = z.strictObject({
  requestedModel: model,
  selectedModel: model,
  servedModel: z.string().min(1).nullable(),
  costUsd: measurement,
  usage: routingUsageSchema,
  latencyMs: measurement,
  failed: z.boolean(),
  httpStatus: z.number().int().min(100).max(599).nullable(),
  responseCacheHit: z.boolean().nullable(),
});

export type RoutingUsage = Readonly<z.infer<typeof routingUsageSchema>>;
export type RoutingResponse = Readonly<z.infer<typeof routingResponseSchema>>;

export type RoutingRequest<
  State extends JsonValue | undefined = JsonValue | undefined,
> = {
  readonly requestedModel: string;
  readonly messages: readonly {
    readonly role: string;
    readonly content: string;
  }[];
  readonly toolNames: readonly string[];
  readonly candidates: readonly string[];
} & (undefined extends State
  ? { readonly state?: State }
  : { readonly state: State });

export interface RoutingDecision<
  State extends JsonValue | undefined = JsonValue | undefined,
> {
  readonly model: string;
  readonly state?: State;
}

export interface RoutingPolicy<
  State extends JsonValue | undefined = JsonValue | undefined,
> {
  readonly id: string;
  readonly initialState?: State;
  readonly route: (
    input: RoutingRequest<State>
  ) => RoutingDecision<State> | Promise<RoutingDecision<State>>;
  readonly onResponse?: (input: {
    readonly response: RoutingResponse;
    readonly state: State;
  }) => State | Promise<State>;
}

export interface ClientRouting {
  readonly policy: RoutingPolicy;
  readonly candidates: readonly string[];
}

export interface RoutingReceipt {
  readonly policyId: string;
  readonly requestedModel: string;
  readonly selectedModel: string;
  readonly decisionMs: number;
}

export interface BenchmarkRoutingReceipt
  extends RoutingReceipt, RoutingResponse {
  readonly sampleId: string | undefined;
  readonly epoch: number | undefined;
}

export interface BenchmarkRouting extends ClientRouting {
  readonly onReceipt: (receipt: BenchmarkRoutingReceipt) => void;
}

export interface RoutingSession {
  readonly policyId: string;
  readonly route: (
    input: Omit<RoutingRequest, "candidates" | "state">
  ) => Promise<RoutingReceipt>;
  readonly onResponse: (response: RoutingResponse) => Promise<void>;
  readonly reset: () => Promise<void>;
}

function assertJsonValue(value: unknown, seen: Set<object>): void {
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string"
  ) {
    return;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError("Routing state must contain only finite numbers");
    }
    return;
  }
  if (typeof value !== "object") {
    throw new TypeError("Routing state must be valid JSON");
  }
  if (seen.has(value)) {
    throw new Error("Routing state must not contain circular references");
  }
  seen.add(value);
  try {
    const array = Array.isArray(value);
    const proto: unknown = Object.getPrototypeOf(value);
    if (!array && proto !== Object.prototype && proto !== null) {
      throw new Error("Routing state objects must be plain JSON objects");
    }
    const keys = Object.keys(value);
    if (
      Reflect.ownKeys(value).length !== keys.length + Number(array) ||
      (array &&
        (keys.length !== value.length ||
          keys.some((key, index) => key !== String(index))))
    ) {
      throw new Error("Routing state must contain only enumerable JSON data");
    }
    for (const key of keys) {
      assertJsonValue(Object.getOwnPropertyDescriptor(value, key)?.value, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function serializeRoutingState(value: unknown): string {
  assertJsonValue(value, new Set());
  const serialized = JSON.stringify(value);
  if (textEncoder.encode(serialized).byteLength > MAX_ROUTING_STATE_BYTES) {
    throw new Error(
      `Routing state exceeds ${MAX_ROUTING_STATE_BYTES} UTF-8 bytes`
    );
  }
  return serialized;
}

function cloneRoutingState(
  serialized: string | undefined
): JsonValue | undefined {
  if (serialized === undefined) {
    return undefined;
  }
  return JSON.parse(serialized) as JsonValue;
}

function validatePolicy(policy: RoutingPolicy): string | undefined {
  if (
    !id.safeParse(policy.id).success ||
    typeof policy.route !== "function" ||
    (policy.onResponse !== undefined && typeof policy.onResponse !== "function")
  ) {
    throw new Error("Invalid routing policy");
  }
  if (policy.initialState !== undefined) {
    return serializeRoutingState(policy.initialState);
  }
  if ("initialState" in policy || policy.onResponse !== undefined) {
    throw new Error("Expected an initial routing state");
  }
  return undefined;
}

export function definePolicy<State>(
  policy: Omit<RoutingPolicy<Extract<State, JsonValue>>, "initialState"> & {
    readonly initialState: State & (State extends JsonValue ? unknown : never);
  }
): RoutingPolicy;
export function definePolicy(policy: RoutingPolicy): RoutingPolicy;
export function definePolicy(policy: RoutingPolicy): RoutingPolicy {
  validatePolicy(policy);
  return policy;
}

export const defineRouter = definePolicy;

export function validateRouting(
  routing: ClientRouting,
  requestedModel: string
): void {
  validatePolicy(routing.policy);
  const models = z.array(model).min(1).parse(routing.candidates);
  if (
    !models.includes(requestedModel) ||
    new Set(models).size !== models.length
  ) {
    throw new Error("Expected unique candidates including the requested model");
  }
}

export function createRoutingSession(routing: ClientRouting): RoutingSession {
  const initialSerializedState = validatePolicy(routing.policy);
  const validatedCandidates = z.array(model).min(1).parse(routing.candidates);
  if (new Set(validatedCandidates).size !== validatedCandidates.length) {
    throw new Error("Expected unique routing candidates");
  }
  const allowed = new Set(validatedCandidates);
  const policyId = routing.policy.id;
  let currentSerializedState = initialSerializedState;
  let queue: Promise<void> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };

  return {
    policyId,
    route: (input) =>
      enqueue(async () => {
        const parsed = request.parse(input);
        if (!allowed.has(parsed.requestedModel)) {
          throw new Error(
            "Expected unique candidates including the requested model"
          );
        }
        const started = performance.now();
        const result = decision.parse(
          await routing.policy.route({
            ...parsed,
            candidates: [...allowed],
            ...(currentSerializedState === undefined
              ? {}
              : { state: cloneRoutingState(currentSerializedState) }),
          })
        );
        if (!allowed.has(result.model)) {
          throw new Error("Selected model outside routing candidates");
        }
        if ("state" in result) {
          if (initialSerializedState === undefined) {
            throw new Error("Expected an initial routing state");
          }
          currentSerializedState = serializeRoutingState(result.state);
        }
        return {
          policyId,
          requestedModel: parsed.requestedModel,
          selectedModel: result.model,
          decisionMs: performance.now() - started,
        };
      }),
    onResponse: (response) =>
      enqueue(async () => {
        if (routing.policy.onResponse === undefined) {
          return;
        }
        const parsed = routingResponseSchema.parse(response);
        if (
          !allowed.has(parsed.requestedModel) ||
          !allowed.has(parsed.selectedModel)
        ) {
          throw new Error("Response outside routing candidates");
        }
        const nextState = await routing.policy.onResponse({
          response: parsed,
          state: cloneRoutingState(currentSerializedState),
        });
        currentSerializedState = serializeRoutingState(nextState);
      }),
    reset: () =>
      enqueue(async () => {
        currentSerializedState = initialSerializedState;
      }),
  };
}

export async function routeRequest(
  routing: ClientRouting,
  input: Omit<RoutingRequest, "candidates" | "state">
): Promise<RoutingReceipt> {
  return createRoutingSession(routing).route(input);
}
