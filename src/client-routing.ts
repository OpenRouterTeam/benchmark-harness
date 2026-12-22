import { z } from "zod";

const model = z.string().min(1).max(256).regex(/^\S+$/u);
const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}$/u);
const decision = z.strictObject({ model });
const message = z.object({ role: z.string(), content: z.string() });
const request = z.object({
  requestedModel: model,
  messages: z.array(message),
  toolNames: z.array(z.string()),
});

export interface RoutingRequest {
  readonly requestedModel: string;
  readonly messages: readonly {
    readonly role: string;
    readonly content: string;
  }[];
  readonly toolNames: readonly string[];
  readonly candidates: readonly string[];
}

export type RoutingDecision = z.infer<typeof decision>;

export interface RoutingPolicy {
  readonly id: string;
  readonly route: (
    input: RoutingRequest
  ) => RoutingDecision | Promise<RoutingDecision>;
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

export interface BenchmarkRouting extends ClientRouting {
  readonly onReceipt: (
    receipt: RoutingReceipt & {
      readonly sampleId: string | undefined;
      readonly epoch: number | undefined;
      readonly servedModel: string | null;
      readonly costUsd: number | null;
      readonly failed: boolean;
    }
  ) => void;
}

export function defineRouter(policy: RoutingPolicy): RoutingPolicy {
  if (!id.safeParse(policy.id).success || typeof policy.route !== "function") {
    throw new Error("Invalid routing policy");
  }
  return policy;
}

export function validateRouting(
  routing: ClientRouting,
  requestedModel: string
): void {
  defineRouter(routing.policy);
  const models = z.array(model).min(1).parse(routing.candidates);
  if (
    !models.includes(requestedModel) ||
    new Set(models).size !== models.length
  ) {
    throw new Error("Expected unique candidates including the requested model");
  }
}

/** Only detached, solver-visible fields cross this boundary. Trusted code, not a sandbox. */
export async function routeRequest(
  routing: ClientRouting,
  input: Omit<RoutingRequest, "candidates">
): Promise<RoutingReceipt> {
  const parsed = request.parse(input);
  validateRouting(routing, parsed.requestedModel);
  const allowed = new Set(routing.candidates);
  const policyId = routing.policy.id;
  const started = performance.now();
  const result = decision.parse(
    await routing.policy.route({
      ...parsed,
      candidates: [...allowed],
    })
  );
  if (!allowed.has(result.model)) {
    throw new Error("Selected model outside routing candidates");
  }
  return {
    policyId,
    requestedModel: input.requestedModel,
    selectedModel: result.model,
    decisionMs: performance.now() - started,
  };
}
