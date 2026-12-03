# PRBench

[PRBench](https://scale.com/research/prbench) (Scale AI, 2025) evaluates professional reasoning in finance and law. Each task is an expert-written conversation. The model answers the final user turn, and a grader model checks the answer against 10–30 expert rubric criteria.

## Source and license

- Data: [`ScaleAI/PRBench`](https://huggingface.co/datasets/ScaleAI/PRBench) on Hugging Face, splits `finance` (600), `legal` (500), `finance_hard` (300) and `legal_hard` (250). The hard splits are subsets of the full ones. Implemented against dataset revision `01947c6ef913df518e6e52626a7b29f132b12d4f`. License: CC BY 4.0, © Scale AI.
- Code ported from `evals.py`, `util.py`, `criteria.py` and `constants.py` in [scaleapi/PRBench](https://github.com/scaleapi/PRBench). The grader prompt is copied verbatim. License: MIT, Copyright (c) 2026 Scale.
- Every record carries a canary string. Do not train on this data.

## Task

- The conversation is replayed as chat messages: every `prompt_i` as a user turn and every `response_i` as an assistant turn, in order. `reference_texts_i` are prepended to `prompt_i` as `Reference Text {n}:\n{text}\n\n`, as upstream does. There is no system prompt, and no temperature is sent unless the run config sets one.
- `<think>...</think>` blocks are removed from the completion before grading.
- The grader (`graderModel`, default `openai/gpt-6.2-sol`, reasoning effort high, no temperature) receives the conversation and one criterion title per call, and returns `{"explanation", "criteria_met"}`. Invalid output is retried up to 3 times, then the sample is skipped. Upstream counts an unparseable grade as not met.
- Upstream's grader is `openai/o4-mini` at high reasoning effort. It is no longer served on OpenRouter, so scores are not directly comparable with the paper.

## Scoring

- Each criterion has a weight from its `weight_class` (positive for important criteria, negative for detrimental ones).
- Sample score (clipped) = sum of weights of met criteria / sum of positive weights. It can be negative.
- Run score = `max(0, mean(sample scores))`, upstream's `mean_clipped`, which the paper reports.
- `runLevelScores` also reports `mean_normalized` (`(points - min) / (max - min)`), and `split:*`, `field:*`, `topic:*` and `category:*` (criteria category) scores, each with `:n_samples`.
- Per-sample `C`/`I` is `score >= 0.5`. It is only a convenience; use the run score.

| option | type | default | description |
| --- | --- | --- | --- |
| `graderModel` | string | `openai/gpt-6.2-sol` | Model that grades responses. |
| `subset` | enum | `all` | `all` (finance + legal), `finance`, `legal`, `finance_hard`, `legal_hard`. |

## Cost

A full `all` run makes 1,100 model calls and 18,692 grader calls (one per criterion). Many conversations are long multi-turn transcripts, so grader prompts are large.
