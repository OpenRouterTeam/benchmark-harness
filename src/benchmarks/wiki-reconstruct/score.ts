import { z } from "../../internal/zod";
import type { PageSection, PageStructure } from "./extract";
import { domainOf, SECTION_TYPES } from "./extract";
import type { RenderedElement, RenderedPage } from "./render";
import {
  headingTokens,
  normalizePhrase,
  numberTokens,
  repeatedPhrases,
  tokenize,
  topTerms,
} from "./text";

export const KEY_TERM_COUNT = 50;
export const PHRASE_COUNT = 50;
export const SECTION_TERM_COUNT = 20;
export const HEADING_MATCH_THRESHOLD = 0.5;

export const WIKI_RECONSTRUCT_METRIC_NAMES = [
  "length_ratio",
  "lead_length_ratio",
  "section_count_ratio",
  "section_heading_f1",
  "section_type_f1",
  "section_alignment",
  "reference_count_ratio",
  "reference_url_f1",
  "reference_domain_f1",
  "inline_citation_ratio",
  "linked_subject_recall",
  "key_term_f1",
  "phrase_f1",
  "number_f1",
  "infobox_field_f1",
  "figure_count_ratio",
  "table_count_ratio",
  "style_feature_f1",
  "image_count_ratio",
  "style_token_f1",
  "layout_token_f1",
] as const;

export type WikiReconstructMetricName =
  (typeof WIKI_RECONSTRUCT_METRIC_NAMES)[number];

export const GRID_CHANNELS = [
  "structure",
  "text",
  "sources",
  "style",
  "layout",
] as const;

export type GridChannel = (typeof GRID_CHANNELS)[number];

export type GridComparator =
  | "ratio"
  | "set_f1"
  | "multiset_f1"
  | "recall"
  | "aligned_pair_mean";

export type GridRegion = "page" | "lead" | "section";

export interface GridRow {
  readonly metric: WikiReconstructMetricName;
  readonly channel: GridChannel;
  readonly kind: string;
  readonly field: string;
  readonly comparator: GridComparator;
  readonly region: GridRegion;
  readonly rendered: boolean;
}

export const GRID_ROWS: readonly GridRow[] = [
  {
    metric: "length_ratio",
    channel: "text",
    kind: "text",
    field: "token_count",
    comparator: "ratio",
    region: "page",
    rendered: false,
  },
  {
    metric: "lead_length_ratio",
    channel: "text",
    kind: "text",
    field: "token_count",
    comparator: "ratio",
    region: "lead",
    rendered: false,
  },
  {
    metric: "section_count_ratio",
    channel: "structure",
    kind: "heading",
    field: "count",
    comparator: "ratio",
    region: "page",
    rendered: false,
  },
  {
    metric: "section_heading_f1",
    channel: "structure",
    kind: "heading",
    field: "text_tokens",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "section_type_f1",
    channel: "structure",
    kind: "heading",
    field: "section_type",
    comparator: "multiset_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "section_alignment",
    channel: "text",
    kind: "section",
    field: "token_count+top_terms",
    comparator: "aligned_pair_mean",
    region: "section",
    rendered: false,
  },
  {
    metric: "reference_count_ratio",
    channel: "sources",
    kind: "reference_item",
    field: "count",
    comparator: "ratio",
    region: "page",
    rendered: false,
  },
  {
    metric: "reference_url_f1",
    channel: "sources",
    kind: "reference_item",
    field: "href_normalized",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "reference_domain_f1",
    channel: "sources",
    kind: "reference_item",
    field: "href_domain",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "inline_citation_ratio",
    channel: "sources",
    kind: "citation_marker",
    field: "count",
    comparator: "ratio",
    region: "page",
    rendered: false,
  },
  {
    metric: "linked_subject_recall",
    channel: "text",
    kind: "link",
    field: "target_title",
    comparator: "recall",
    region: "page",
    rendered: false,
  },
  {
    metric: "key_term_f1",
    channel: "text",
    kind: "text",
    field: "top_terms_50",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "phrase_f1",
    channel: "text",
    kind: "text",
    field: "repeated_ngrams_50",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "number_f1",
    channel: "text",
    kind: "text",
    field: "numbers",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "infobox_field_f1",
    channel: "structure",
    kind: "infobox_row",
    field: "label_tokens",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "figure_count_ratio",
    channel: "structure",
    kind: "figure",
    field: "count_with_img",
    comparator: "ratio",
    region: "page",
    rendered: false,
  },
  {
    metric: "table_count_ratio",
    channel: "structure",
    kind: "table",
    field: "count",
    comparator: "ratio",
    region: "page",
    rendered: false,
  },
  {
    metric: "style_feature_f1",
    channel: "structure",
    kind: "all_kinds",
    field: "present",
    comparator: "set_f1",
    region: "page",
    rendered: false,
  },
  {
    metric: "image_count_ratio",
    channel: "style",
    kind: "image",
    field: "count",
    comparator: "ratio",
    region: "page",
    rendered: true,
  },
  {
    metric: "style_token_f1",
    channel: "style",
    kind: "all_kinds",
    field: "computed_style_tokens",
    comparator: "set_f1",
    region: "page",
    rendered: true,
  },
  {
    metric: "layout_token_f1",
    channel: "layout",
    kind: "all_kinds",
    field: "box_tokens",
    comparator: "set_f1",
    region: "page",
    rendered: true,
  },
];

