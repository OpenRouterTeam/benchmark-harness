# OpenRouter Benchmark Harness

OpenRouter's internal benchmarking harness, externalized for transparency. We port benchmarks here so we can run them scalably on our infrastructure and iterate quickly.

```sh
bun install
OPENROUTER_API_KEY=... bun run bench -- --benchmark gpqa_diamond --model openai/gpt-4o-mini --limit 5
```

### Authenticate with workload identity

Instead of an API key, set `OPENROUTER_FEDERATION_POLICY_ID` to an OpenRouter workload identity federation policy. The CLI exchanges an OIDC token for a short-lived access token and refreshes it before it expires. Set only one of the two: both together is an error.

- On GCP (GKE Workload Identity, Cloud Run, GCE), the token comes from the metadata server. `OPENROUTER_OIDC_AUDIENCE` sets its audience (default `https://openrouter.ai`); it must match the policy.
- Locally, set `OPENROUTER_OIDC_TOKEN_COMMAND` to a command that prints an OIDC token whose issuer, subject and audience match the policy, for example `gcloud auth print-identity-token --impersonate-service-account=<service account> --audiences=https://openrouter.ai`.

```sh
OPENROUTER_FEDERATION_POLICY_ID=<policy id> \
OPENROUTER_OIDC_TOKEN_COMMAND='gcloud auth print-identity-token --impersonate-service-account=<service account> --audiences=https://openrouter.ai' \
  bun run bench -- --benchmark gpqa_diamond --model openai/gpt-4o-mini --limit 5
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before proposing changes. Report security issues privately as described in [SECURITY.md](SECURITY.md).
