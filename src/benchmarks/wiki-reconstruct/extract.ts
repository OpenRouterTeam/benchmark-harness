import type { HTMLElement, Node } from "node-html-parser";
import { NodeType, parse } from "node-html-parser";

import { tokenize } from "./text";

export const SECTION_TYPES = [
  "content",
  "see_also",
  "notes",
  "references",
  "bibliography",
  "further_reading",
  "external_links",
] as const;

export type SectionType = (typeof SECTION_TYPES)[number];

export interface PageSection {
  readonly level: number;
  readonly heading: string;
  readonly type: SectionType;
  readonly text: string;
  readonly wordCount: number;
}

export interface PageStructure {
  readonly title: string;
  readonly lead: string;
  readonly sections: readonly PageSection[];
  readonly text: string;
  readonly referenceCount: number;
  readonly referenceUrls: readonly string[];
  readonly inlineCitationCount: number;
  readonly linkedTitles: readonly string[];
  readonly infoboxFields: readonly string[];
  readonly hasInfobox: boolean;
  readonly figureCount: number;
  readonly tableCount: number;
  readonly hrefs: readonly string[];
  readonly styleFeatures: readonly string[];
  readonly blockCounts: Readonly<Record<BlockType, number>>;
}

export const BLOCK_SELECTORS = {
  image: "img",
  colored_cell:
    "td[style*=background], th[style*=background], td[bgcolor], th[bgcolor], td[class*=table-], th[class*=table-]",
  list_item: "ul > li, ol:not(.references) > li",
  navbox: ".navbox",
  paragraph: "p",
} as const;

export type BlockType = keyof typeof BLOCK_SELECTORS;

const NOISE_SELECTORS = [
  "style",
  "script",
  "link",
  "meta",
  "noscript",
  ".mw-editsection",
  ".navbox",
  ".navbox-styles",
  ".vertical-navbox",
  ".hatnote",
  ".ambox",
  ".metadata",
  ".sistersitebox",
  ".side-box",
  ".portalbox",
  ".noprint",
  ".shortdescription",
  ".mw-empty-elt",
  ".authority-control",
  "#toc",
  ".toc",
  ".mw-cite-backlink",
] as const;

const SECTION_TYPE_HEADINGS: Readonly<Record<string, SectionType>> = {
  "see also": "see_also",
  notes: "notes",
  footnotes: "notes",
  "explanatory notes": "notes",
  "notes and references": "references",
  references: "references",
  citations: "references",
  sources: "references",
  "works cited": "references",
  "cited sources": "references",
  bibliography: "bibliography",
  "selected bibliography": "bibliography",
  "further reading": "further_reading",
  "external links": "external_links",
};

const HEADING_LEVELS: Readonly<Record<string, number>> = {
  H2: 2,
  H3: 3,
  H4: 4,
};

const SKIP_TEXT_SELECTOR_TAGS = new Set(["SUP"]);

const SECTION_TYPE_KEYWORDS: readonly (readonly [RegExp, SectionType])[] = [
  [/\b(?:references|citations|sources|works cited)\b/u, "references"],
  [/\b(?:notes|footnotes)\b/u, "notes"],
  [/\bbibliography\b/u, "bibliography"],
  [/\bfurther reading\b/u, "further_reading"],
  [/\bexternal links\b/u, "external_links"],
  [/\bsee also\b/u, "see_also"],
];

export function sectionTypeOf(heading: string): SectionType {
  const normalized = tokenize(heading).join(" ");
  return (
    SECTION_TYPE_HEADINGS[normalized] ??
    SECTION_TYPE_KEYWORDS.find(([pattern]) => pattern.test(normalized))?.[1] ??
    "content"
  );
}

export function normalizeUrl(raw: string): string | undefined {
  let url: URL;
  try {
    url = new URL(raw.startsWith("//") ? `https:${raw}` : raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return undefined;
  }
  const archived = /^\/web\/\d+[a-z_]*\/(https?:\/\/.+)$/u.exec(url.pathname);
  if (url.hostname === "web.archive.org" && archived?.[1] !== undefined) {
    return normalizeUrl(archived[1] + url.search);
  }
  const host = url.hostname.toLowerCase().replace(/^(?:www|m|amp)\./u, "");
  const path = decodeURIComponent(url.pathname)
    .toLowerCase()
    .replace(/\/(?:index\.html?|amp)?$/u, "")
    .replace(/\/+$/u, "");
  return `${host}${path}`;
}

export function domainOf(normalizedUrl: string): string {
  return normalizedUrl.split("/")[0] ?? normalizedUrl;
}

function isElement(node: Node): node is HTMLElement {
  return node.nodeType === NodeType.ELEMENT_NODE;
}

function hasClass(element: HTMLElement, name: string): boolean {
  return element.classList.contains(name);
}

function isSkippedContainer(element: HTMLElement): boolean {
  return (
    (element.tagName === "TABLE" && hasClass(element, "infobox")) ||
    (element.tagName === "OL" && hasClass(element, "references")) ||
    element.tagName === "H1" ||
    (SKIP_TEXT_SELECTOR_TAGS.has(element.tagName) &&
      hasClass(element, "reference"))
  );
}

function collapse(text: string): string {
  return text.replaceAll(/\s+/gu, " ").trim();
}

interface Accumulator {
  lead: string[];
  sections: { level: number; heading: string; parts: string[] }[];
}

function walk(node: Node, acc: Accumulator): void {
  if (!isElement(node)) {
    if (node.nodeType === NodeType.TEXT_NODE) {
      const current = acc.sections.at(-1);
      (current === undefined ? acc.lead : current.parts).push(node.text);
    }
    return;
  }
  const level = HEADING_LEVELS[node.tagName];
  if (level !== undefined) {
    acc.sections.push({ level, heading: collapse(node.text), parts: [] });
    return;
  }
  if (isSkippedContainer(node)) {
    return;
  }
  const block =
    /^(P|DIV|LI|TR|TD|TH|H5|H6|FIGCAPTION|BLOCKQUOTE|DD|DT|BR)$/u.test(
      node.tagName
    );
  for (const child of node.childNodes) {
    walk(child, acc);
  }
  if (block) {
    const current = acc.sections.at(-1);
    (current === undefined ? acc.lead : current.parts).push(" ");
  }
}

function linkedTitleOf(
  href: string,
  title: string | undefined
): string | undefined {
  const match =
    /^(?:\.\/|\/wiki\/|https?:\/\/[a-z]+\.wikipedia\.org\/wiki\/)([^#?]+)/u.exec(
      href
    );
  if (match?.[1] === undefined) {
    return undefined;
  }
  const raw = title ?? decodeURIComponent(match[1]).replaceAll("_", " ");
  if (raw.includes(":")) {
    return undefined;
  }
  return collapse(raw.replace(/\s*\([^)]*\)\s*$/u, ""));
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)].sort();
}