const unit = z.number().min(0).max(1);
const nullableUnit = unit.nullable();

export const WikiReconstructMetricsSchema = z.object(
  Object.fromEntries(
    WIKI_RECONSTRUCT_METRIC_NAMES.map((name) => [name, nullableUnit])
  ) as Record<WikiReconstructMetricName, typeof nullableUnit>
);

export const GridChannelsSchema = z.object(
  Object.fromEntries(
    GRID_CHANNELS.map((name) => [name, nullableUnit])
  ) as Record<GridChannel, typeof nullableUnit>
);

export type GridChannels = z.infer<typeof GridChannelsSchema>;

export type WikiReconstructMetrics = z.infer<
  typeof WikiReconstructMetricsSchema
>;

export const PageCountsSchema = z.object({
  words: z.number().int().min(0),
  leadWords: z.number().int().min(0),
  contentSections: z.number().int().min(0),
  references: z.number().int().min(0),
  referenceUrls: z.number().int().min(0),
  inlineCitations: z.number().int().min(0),
  linkedSubjects: z.number().int().min(0),
  infoboxFields: z.number().int().min(0),
  figures: z.number().int().min(0),
  tables: z.number().int().min(0),
});

export type PageCounts = z.infer<typeof PageCountsSchema>;

export const SectionAlignmentSchema = z.object({
  referenceHeading: z.string(),
  candidateHeading: z.string().nullable(),
  level: z.number().int(),
  headingSimilarity: unit,
  referenceWords: z.number().int().min(0),
  candidateWords: z.number().int().min(0),
  lengthRatio: unit,
  termRecall: unit,
  score: unit,
});

export type SectionAlignment = z.infer<typeof SectionAlignmentSchema>;

export const WikiReconstructGradeSchema = z.object({
  overall: unit,
  metrics: WikiReconstructMetricsSchema,
  channels: GridChannelsSchema,
  rendered: z.boolean(),
  candidateStyleTokens: z.array(z.string()),
  referenceStyleTokens: z.array(z.string()),
  wikipediaLeak: z.boolean(),
  leakedUrls: z.array(z.string()),
  retrievalLeak: z.boolean(),
  retrievalLeakedUrls: z.array(z.string()),
  retrievedUrlCount: z.number().int().min(0),
  candidateStyleFeatures: z.array(z.string()),
  referenceStyleFeatures: z.array(z.string()),
  referenceRevisionId: z.number().int().nullable(),
  candidate: PageCountsSchema,
  reference: PageCountsSchema,
  sections: z.array(SectionAlignmentSchema),
});

export type WikiReconstructGrade = z.infer<typeof WikiReconstructGradeSchema>;

export function ratio(a: number, b: number): number {
  if (a === 0 && b === 0) {
    return 1;
  }
  return Math.min(a, b) / Math.max(a, b);
}

export function setF1(
  predicted: Iterable<string>,
  expected: Iterable<string>
): number {
  const p = new Set(predicted);
  const e = new Set(expected);
  if (p.size === 0 && e.size === 0) {
    return 1;
  }
  const hits = [...p].filter((item) => e.has(item)).length;
  return (2 * hits) / (p.size + e.size);
}

