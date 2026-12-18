# OpenRouter Benchmark Harness

OpenRouter's internal benchmarking harness, externalized for transparency. We port benchmarks here so we can run them scalably on our infrastructure and iterate quickly.

```sh
bun install
OPENROUTER_API_KEY=... bun run bench -- --benchmark gpqa_diamond --model openai/gpt-4o-mini --limit 5
```

See [CONTRIBUTING.md](CONTRIBUTING.md) before proposing changes. Report security issues privately as described in [SECURITY.md](SECURITY.md).

## Run a different solver

Trusted callers of `runBenchmarkById` can replace the solver on `mmlu_pro` and `gpqa_diamond` without cloning a benchmark or changing its dataset, scorer or ID. Check `getBenchmark(id)?.makeLayerWithSolver` before scheduling. Other benchmarks reject an override. Omitting it preserves the original solver.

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
