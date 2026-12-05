# Wikipedia page reconstruction parity (`search_wiki_reconstruct`)

The model is given only a subject title and a subject type (person, event, concept, period, ...). It has to write the full English Wikipedia article for that subject as one self-contained HTML document, using web search to find sources. Wikipedia, its sister projects, and its known mirrors are excluded from search and fetch. The output is then compared mechanically against the live Wikipedia article for that subject. No model acts as a judge.

## Running

The subject list is not part of this repository. Point the benchmark at a local JSON file:

```json
[
  { "title": "Ada Lovelace", "category": "person" },
  { "title": "Treaty of Westphalia", "category": "event" }
]
```

```sh
WIKI_RECONSTRUCT_SUBJECTS_FILE=/path/to/subjects.json \
OPENROUTER_API_KEY=... \
bun run bench -- --benchmark search_wiki_reconstruct --model openai/gpt-4.1-mini --limit 2
```

`category` must be one of `person`, `event`, `concept`, `period`, `place`, `organization`, `work`, `other`. Titles must be unique.

## Reference pages

At dataset load time, the reference for each subject is fetched from the [MediaWiki parse API](https://www.mediawiki.org/wiki/API:Parsing_wikitext) (`action=parse`, redirects followed). The revision id that was scored is recorded in each sample's metadata and grade, so a run can be reproduced against the same revision later. The same revision is also fetched as the full skinned page (`/w/index.php?oldid=<rev>`) with its stylesheets inlined; the stylesheet hash is recorded as `reference_css_hash` because skin CSS is not pinned by revision. Wikipedia text is available under [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). It is fetched at run time and is never stored in this repository.

## Leak control

- The model under test gets only two harness-side function tools, `web_search` and `web_fetch`; no server tools are attached to its requests. `web_search` runs a separate request with the search server tool (Exa engine, `excludedDomains` set), reads the raw results (URL, title, text excerpt) from the tool's round-trip payload, drops results on blocked domains, and replaces blocked URLs and hostnames in the remaining text with `[removed]`. No model-written summary is passed on. `web_fetch` fetches pages from the harness, refuses blocked, private and local hosts, search engine result pages (Bing, Google, DuckDuckGo and others, which would carry Wikipedia titles and snippets), and redirects to any of them, converts HTML to text with permitted links and image URLs (with alt text) only, strips blocked URLs, and truncates to 20,000 characters. Blocked domains are the harness's default leak blocklist plus the Wikipedia and mirror domains in `blocklist.ts`, merged with any domains the lane config adds.
- Every URL returned by the search and fetch tools (every non-message response item) is checked against the same domains. If any matches, `retrievalLeak` is set and `overall` is 0. `retrievedUrlCount` records how many URLs were checked.
- The solver metadata records the trace: `turns`, `maxTurns`, whether the stop-and-write nudge fired (`nudgeFired`, `nudgeTurn`, `nudgeReason`), and each tool call with its turn, argument, whether it was refused, and the exact text returned to the model.
- Any Wikipedia or mirror URL in the output (outside `img` `src`/`srcset`) sets `wikipediaLeak` and makes that sample's `overall` score 0.

## Scoring

Both pages go through the same HTML extractor. The extractor removes navboxes, hatnotes, edit links, and styles, splits the page into a lead and `h2`–`h4` sections, and classifies each section as `content`, `see_also`, `notes`, `references`, `bibliography`, `further_reading`, or `external_links`. It also collects reference-list URLs (normalized, with archive wrappers removed), inline citations, `/wiki/` link targets, infobox field labels, figures, and `wikitable`s.

Each metric is in [0, 1] or `null`. Metrics are grouped in `SCORE_GROUPS`: `content` (length, lead, sections, headings, alignment, linked subjects, terms, phrases, numbers, infobox fields), `sources` (reference count, URLs, domains, inline citations), `blocks` (count ratios of figures with images, wikitables, images, colour-coded cells, list items, navboxes and paragraphs; a block type the reference lacks is `null`), and `styling` (`rendered_style_f1`, `null` when rendering fails). Each group is the mean of its non-null metrics, and `overall` is the geometric mean of the non-null groups, so a weak group pulls the total down instead of being averaged away. `section_type_f1` and `style_feature_f1` are reported but not in any group.

| metric | definition |
| --- | --- |
| `length_ratio` | min/max of total word counts |
| `lead_length_ratio` | min/max of lead word counts |
| `section_count_ratio` | min/max of content-section counts |
| `section_heading_f1` | F1 of content sections matched by heading-token overlap ≥ 0.5 |
| `section_type_f1` | multiset F1 of end-matter section types |
| `section_alignment` | reference-word-weighted mean of per-section scores (mean of length ratio and top-20 term recall); unmatched sections score 0 |
| `reference_count_ratio` | min/max of reference-list sizes |
| `reference_url_f1` | F1 of the sets of normalized reference URLs (host without `www.`/`m.`/`amp.`, lower-cased path without query, fragment, `index.html` or trailing slash; archive wrappers removed) |
| `reference_domain_f1` | F1 of the sets of reference domains |
| `inline_citation_ratio` | min/max of inline citation counts |
| `linked_subject_recall` | share of the reference page's linked subjects that the output links to or mentions |
| `key_term_f1` | F1 of the top-50 content terms |
| `phrase_f1` | F1 of the top-50 repeated 2–3-grams |
| `number_f1` | F1 of the sets of numbers (years, counts, figures) |
| `infobox_field_f1` | F1 of infobox field labels (0 when only one page has an infobox) |
| `figure_count_ratio` | min/max of counts of `figure` elements that contain an `img` |
| `table_count_ratio` | min/max of `wikitable` counts |
| `style_feature_f1` | F1 of the page layout features each page uses: infobox, lead, bold title in the lead, `h2`/`h3`/`h4` levels, figure, figcaption, wikitable, inline citations, reference list, and each end-matter section type |
| `rendered_style_f1` | Both pages are rendered offline in headless Chrome twice, with and without their CSS (`WIKI_RECONSTRUCT_CHROME` sets the binary, default `google-chrome`). For each element kind (infobox, `h2`–`h4`, paragraph, wikitable, figure, inline citation, reference item), the most common computed value of each style property (font size in 2 px bins, generic font family, bold or not, colour and background in 16-level RGB bins, float, borders, alignment, display), plus the x offset and width of infoboxes, figures and tables relative to the text column, is kept only when it differs from the unstyled render. The metric is the F1 of the two pages' kept values, so a page with no CSS scores 0. |

The per-sample grade also contains typed page counts for both pages and one row per reference content section: matched heading, word counts, length ratio, term recall, and score. A sample counts as correct when `overall` ≥ 0.5. The primary score is the mean `overall`.
