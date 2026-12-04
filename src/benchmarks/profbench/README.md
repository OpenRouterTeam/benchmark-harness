# ProfBench

[ProfBench](https://arxiv.org/abs/2510.18941) (NVIDIA, 2025) has 40 expert-written professional tasks, 10 each in Chemistry PhD, Physics PhD, Finance MBA and Consulting MBA, with 1,162 weighted rubric criteria. Each task also ships three reference reports (o3, Grok 4, DeepSeek R1-0528), and a human expert labelled every criterion as met or not met for each report. Two benchmarks share the dataset:

- `profbench`: the model under test writes a report and a grader model checks each criterion.
- `profbench_judge`: the model under test is the grader. It judges the reference reports, and its verdicts are scored against the 3,486 human labels.

## Source and license

- Data: [`nvidia/ProfBench`](https://huggingface.co/datasets/nvidia/ProfBench), split `test`, under the NVIDIA Evaluation Dataset License. The license allows internal evaluation and benchmarking and publishing results. It forbids training on the data and redistributing or hosting it. This harness downloads it from Hugging Face at run time and does not include any of it.
- Prompt and scoring ported from [NVlabs/ProfBench](https://github.com/NVlabs/ProfBench) (`utils.py`, `score_llm_judge.py`, `score_report_generation.py`). License: MIT, Copyright 2025 NVIDIA Corporation.

## Grader prompt

Both benchmarks use the upstream prompt:

```
Response:

{response}

Evaluate whether the response above satisfies this criterion: {criterion}. Set met to true if the criterion is satisfied and false if it is not.
```

The grader call requests structured output with the JSON schema `{"met": boolean}`, and the scorer reads that field. Upstream asks for a plain Yes/No reply and checks whether it starts with `Yes`. Judges often reply with markdown such as `**Yes**` or with an empty reply, and the upstream check scores those as No. A reply that is not valid against the schema skips the sample (and, in `profbench`, the report) instead of counting as not met.

## `profbench_judge`

- 3,486 samples: 40 tasks, 3 reference reports, and every criterion. Temperature 0.6, as upstream uses for reasoning judges. Reasoning effort comes from the run config.
- `macro_f1`: macro-F1 of the judge's Yes/No verdicts against the human labels, also split by `domain:*` and criterion `type:*`.
- `bias:<model>`: mean of (judge − human) for each reference model. `bias_index` is the max minus the min of these values.
- Primary score: `mf1_bi` = `macro_f1 − bias_index`, upstream's headline judge metric. It needs verdicts on all three reference models; with fewer, `bias_index` and `mf1_bi` are omitted and the primary score is `macro_f1`. Samples are ordered criterion by criterion, so even a small `--limit` covers all three models.

## `profbench`

- One report per task per epoch. Default 4 epochs (160 reports), close to upstream's "lite" mode. Generation uses temperature 0.6.
- The grader (`graderModel`, default `openai/gpt-oss-120b`, upstream's chosen judge) uses high reasoning effort for Physics and Chemistry criteria and for Style criteria, and low effort for the rest, as upstream does.
- Report score = weight of met criteria / total weight, with weights Critical 4, Major 3, Minor 2, Additional 1.
- `overall`, the primary score, averages reports within each task, then tasks within each domain, then the four domains. `type:*` is the fraction of criteria met per criterion type.
- Upstream can attach task documents. This dataset release has no document files, so the prompt is sent alone.

| option | benchmark | default | description |
| --- | --- | --- | --- |
| `includePrompt` | `profbench_judge` | `false` | Prepend `Task:\n\n{prompt}\n\n` so the judge sees the original task. Upstream omits it. |
| `graderPrompt` | both | `upstream` | `verified` adds guidance to check inputs and whole-response consistency, not just presence. |
| `graderModel` | `profbench` | `openai/gpt-oss-120b` | Model that grades each report. |