function multisetF1(
  predicted: readonly string[],
  expected: readonly string[]
): number {
  if (predicted.length === 0 && expected.length === 0) {
    return 1;
  }
  const remaining = new Map<string, number>();
  for (const item of expected) {
    remaining.set(item, (remaining.get(item) ?? 0) + 1);
  }
  let hits = 0;
  for (const item of predicted) {
    const left = remaining.get(item) ?? 0;
    if (left > 0) {
      hits += 1;
      remaining.set(item, left - 1);
    }
  }
  return (2 * hits) / (predicted.length + expected.length);
}

function recall(items: readonly string[], pool: ReadonlySet<string>): number {
  if (items.length === 0) {
    return 1;
  }
  return items.filter((item) => pool.has(item)).length / items.length;
}

export function headingSimilarity(a: string, b: string): number {
  const ta = headingTokens(a);
  const tb = headingTokens(b);
  if (ta.size === 0 && tb.size === 0) {
    return 1;
  }
  if (ta.size === 0 || tb.size === 0) {
    return 0;
  }
  const inter = [...ta].filter((token) => tb.has(token)).length;
  return inter / Math.min(ta.size, tb.size);
}

function contentSections(page: PageStructure): readonly PageSection[] {
  return page.sections.filter((section) => section.type === "content");
}

export function matchSections(
  reference: readonly PageSection[],
  candidate: readonly PageSection[]
): ReadonlyMap<
  number,
  { readonly index: number; readonly similarity: number }
> {
  const pairs = reference
    .flatMap((ref, r) =>
      candidate.map((cand, c) => ({
        r,
        c,
        similarity: headingSimilarity(ref.heading, cand.heading),
      }))
    )
    .filter((pair) => pair.similarity >= HEADING_MATCH_THRESHOLD)
    .sort((a, b) => b.similarity - a.similarity || a.r - b.r || a.c - b.c);
  const matched = new Map<number, { index: number; similarity: number }>();
  const used = new Set<number>();
  for (const pair of pairs) {
    if (!matched.has(pair.r) && !used.has(pair.c)) {
      matched.set(pair.r, { index: pair.c, similarity: pair.similarity });
      used.add(pair.c);
    }
  }
  return matched;
}

function alignSections(
  reference: readonly PageSection[],
  candidate: readonly PageSection[]
): readonly SectionAlignment[] {
  const matches = matchSections(reference, candidate);
  return reference.map((ref, r) => {
    const match = matches.get(r);
    const cand = match === undefined ? undefined : candidate[match.index];
    if (match === undefined || cand === undefined) {
      return {
        referenceHeading: ref.heading,
        candidateHeading: null,
        level: ref.level,
        headingSimilarity: 0,
        referenceWords: ref.wordCount,
        candidateWords: 0,
        lengthRatio: 0,
        termRecall: 0,
        score: 0,
      };
    }
    const lengthRatio = ratio(ref.wordCount, cand.wordCount);
    const termRecall = recall(
      topTerms(tokenize(ref.text), SECTION_TERM_COUNT),
      new Set(tokenize(cand.text))
    );
    return {
      referenceHeading: ref.heading,
      candidateHeading: cand.heading,
      level: ref.level,
      headingSimilarity: match.similarity,
      referenceWords: ref.wordCount,
      candidateWords: cand.wordCount,
      lengthRatio,
      termRecall,
      score: (lengthRatio + termRecall) / 2,
    };
  });
}

function wordWeightedScore(sections: readonly SectionAlignment[]): number {
  const total = sections.reduce((sum, s) => sum + s.referenceWords, 0);
  if (sections.length === 0) {
    return 1;
  }
  if (total === 0) {
    return sections.reduce((sum, s) => sum + s.score, 0) / sections.length;
  }
  return (
    sections.reduce((sum, s) => sum + s.score * s.referenceWords, 0) / total
  );
}

