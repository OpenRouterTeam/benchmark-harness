# search_claimcheck

A search benchmark whose answer is a typed list of claims instead of prose. Each claim is `{ field, value, url, quote }` and is graded without an LLM against the page text the run fetched with `openrouter:web_fetch`.

## Tasks

Tasks are not bundled. Pass a local JSONL file with `--solver-config '{"tasksPath":"/path/tasks.jsonl"}'`. Each line matches `ClaimTaskSchema` in `task.ts`: a question, the number of items to return, typed fields (`number`, `date`, `string`, `enum`, `boolean`, `url`) with optional aliases and numeric tolerance, optional constraints (`eq`, `lte`, `gte`, `in`), optional gold values per entity, and a minimum count of distinct source domains.

## Grading

A claim is supported only when all of these hold:

1. The field is one the task asks for and the value parses as its type. Only the first claim per field per item counts.
2. The URL matches a page fetched during the run.
3. The quote (at most `maxQuoteChars`, default 400) appears in that page's stored text after whitespace, case and punctuation normalization.
4. The value appears in the quote (number within tolerance, date, URL, or a string/enum/boolean alias).
5. The entity name or an alias appears in the quote or the page title.
6. The value equals the gold value when the task has one.

Items beyond the requested count are ignored, and an item that breaks a constraint contributes no required fields. The score is supported claims over counted claims times required fields found over required fields, and 0 when fewer distinct domains back supported claims than `minDomains`. Extra prose and claims on unrequested fields add nothing. A sample is marked correct only at score 1; run-level scores report mean score, precision, recall, parse rate and the domain floor.

Not covered: whether a quote that names the entity and the value states that value about that entity (negation, comparisons). That needs a narrow judge and is not implemented.

## Example

```bash
bun run bench --benchmark search_claimcheck --model openai/gpt-5.4-nano --limit 1 \
  --solver-config '{"tasksPath":"tasks.jsonl","lane":{"webSearch":"server-tool","engine":"exa","webFetch":{}}}'
```

## Provenance and license

No third-party dataset is included; task files are supplied by the user.
