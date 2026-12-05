import { z } from "../../internal/zod";
import type { PageSection, PageStructure } from "./extract";
import { domainOf, SECTION_TYPES } from "./extract";
import {
  headingTokens,
  normalizePhrase,
  numberTokens,
  repeatedPhrases,
  tokenize,
  topTerms,
} from "./text";
import type { StyledPair } from "./visual";
import { renderedStyleF1, styleSignature } from "./visual";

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
  "rendered_style_f1",
  "image_count_ratio",
  "colored_cell_ratio",
  "list_item_ratio",
  "navbox_ratio",
  "paragraph_count_ratio",
] as const;

export const SCORE_GROUPS = {
  content: [
    "length_ratio",
    "lead_length_ratio",
    "section_count_ratio",
    "section_heading_f1",
    "section_alignment",
    "linked_subject_recall",
    "key_term_f1",
    "phrase_f1",
    "number_f1",
    "infobox_field_f1",
  ],
  sources: [
    "reference_count_ratio",
    "reference_url_f1",
    "reference_domain_f1",
    "inline_citation_ratio",
  ],
  blocks: [
    "figure_count_ratio",
    "table_count_ratio",
    "image_count_ratio",
    "colored_cell_ratio",
    "list_item_ratio",
    "navbox_ratio",
    "paragraph_count_ratio",
  ],
  styling: ["rendered_style_f1"],
} as const satisfies Record<string, readonly string[]>;

export type ScoreGroup = keyof typeof SCORE_GROUPS;

export const SCORE_GROUP_NAMES = Object.keys(SCORE_GROUPS) as ScoreGroup[];

export type WikiReconstructMetricName =
  (typeof WIKI_RECONSTRUCT_METRIC_NAMES)[number];

const unit = z.number().min(0).max(1);

export const WikiReconstructMetricsSchema = z.object(
  Object.fromEntries(
    WIKI_RECONSTRUCT_METRIC_NAMES.map((name) => [name, unit.nullable()])
  ) as Record<WikiReconstructMetricName, z.ZodNullable<typeof unit>>
);

export const ScoreGroupsSchema = z.object(
  Object.fromEntries(
    SCORE_GROUP_NAMES.map((name) => [name, unit.nullable()])
  ) as Record<ScoreGroup, z.ZodNullable<typeof unit>>
);

export type ScoreGroups = z.infer<typeof ScoreGroupsSchema>;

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
  images: z.number().int().min(0),
  coloredCells: z.number().int().min(0),
  listItems: z.number().int().min(0),
  navboxes: z.number().int().min(0),
  paragraphs: z.number().int().min(0),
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
  groups: ScoreGroupsSchema,
  metrics: WikiReconstructMetricsSchema,
  wikipediaLeak: z.boolean(),
  leakedUrls: z.array(z.string()),
  retrievalLeak: z.boolean(),
  retrievalLeakedUrls: z.array(z.string()),
  retrievedUrlCount: z.number().int().min(0),
  candidateStyleFeatures: z.array(z.string()),
  referenceStyleFeatures: z.array(z.string()),
  rendered: z.boolean(),
  candidateStyleSignature: z.array(z.string()),
  referenceStyleSignature: z.array(z.string()),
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
    images: page.blockCounts.image,
    coloredCells: page.blockCounts.colored_cell,
    listItems: page.blockCounts.list_item,
    navboxes: page.blockCounts.navbox,
    paragraphs: page.blockCounts.paragraph,
  };
}

function blockRatio(candidate: number, reference: number): number | null {
  return reference === 0 ? null : ratio(candidate, reference);
}

function meanOf(values: readonly (number | null)[]): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length === 0
    ? null
    : present.reduce((sum, value) => sum + value, 0) / present.length;
}

export function groupScores(metrics: WikiReconstructMetrics): ScoreGroups {
  return Object.fromEntries(
    SCORE_GROUP_NAMES.map((group) => [
      group,
      meanOf(
        SCORE_GROUPS[group].map(
          (name: WikiReconstructMetricName) => metrics[name]
        )
      ),
    ])
  ) as ScoreGroups;
}

export function geometricMean(values: readonly (number | null)[]): number {
  const present = values.filter((value): value is number => value !== null);
  if (present.length === 0 || present.some((value) => value === 0)) {
    return 0;
  }
  return Math.exp(
    present.reduce((sum, value) => sum + Math.log(value), 0) / present.length
  );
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
    readonly candidate: StyledPair;
    readonly reference: StyledPair;
  };
  readonly candidate: PageStructure;
  readonly reference: PageStructure;
  readonly leakedUrls: readonly string[];
  readonly retrievalLeakedUrls?: readonly string[];
  readonly retrievedUrlCount?: number;
  readonly referenceRevisionId: number | null;
}): WikiReconstructGrade {
  const candidateSignature =
    rendered === undefined ? [] : styleSignature(rendered.candidate);
  const referenceSignature =
    rendered === undefined ? [] : styleSignature(rendered.reference);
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
    figure_count_ratio: blockRatio(candCounts.figures, refCounts.figures),
    table_count_ratio: blockRatio(candCounts.tables, refCounts.tables),
    image_count_ratio: blockRatio(candCounts.images, refCounts.images),
    colored_cell_ratio: blockRatio(
      candCounts.coloredCells,
      refCounts.coloredCells
    ),
    list_item_ratio: blockRatio(candCounts.listItems, refCounts.listItems),
    navbox_ratio: blockRatio(candCounts.navboxes, refCounts.navboxes),
    paragraph_count_ratio: blockRatio(
      candCounts.paragraphs,
      refCounts.paragraphs
    ),
    style_feature_f1: setF1(candidate.styleFeatures, reference.styleFeatures),
    rendered_style_f1:
      rendered === undefined
        ? null
        : renderedStyleF1(candidateSignature, referenceSignature),
  };
  const wikipediaLeak = leakedUrls.length > 0;
  const retrievalLeak = retrievalLeakedUrls.length > 0;
  const groups = groupScores(metrics);
  const overall = geometricMean(SCORE_GROUP_NAMES.map((name) => groups[name]));
  return {
    overall: wikipediaLeak || retrievalLeak ? 0 : overall,
    groups,
    metrics,
    wikipediaLeak,
    leakedUrls: [...leakedUrls],
    retrievalLeak,
    retrievalLeakedUrls: [...retrievalLeakedUrls],
    retrievedUrlCount,
    candidateStyleFeatures: [...candidate.styleFeatures],
    referenceStyleFeatures: [...reference.styleFeatures],
    rendered: rendered !== undefined,
    candidateStyleSignature: [...candidateSignature],
    referenceStyleSignature: [...referenceSignature],
    referenceRevisionId,
    candidate: candCounts,
    reference: refCounts,
    sections: [...sections],
  };
}