function countsOf(page: PageStructure): PageCounts {
  return {
    words: tokenize(page.text).length,
    leadWords: tokenize(page.lead).length,
    contentSections: contentSections(page).length,
    references: page.referenceCount,
    referenceUrls: page.referenceUrls.length,
    inlineCitations: page.inlineCitationCount,
    linkedSubjects: page.linkedTitles.length,
    infoboxFields: page.infoboxFields.length,
    figures: page.figureCount,
    tables: page.tableCount,
  };
}

function linkedSubjectRecall(
  referenceTitles: readonly string[],
  candidate: PageStructure
): number {
  if (referenceTitles.length === 0) {
    return 1;
  }
  const haystack = ` ${normalizePhrase(candidate.text)} `;
  const linked = new Set(candidate.linkedTitles.map(normalizePhrase));
  const hits = referenceTitles.filter((title) => {
    const needle = normalizePhrase(title);
    return (
      needle !== "" && (linked.has(needle) || haystack.includes(` ${needle} `))
    );
  }).length;
  return hits / referenceTitles.length;
}

function sectionTypes(page: PageStructure): readonly string[] {
  return page.sections
    .map((section) => section.type)
    .filter((type) => type !== SECTION_TYPES[0]);
}

function fontClass(family: string): string {
  const value = family.toLowerCase();
  if (/monospace|courier|consolas|menlo/u.test(value)) {
    return "monospace";
  }
  if (
    /sans-serif|helvetica|arial|roboto|segoe|lato|-apple-system|verdana/u.test(
      value
    )
  ) {
    return "sans";
  }
  if (/serif|georgia|times|libertine/u.test(value)) {
    return "serif";
  }
  return "other";
}

function colorClass(value: string): string {
  const parts = /rgba?\(([^)]+)\)/u.exec(value)?.[1]?.split(",").map(Number);
  if (parts === undefined || parts.length < 3) {
    return value;
  }
  if (parts.length === 4 && parts[3] === 0) {
    return "transparent";
  }
  return parts
    .slice(0, 3)
    .map((channel) => Math.min(3, Math.floor(channel / 64)))
    .join("");
}

function styleValue(property: string, value: string): string {
  switch (property) {
    case "font-size":
      return String(Math.round(Number.parseFloat(value) / 2) * 2);
    case "font-family":
      return fontClass(value);
    case "font-weight":
      return Number(value) >= 600 ? "bold" : "normal";
    case "color":
    case "background-color":
      return colorClass(value);
    default:
      return value;
  }
}

function elementLabel(element: RenderedElement): string {
  return element.kind === "heading" ? `heading_${element.tag}` : element.kind;
}

export function styleTokens(page: RenderedPage): readonly string[] {
  return [
    ...new Set(
      page.elements
        .filter((element) => element.kind !== "image")
        .flatMap((element) =>
          Object.entries(element.style).map(
            ([property, value]) =>
              `${elementLabel(element)}:${property}=${styleValue(property, value)}`
          )
        )
    ),
  ].sort();
}

function bin(value: number): string {
  return (Math.round(Math.max(0, Math.min(1, value)) * 10) / 10).toFixed(1);
}

export function layoutTokens(page: RenderedPage): readonly string[] {
  return [
    ...new Set(
      page.elements
        .filter((element) => element.kind !== "image")
        .flatMap((element) => [
          `${elementLabel(element)}:x=${bin(element.x)}`,
          `${elementLabel(element)}:width=${bin(element.width)}`,
        ])
    ),
  ].sort();
}

function imageCount(page: RenderedPage): number {
  return page.elements.filter((element) => element.kind === "image").length;
}

function meanOf(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0
    ? null
    : present.reduce((sum, value) => sum + value, 0) / present.length;
}

export function channelScores(metrics: WikiReconstructMetrics): GridChannels {
  return Object.fromEntries(
    GRID_CHANNELS.map((channel) => [
      channel,
      meanOf(
        GRID_ROWS.filter((row) => row.channel === channel).map(
          (row) => metrics[row.metric]
        )
      ),
    ])
  ) as GridChannels;
}

