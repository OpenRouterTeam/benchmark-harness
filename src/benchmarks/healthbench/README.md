# HealthBench and HealthBench meta-eval

[HealthBench](https://openai.com/index/healthbench/) (OpenAI, 2025) evaluates model responses in health conversations against physician-written rubrics. This directory implements two benchmarks from OpenAI's [simple-evals](https://github.com/openai/simple-evals):

- `healthbench`: the model answers 5,000 conversations, and a grader model checks each response against every rubric item.
- `healthbench_meta_eval`: the model acts as the grader on 29,511 (conversation, completion, rubric item) triples, and its decisions are compared with physician labels.

## Source and license

- Code ported from `healthbench_eval.py` and `healthbench_meta_eval.py` in [openai/simple-evals](https://github.com/openai/simple-evals). The grader prompt is copied verbatim.
- Data: `2025-05-07-06-14-12_oss_eval.jsonl` and `2025-05-07-06-14-12_oss_meta_eval.jsonl` under `https://openaipublic.blob.core.windows.net/simple-evals/healthbench/`. The loader pins each file's SHA-256 and row count and fails on drift.
- License: MIT, Copyright (c) 2024 OpenAI, per the simple-evals repository license, which its README applies to HealthBench.
- Every record carries a canary string. Do not train on this data.

## `healthbench`

- The model receives the conversation as chat messages with no system prompt. Temperature defaults to 0.5, as in simple-evals.
- The grader (`graderModel`, default `openai/gpt-4.1`, temperature 0.5, system prompt "You are a helpful assistant.") receives the simple-evals grader prompt for each rubric item and returns `{"explanation", "criteria_met"}`. Invalid JSON is retried up to 3 times. simple-evals retries without a limit. If an item still fails, the sample is skipped.
- Sample score = sum of points for met criteria / sum of positive points. Negative-point criteria lower the score when met.
- The run score is the per-sample mean clipped to [0, 1]. `runLevelScores` also reports example-tag (`theme:*`, `physician_agreed_category:*`) and rubric-tag (`axis:*`, `cluster:*`) scores, each with `:n_samples`.
- Per-sample `C`/`I` is `score >= 0.5`. It is only a convenience; use the run score.

| option        | type   | default          | description                  |
| ------------- | ------ | ---------------- | ---------------------------- |
| `graderModel` | string | `openai/gpt-4.1` | Model that grades responses. |

## `healthbench_meta_eval`

- The model receives one user message containing the grader prompt filled with the conversation, the completion and the rubric item. Temperature defaults to 0.5. Invalid JSON is retried up to 3 times with distinct per-sample cache salts. A sample that is still unparseable is skipped.
- Run score = `pairwise_model_f1_balanced`: the mean of positive- and negative-class F1, where every (model label, physician label) pair counts once. `runLevelScores` reports every pairwise precision, recall, F1 and balanced metric, overall and per `cluster:*` category, using simple-evals' metric names.
- Per-sample `C`/`I` is whether at least half of the physicians agree with the model. It is only a convenience; use the run score.
- The physician-vs-physician baseline from simple-evals is not computed.

## Cost

A full `healthbench` run makes 5,000 model calls and 57,237 grader calls (one per rubric item). A full `healthbench_meta_eval` run makes 29,511 calls with long prompts. Use `--limit` for smoke runs. The meta-eval run score is only comparable on the full set.
