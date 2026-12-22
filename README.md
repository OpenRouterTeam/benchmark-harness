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

## Choose a model per request

Pass a trusted local policy to `runBenchmarkById` for any built-in model benchmark. This covers MMLU-Pro, GPQA Diamond, MMMU-Pro Vision, VGI, IFStruct, ProfBench, ProfBench Judge (chat), both Tau suites, both tool-call suites and all four search suites. DRACO panels, injected benchmarks and the separate ProfBench Decisions API have no compatible model call. The native solver still constructs the prompt, including GPQA's system message. A decision changes only the model. Provider retries reuse it, and the scorer runs independently.

```ts
import { definePolicy } from "@openrouter/bench-harness/client-routing";

const policy = definePolicy({
  id: "adaptive-v1",
  initialState: { failures: 0, warm: false },
  route({ requestedModel, candidates, messages, state }) {
    const long = messages.some(m => m.content.length > 1500);
    const cheap = candidates[1];
    return { model: cheap && !long && !state.failures && !state.warm ? cheap : requestedModel };
  },
  onResponse({ response, state }) {
    const warm = response.selectedModel === "openai/gpt-4.1-mini" &&
      response.responseCacheHit === false && (response.usage.cachedTokens ?? 0) > 0;
    return { failures: response.failed ? state.failures + 1 : 0, warm };
  },
});

const result = await runBenchmarkById({
  ...run,
  routing: { policy, candidates: ["openai/gpt-4.1-mini", "openai/gpt-4.1-nano"], onReceipt: record },
});
```

Include the configured model in the candidates. The policy gets detached text messages, tool names, requested model and candidates. Media stays on the original inference request. Only solver calls are routed. Search judges, ProfBench graders and simulated Tau users keep their own model settings. `toolNames` lists declared tools, so the search plugin lane reports none. Use a stable ID for each version of the policy and its settings. The local store records `routerId` in the filename and benchmark config.

- Set `initialState` to give the policy memory. One `runBenchmarkById` call shares that memory across all its samples, epochs and turns, and the next call starts over. Return `{ model, state }` to replace it, or omit `state` to keep it. Only the returned state commits. It must be JSON of at most 65,536 UTF-8 bytes.
- `onResponse` returns the next state once per generation after streaming and retries. It sees the requested, selected and served models, cost in USD, input/output/total tokens, elapsed milliseconds and failure status. `failed` means the generation failed, not that the answer scored badly. An accepted blank or incomplete answer is not a failure. A canceled run may skip the last receipts. Missing measurements are null. The synchronous receipt sink also gets sample and epoch for joining scores.
- State changes are serialized while inference can overlap. Responses update the latest state in completion order, so what a decision sees depends on concurrency. For direct calls use `createRoutingSession` and pass each result to `session.onResponse`.

`usage.cachedTokens` and `usage.cacheWriteTokens` describe prompt reuse and writes. `usage.reasoningTokens` is a breakdown of output tokens. A zero is a reported zero. Missing fields stay `null`, even when the SDK needs defaults to decode a response. `responseCacheHit` describes a whole-response replay, based exclusively on an explicit OpenRouter HIT or MISS header. `httpStatus` is the last attempt’s upstream HTTP status or `null` if no response arrived. Latency includes retries. Costs and token counts describe the final attempt.

Callbacks run as trusted host code with no sandbox or auxiliary inference budget. Never load code from job JSON.

Unsupported benchmarks, solver overrides, model lists, endpoint pins, router options and extra bodies are rejected. A denied decision or `route` error stops the run before sending that request. An `onResponse` or `onReceipt` error stops it after the response, which is not scored.

## Run a different solver

Trusted callers of `runBenchmarkById` can replace the solver on any benchmark without cloning it or changing its dataset, scorer or ID. LLM judges run in scorers, so a replaced solver is still graded. Omitting it preserves the original solver.

```ts
const result = await runBenchmarkById({
  ...run,
  solverOverride: { id: policyFingerprint, solve: isolatedSolver },
});
```

`solve` is an in-process `SolverService`, not a command or a plugin path from job JSON. Resolve it from trusted application code. The service sees the full task state: pass only the task instruction to an external agent, never grading targets, private metadata or the runner's credentials. The caller owns isolation, model settings, limits, usage attribution and cancellation. Use a fresh session per run and a stable ID specific to the solver and policy. The ID is returned as `solverId` and recorded in the local result filename and Parquet `benchmark_config`; keep these runs separate from default model scores.

The override replaces the **entire** default solver, including any solver-specific instructions (for example, GPQA's system message). It does not inherit the default model's generation settings. Keep the reported model and configuration consistent with what the replacement actually runs, and use separate checkpoint stores for different solvers.

## Router cost tiers

Select a Jev tier with `--model typesafe/jev-router --cost-tier low`, `medium`, or `high`. The harness sends `plugins: [{ "id": "jev-router", "cost_tier": "high" }]` for high, including subsequent turns. Omitting the tier preserves the API's configured default. Cost tier and reasoning effort are separate settings.

The same `--cost-tier` option works with `openrouter/auto` and `openrouter/auto-beta`, using their respective `auto-router` and `auto-beta-router` plugin IDs. All three share request construction across ordinary model calls and search. Auto Router's numeric tradeoff and model-pinning controls are not sent to Jev.

To benchmark the current live policy, leave `experimentIds` unset. A Jev experiment selects its own routing configuration before the cost tier is resolved; combining an old experiment with `costTier: "high"` does not select the current live high configuration.