export function gradePage({
  candidate,
  reference,
  leakedUrls,
  retrievalLeakedUrls = [],
  retrievedUrlCount = 0,
  referenceRevisionId,
  rendered,
}: {
  readonly rendered?: {
    readonly candidate: RenderedPage;
    readonly reference: RenderedPage;
  };
  readonly candidate: PageStructure;
  readonly reference: PageStructure;
  readonly leakedUrls: readonly string[];
  readonly retrievalLeakedUrls?: readonly string[];
  readonly retrievedUrlCount?: number;
  readonly referenceRevisionId: number | null;
}): WikiReconstructGrade {
  const candCounts = countsOf(candidate);
  const refCounts = countsOf(reference);
  const refTokens = tokenize(reference.text);
  const candTokens = tokenize(candidate.text);
  const sections = alignSections(
    contentSections(reference),
    contentSections(candidate)
  );
  const matchedCount = sections.filter(
    (s) => s.candidateHeading !== null
  ).length;
  const headingDenominator =
    refCounts.contentSections + candCounts.contentSections;
  const metrics: WikiReconstructMetrics = {
    length_ratio: ratio(candCounts.words, refCounts.words),
    lead_length_ratio: ratio(candCounts.leadWords, refCounts.leadWords),
    section_count_ratio: ratio(
      candCounts.contentSections,
      refCounts.contentSections
    ),
    section_heading_f1:
      headingDenominator === 0 ? 1 : (2 * matchedCount) / headingDenominator,
    section_type_f1: multisetF1(
      sectionTypes(candidate),
      sectionTypes(reference)
    ),
    section_alignment: wordWeightedScore(sections),
    reference_count_ratio: ratio(candCounts.references, refCounts.references),
    reference_url_f1: setF1(candidate.referenceUrls, reference.referenceUrls),
    reference_domain_f1: setF1(
      candidate.referenceUrls.map(domainOf),
      reference.referenceUrls.map(domainOf)
    ),
    inline_citation_ratio: ratio(
      candCounts.inlineCitations,
      refCounts.inlineCitations
    ),
    linked_subject_recall: linkedSubjectRecall(
      reference.linkedTitles,
      candidate
    ),
    key_term_f1: setF1(
      topTerms(candTokens, KEY_TERM_COUNT),
      topTerms(refTokens, KEY_TERM_COUNT)
    ),
    phrase_f1: setF1(
      repeatedPhrases(candTokens, PHRASE_COUNT),
      repeatedPhrases(refTokens, PHRASE_COUNT)
    ),
    number_f1: setF1(
      numberTokens(candidate.text),
      numberTokens(reference.text)
    ),
    infobox_field_f1:
      candidate.hasInfobox === reference.hasInfobox
        ? setF1(candidate.infoboxFields, reference.infoboxFields)
        : 0,
    figure_count_ratio: ratio(candCounts.figures, refCounts.figures),
    table_count_ratio: ratio(candCounts.tables, refCounts.tables),
    style_feature_f1: setF1(candidate.styleFeatures, reference.styleFeatures),
    image_count_ratio:
      rendered === undefined
        ? null
        : ratio(imageCount(rendered.candidate), imageCount(rendered.reference)),
    style_token_f1:
      rendered === undefined
        ? null
        : setF1(
            styleTokens(rendered.candidate),
            styleTokens(rendered.reference)
          ),
    layout_token_f1:
      rendered === undefined
        ? null
        : setF1(
            layoutTokens(rendered.candidate),
            layoutTokens(rendered.reference)
          ),
  };
  const wikipediaLeak = leakedUrls.length > 0;
  const retrievalLeak = retrievalLeakedUrls.length > 0;
  const channels = channelScores(metrics);
  const mean = meanOf(GRID_CHANNELS.map((channel) => channels[channel])) ?? 0;
  return {
    overall: wikipediaLeak || retrievalLeak ? 0 : mean,
    metrics,
    channels,
    rendered: rendered !== undefined,
    candidateStyleTokens:
      rendered === undefined ? [] : [...styleTokens(rendered.candidate)],
    referenceStyleTokens:
      rendered === undefined ? [] : [...styleTokens(rendered.reference)],
    wikipediaLeak,
    leakedUrls: [...leakedUrls],
    retrievalLeak,
    retrievalLeakedUrls: [...retrievalLeakedUrls],
    retrievedUrlCount,
    candidateStyleFeatures: [...candidate.styleFeatures],
    referenceStyleFeatures: [...reference.styleFeatures],
    referenceRevisionId,
    candidate: candCounts,
    reference: refCounts,
    sections: [...sections],
  };
}
