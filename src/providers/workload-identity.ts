import { execFile } from "node:child_process";

import { OpenRouterCore } from "@openrouter/sdk/core";
import { oAuthCreateOauthToken } from "@openrouter/sdk/funcs/oAuthCreateOauthToken";
import { HTTPClient } from "@openrouter/sdk/lib/http";
import { OAuthErrorResponse } from "@openrouter/sdk/models/errors/oautherrorresponse";

import type { ApiKey } from "./api-key";

export type SubjectTokenSource = () => Promise<string>;
type Fetcher = (
  input: RequestInfo | URL,
  init?: RequestInit
) => Promise<Response>;

export const DEFAULT_OIDC_AUDIENCE = "https://openrouter.ai";
const METADATA_IDENTITY_URL =
  "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity";
const REQUEST_TIMEOUT_MS = 30_000;
const REFRESH_MARGIN_MS = 120_000;
const MAX_TOKEN_LENGTH = 16_384;

export class WorkloadIdentityError extends Error {
  override readonly name = "WorkloadIdentityError";
}

export function gcpMetadataIdentityToken(
  audience: string,
  fetcher: Fetcher = fetch
): SubjectTokenSource {
  return async () => {
    const query = new URLSearchParams({ audience, format: "full" });
    const response = await fetcher(`${METADATA_IDENTITY_URL}?${query}`, {
      headers: { "Metadata-Flavor": "Google" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    }).catch(() => {
      throw new WorkloadIdentityError("Google metadata request failed");
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new WorkloadIdentityError(
        `Google metadata returned HTTP ${response.status}`
      );
    }
    const body = await response.text();
    return subjectToken(body.trim(), "Google metadata");
  };
}

export function commandIdentityToken(command: string): SubjectTokenSource {
  return () =>
    new Promise((resolve, reject) => {
      execFile(
        "/bin/sh",
        ["-c", command],
        { timeout: REQUEST_TIMEOUT_MS, maxBuffer: MAX_TOKEN_LENGTH },
        (error, stdout) => {
          if (error !== null) {
            reject(
              new WorkloadIdentityError(
                `OIDC token command failed${error.code === undefined ? "" : ` (exit ${String(error.code)})`}`
              )
            );
            return;
          }
          try {
            resolve(subjectToken(stdout.trim(), "OIDC token command"));
          } catch (invalid) {
            reject(invalid);
          }
        }
      );
    });
}

function subjectToken(token: string, source: string): string {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new WorkloadIdentityError(`${source} returned no usable token`);
  }
  return token;
}

export function createWorkloadIdentityApiKey(config: {
  readonly federationPolicyId: string;
  readonly subjectToken: SubjectTokenSource;
  readonly fetcher?: Fetcher;
  readonly now?: () => number;
}): ApiKey {
  const now = config.now ?? Date.now;
  const client = new OpenRouterCore({
    apiKey: "",
    server: "production",
    debugLogger: { group() {}, groupEnd() {}, log() {} },
    httpClient: new HTTPClient({ fetcher: config.fetcher ?? fetch }),
    timeoutMs: REQUEST_TIMEOUT_MS,
    retryConfig: { strategy: "none" },
  });
  let cached:
    | { readonly token: string; readonly refreshAt: number }
    | undefined;
  let pending: Promise<string> | undefined;

  const exchange = async (): Promise<string> => {
    const subject = await config.subjectToken();
    const startedAt = now();
    const result = await oAuthCreateOauthToken(
      client,
      {
        tokenExchangeRequest: {
          federationPolicyId: config.federationPolicyId,
          grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
          subjectToken: subject,
          subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
          scope: "inference",
        },
      },
      { fetchOptions: { redirect: "error" } }
    ).catch(() => {
      throw new WorkloadIdentityError("OpenRouter token exchange failed");
    });
    if (!result.ok) {
      const code =
        result.error instanceof OAuthErrorResponse
          ? ` (${result.error.error})`
          : "";
      throw new WorkloadIdentityError(
        `OpenRouter token exchange failed${code}`
      );
    }
    const { accessToken, expiresIn } = result.value;
    const lifetimeMs = expiresIn * 1000;
    cached = {
      token: accessToken,
      refreshAt:
        startedAt + Math.max(lifetimeMs - REFRESH_MARGIN_MS, lifetimeMs / 2),
    };
    return accessToken;
  };

  return () => {
    if (cached !== undefined && now() < cached.refreshAt) {
      return Promise.resolve(cached.token);
    }
    pending ??= exchange().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}