export function extractPage(html: string, fallbackTitle = ""): PageStructure {
  const root = parse(html, { comment: false });
  const blockCounts = Object.fromEntries(
    Object.entries(BLOCK_SELECTORS).map(([type, selector]) => [
      type,
      root.querySelectorAll(selector).length,
    ])
  ) as Record<BlockType, number>;
  for (const selector of NOISE_SELECTORS) {
    for (const element of root.querySelectorAll(selector)) {
      element.remove();
    }
  }
  const h1 = root.querySelector("h1");
  const title = collapse(h1?.text ?? "") || fallbackTitle;
  const referenceItems = root.querySelectorAll("ol.references > li");
  const referenceUrls = unique(
    referenceItems.flatMap((item) =>
      item
        .querySelectorAll("a[href]")
        .map((anchor) => anchor.getAttribute("href") ?? "")
        .filter((href) => /^(?:https?:)?\/\//u.test(href))
        .flatMap((href) => normalizeUrl(href) ?? [])
        .filter(
          (url) =>
            !/\.wikipedia\.org|wikidata\.org|wikimedia\.org/u.test(
              domainOf(url)
            )
        )
    )
  );
  const inlineCitationCount = root.querySelectorAll("sup.reference").length;
  const anchors = root.querySelectorAll("a[href]");
  const hrefs = anchors.map((anchor) => anchor.getAttribute("href") ?? "");
  const linkedTitles = unique(
    anchors.flatMap(
      (anchor) =>
        linkedTitleOf(
          anchor.getAttribute("href") ?? "",
          anchor.getAttribute("title")
        ) ?? []
    )
  ).filter((value) => value !== "" && value !== title);
  const infoboxes = root.querySelectorAll("table.infobox");
  const infoboxFields = unique(
    infoboxes.flatMap((table) =>
      table
        .querySelectorAll("tr")
        .flatMap((row) => {
          const th = row.querySelector("th");
          return th !== null && row.querySelector("td") !== null
            ? [tokenize(th.text).join(" ")]
            : [];
        })
        .filter((label) => label !== "")
    )
  );
  const figureCount = root
    .querySelectorAll("figure")
    .filter((figure) => figure.querySelector("img") !== null).length;
  const tableCount = root.querySelectorAll("table.wikitable").length;
  const acc: Accumulator = { lead: [], sections: [] };
  walk(root.querySelector("body") ?? root, acc);
  const lead = collapse(acc.lead.join(""));
  const sections = acc.sections.map((section) => {
    const text = collapse(section.parts.join(""));
    return {
      level: section.level,
      heading: section.heading,
      type: sectionTypeOf(section.heading),
      text,
      wordCount: tokenize(text).length,
    };
  });
  const text = collapse([lead, ...sections.map((s) => s.text)].join(" "));
  const firstParagraph = root
    .querySelectorAll("p")
    .find((paragraph) => collapse(paragraph.text) !== "");
  const styleFeatures = unique(
    [
      infoboxes.length > 0 ? "infobox" : "",
      lead !== "" ? "lead" : "",
      firstParagraph?.querySelector("b") ? "bold_title_in_lead" : "",
      ...sections.map((section) => `h${section.level}`),
      figureCount > 0 ? "figure" : "",
      root.querySelector("figcaption") ? "figcaption" : "",
      tableCount > 0 ? "wikitable" : "",
      inlineCitationCount > 0 ? "inline_citation" : "",
      referenceItems.length > 0 ? "reference_list" : "",
      ...sections
        .filter((section) => section.type !== "content")
        .map((section) => `section_${section.type}`),
    ].filter((feature) => feature !== "")
  );
  return {
    title,
    lead,
    sections,
    text,
    referenceCount: referenceItems.length,
    referenceUrls,
    inlineCitationCount,
    linkedTitles,
    infoboxFields,
    hasInfobox: infoboxes.length > 0,
    figureCount,
    tableCount,
    hrefs,
    styleFeatures,
    blockCounts,
  };
}

export function extractHtmlDocument(completion: string): string {
  const fenced = /```(?:html)?\s*\n([\s\S]*?)```/iu.exec(completion);
  if (fenced?.[1] !== undefined && /<[a-z]/iu.test(fenced[1])) {
    return fenced[1];
  }
  const start = completion.search(/<!doctype html|<html[\s>]/iu);
  if (start >= 0) {
    const end = completion.toLowerCase().lastIndexOf("</html>");
    return end > start
      ? completion.slice(start, end + "</html>".length)
      : completion.slice(start);
  }
  return completion;
}
