# context_needle

Checks that an endpoint serves the context window it advertises. Each sample is one synthetic prompt of telemetry records with three labeled codes planted at 1%, 50% and 99% depth. The model must return all three codes as JSON. A sample passes when every code appears verbatim in the completion.

The samples form a ladder: 32k tokens, doubled until the next rung would pass `fillFraction` (default 0.9) of `contextLength`, plus a final rung at that fraction. Rung sizes are estimates from `tokensPerRecord`. Measure it for each model's tokenizer and pass the same value to every endpoint of that model, so all of them see identical prompts.

The task is deliberately easy. A healthy endpoint recalls every code at every rung, so a miss, a context-length error below the advertised window or a large shortfall in reported input tokens points at truncation or a misconfigured window rather than model quality. Compare an endpoint against other endpoints of the same model on the same rung.

```sh
bun run bench --benchmark context_needle --model <model> \
  --reasoning-effort none \
  --solver-config '{"contextLength":262144,"tokensPerRecord":45,"providerOnly":["<provider>"],"allowFallbacks":false,"maxTokens":256}'
```

## Provenance and license

The dataset is generated at run time by `haystack.ts` and contains no third-party data. The prompt format follows the long-context truncation audits published in the llm-verification project. Generated data is CC-BY-4.0; code is Apache-2.0.
