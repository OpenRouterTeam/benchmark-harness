import { describe, expect, it } from "bun:test";

import { resolveApiKey } from "./api-key";
import {
  commandIdentityToken,
  createWorkloadIdentityApiKey,
  gcpMetadataIdentityToken,
} from "./workload-identity";

const POLICY_ID = "6f1c7a1e-3b8e-4d7e-9a43-5d6c1f7f2b10";

function exchangeFetcher(replies: readonly Response[]) {
  const requests: { url: string; body: unknown }[] = [];
  let index = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({
      url: request.url,
      body: Object.fromEntries(new URLSearchParams(await request.text())),
    });
    const reply = replies[Math.min(index, replies.length - 1)];
    index += 1;
    return reply === undefined ? Response.error() : reply.clone();
  };
  return { fetcher, requests };
}

function tokenReply(accessToken: string, expiresIn = 300): Response {
  return Response.json({
    access_token: accessToken,
    expires_in: expiresIn,
    issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
    scope: "inference",
    token_type: "Bearer",
  });
}

describe("createWorkloadIdentityApiKey", () => {
  it("exchanges the subject token with the policy at the production endpoint", async () => {
    const { fetcher, requests } = exchangeFetcher([tokenReply("access-1")]);
    const apiKey = createWorkloadIdentityApiKey({
      federationPolicyId: POLICY_ID,
      subjectToken: () => Promise.resolve("subject-jwt"),
      fetcher,
    });

    expect(await resolveApiKey(apiKey)).toBe("access-1");
    expect(requests).toEqual([
      {
        url: "https://openrouter.ai/api/v1/oauth/token",
        body: {
          federation_policy_id: POLICY_ID,
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token: "subject-jwt",
          subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
          scope: "inference",
        },
      },
    ]);
  });

  it("reuses the token until two minutes before it expires", async () => {
    let now = 0;
    const { fetcher, requests } = exchangeFetcher([
      tokenReply("access-1"),
      tokenReply("access-2"),
    ]);
    const apiKey = createWorkloadIdentityApiKey({
      federationPolicyId: POLICY_ID,
      subjectToken: () => Promise.resolve("subject-jwt"),
      fetcher,
      now: () => now,
    });

    expect(await resolveApiKey(apiKey)).toBe("access-1");
    now = 179_000;
    expect(await resolveApiKey(apiKey)).toBe("access-1");
    now = 181_000;
    expect(await resolveApiKey(apiKey)).toBe("access-2");
    expect(requests).toHaveLength(2);
  });

  it("reuses a token shorter than the refresh margin for half its lifetime", async () => {
    let now = 0;
    const { fetcher, requests } = exchangeFetcher([
      tokenReply("access-1", 60),
      tokenReply("access-2", 60),
    ]);
    const apiKey = createWorkloadIdentityApiKey({
      federationPolicyId: POLICY_ID,
      subjectToken: () => Promise.resolve("subject-jwt"),
      fetcher,
      now: () => now,
    });

    expect(await resolveApiKey(apiKey)).toBe("access-1");
    now = 29_000;
    expect(await resolveApiKey(apiKey)).toBe("access-1");
    now = 30_000;
    expect(await resolveApiKey(apiKey)).toBe("access-2");
    expect(requests).toHaveLength(2);
  });

  it("shares one exchange between concurrent callers", async () => {
    const { fetcher, requests } = exchangeFetcher([tokenReply("access-1")]);
    const apiKey = createWorkloadIdentityApiKey({
      federationPolicyId: POLICY_ID,
      subjectToken: () => Promise.resolve("subject-jwt"),
      fetcher,
    });

    const tokens = await Promise.all([
      resolveApiKey(apiKey),
      resolveApiKey(apiKey),
    ]);

    expect(tokens).toEqual(["access-1", "access-1"]);
    expect(requests).toHaveLength(1);
  });

  it("reports the OAuth error code without the subject token", async () => {
    const { fetcher } = exchangeFetcher([
      Response.json(
        { error: "invalid_grant", error_description: "no matching policy" },
        { status: 400 }
      ),
    ]);
    const apiKey = createWorkloadIdentityApiKey({
      federationPolicyId: POLICY_ID,
      subjectToken: () => Promise.resolve("subject-jwt"),
      fetcher,
    });

    const failure = await resolveApiKey(apiKey).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      "OpenRouter token exchange failed (invalid_grant)"
    );
  });
});

describe("gcpMetadataIdentityToken", () => {
  it("requests a full-format identity token for the audience", async () => {
    const seen: { url: string; flavor: string | null }[] = [];
    const source = gcpMetadataIdentityToken(
      "https://openrouter.ai",
      (input, init) => {
        const request = new Request(input, init);
        seen.push({
          url: request.url,
          flavor: request.headers.get("Metadata-Flavor"),
        });
        return Promise.resolve(new Response("google-jwt\n"));
      }
    );

    expect(await source()).toBe("google-jwt");
    expect(seen).toEqual([
      {
        url: "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=https%3A%2F%2Fopenrouter.ai&format=full",
        flavor: "Google",
      },
    ]);
  });

  it("fails on a non-200 reply", async () => {
    const source = gcpMetadataIdentityToken("https://openrouter.ai", () =>
      Promise.resolve(new Response("denied", { status: 403 }))
    );

    await expect(source()).rejects.toThrow("Google metadata returned HTTP 403");
  });
});

describe("commandIdentityToken", () => {
  it("returns the command's trimmed output", async () => {
    expect(await commandIdentityToken("printf ' local-jwt \\n'")()).toBe(
      "local-jwt"
    );
  });

  it("fails without echoing output when the command exits non-zero", async () => {
    await expect(
      commandIdentityToken("echo secret-output; exit 3")()
    ).rejects.toThrow("OIDC token command failed (exit 3)");
  });

  it("fails when the command prints nothing", async () => {
    await expect(commandIdentityToken("true")()).rejects.toThrow(
      "OIDC token command returned no usable token"
    );
  });
});
