import type { Effect } from "effect/Effect";
import { succeed, tryPromise } from "effect/Effect";

export type ApiKey = string | (() => Promise<string>);

export function resolveApiKey(apiKey: ApiKey): Promise<string> {
  return typeof apiKey === "string" ? Promise.resolve(apiKey) : apiKey();
}

export function apiKeyToken<E>(
  apiKey: ApiKey,
  onError: (message: string) => E
): Effect<string, E> {
  return typeof apiKey === "string"
    ? succeed(apiKey)
    : tryPromise({
        try: () => apiKey(),
        catch: (error) =>
          onError(
            `OpenRouter credential unavailable: ${error instanceof Error ? error.message : "unknown error"}`
          ),
      });
}
