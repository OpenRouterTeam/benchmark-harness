import type { Effect } from "effect/Effect";
import { gen, tapError, tryPromise } from "effect/Effect";

import type {
  BenchmarkRouting,
  RoutingRequest,
  RoutingResponse,
} from "../client-routing";
import { createRoutingSession } from "../client-routing";
import { ModelError } from "../harness/core";
import { getCurrentSampleId } from "../runtime/request-session-id";
import { getCurrentEpoch } from "../runtime/response-cache";
import { routingFeedback } from "./routing-feedback";

export type RoutingObservation = ReturnType<typeof routingFeedback>;

// One session per solver layer. The native transport owns its entire retry loop.
export function makeGenerationRouter(routing: BenchmarkRouting | undefined) {
  const session = routing && createRoutingSession(routing);
  return function generate<A, E>(
    input: Omit<RoutingRequest, "candidates" | "state">,
    send: (model: string, observation?: RoutingObservation) => Effect<A, E>
  ): Effect<A, E | ModelError> {
    if (!routing || !session) {
      return send(input.requestedModel);
    }
    return gen(function* () {
      const receipt = yield* tryPromise({
        try: () => session.route(input),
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
          catch: () => new ModelError({ message: "Client routing failed" }),
        });
      const result = yield* send(receipt.selectedModel, observation).pipe(
        tapError(() => report(true))
      );
      yield* report(observation.failed());
      return result;
    });
  };
}
