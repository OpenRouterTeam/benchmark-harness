import { describe, expect, test } from "bun:test";

import * as Result from "effect/Result";

import { KeplerBenchmarkRunConfigSchema } from "../benchmark-config";
import { getBenchmarkMeta, WIKI_RECONSTRUCT_META } from "../benchmark-meta";
import { getBenchmark } from "../registry";
import {
  gradeCompletion,
  WIKI_RECONSTRUCT_BENCHMARK,
  withWikipediaExcluded,
} from "./benchmark";
import {
  isExcludedHost,
  leakedUrls,
  retrievedUrls,
  WIKIPEDIA_EXCLUDED_DOMAINS,
} from "./blocklist";
import {
  parseReferencePage,
  parseSubjects,
  referencePageUrl,
  subjectToSample,
} from "./dataset";
import {
  extractHtmlDocument,
  extractPage,
  normalizeUrl,
  sectionTypeOf,
} from "./extract";
import { CANDIDATE_HTML, REFERENCE_HTML } from "./fixtures";
import {
  GRID_ROWS,
  gradePage,
  headingSimilarity,
  layoutTokens,
  ratio,
  setF1,
  styleTokens,
} from "./score";
import { repeatedPhrases, tokenize, topTerms } from "./text";

const target = JSON.stringify({
  title: "Example Person",
  revisionId: 42,
  html: REFERENCE_HTML,
});

describe("extractPage", () => {
  const page = extractPage(REFERENCE_HTML, "Example Person");

  test("splits lead and typed sections", () => {
    expect(page.title).toBe("Example Person");
    expect(page.lead).toStartWith(
      "Example Person (1900 – 1980) was an engineer"
    );
    expect(page.sections.map((s) => [s.heading, s.type])).toEqual([
      ["Early life", "content"],
      ["Career", "content"],
      ["References", "references"],
      ["External links", "external_links"],
    ]);
  });

  test("counts references, citations, links, infobox and figures", () => {
    expect(page.referenceCount).toBe(2);
    expect(page.referenceUrls).toEqual([
      "example.org/bio",
      "news.example.com/bridge",
    ]);
    expect(page.inlineCitationCount).toBe(2);
    expect(page.linkedTitles).toEqual(["Engineer", "Springfield"]);
    expect(page.infoboxFields).toEqual(["born", "known for"]);
    expect(page.figureCount).toBe(1);
    expect(page.text).not.toContain("[1]");
    expect(page.text).not.toContain("1 January 1900");
  });
});

describe("helpers", () => {
  test("normalizeUrl strips www, utm params, trailing slash and archives", () => {
    expect(normalizeUrl("https://www.a.com/x/?utm_medium=1&b=2")).toBe(
      "a.com/x?b=2"
    );
    expect(
      normalizeUrl("https://web.archive.org/web/1999id_/http://b.com/y")
    ).toBe("b.com/y");
    expect(normalizeUrl("mailto:a@b.c")).toBeUndefined();
  });

  test("sectionTypeOf maps end-matter headings", () => {
    expect(sectionTypeOf("General and cited sources")).toBe("references");
    expect(sectionTypeOf("Explanatory notes")).toBe("notes");
    expect(sectionTypeOf("See also")).toBe("see_also");
    expect(sectionTypeOf("Early life")).toBe("content");
  });

  test("ratio, setF1 and headingSimilarity", () => {
    expect(ratio(0, 0)).toBe(1);
    expect(ratio(5, 10)).toBe(0.5);
    expect(setF1(["a", "b"], ["b", "c"])).toBe(0.5);
    expect(headingSimilarity("Early life", "Early life and education")).toBe(1);
    expect(headingSimilarity("Career", "Legacy")).toBe(0);
  });

  test("text features are deterministic", () => {
    const tokens = tokenize("The bridge, the bridge! Example bridge opened.");
    expect(topTerms(tokens, 2)).toEqual(["bridge", "example"]);
    expect(repeatedPhrases(tokenize("big bridge and big bridge"), 5)).toEqual([
      "big bridge",
    ]);
  });

  test("extractHtmlDocument unwraps fences and surrounding prose", () => {
    expect(extractHtmlDocument("Here:\n```html\n<p>x</p>\n```")).toBe(
      "<p>x</p>\n"
    );
    expect(extractHtmlDocument("ok <html><p>y</p></html> done")).toBe(
      "<html><p>y</p></html>"
    );
  });
});

describe("blocklist", () => {
  test("matches Wikipedia subdomains and mirrors", () => {
    expect(
      isExcludedHost("en.m.wikipedia.org", WIKIPEDIA_EXCLUDED_DOMAINS)
    ).toBe(true);
    expect(isExcludedHost("www.wikiwand.com", WIKIPEDIA_EXCLUDED_DOMAINS)).toBe(
      true
    );
    expect(isExcludedHost("notwikipedia.org", WIKIPEDIA_EXCLUDED_DOMAINS)).toBe(
      false
    );
  });

  test("leakedUrls finds cited Wikipedia URLs", () => {
    expect(
      leakedUrls(
        '<a href="https://en.wikipedia.org/wiki/X">x</a> https://ok.com'
      )
    ).toEqual(["https://en.wikipedia.org/wiki/X"]);
    expect(
      leakedUrls('<img src="https://upload.wikimedia.org/a.png">')
    ).toEqual([]);
  });

  test("solver options always exclude Wikipedia", () => {
    const options = withWikipediaExcluded({
      model: "m",
      instructions: "",
      lane: {
        webSearch: "server-tool",
        engine: "auto",
        excludedDomains: ["x.com"],
      },
      reasoningEffort: "high",
    });
    expect(options.lane.excludedDomains).toContain("wikipedia.org");
    expect(options.lane.excludedDomains).toContain("x.com");
  });
});

describe("gradePage", () => {
  test("identical pages score 1 on every metric", () => {
    const page = extractPage(REFERENCE_HTML, "Example Person");
    const grade = gradePage({
      candidate: page,
      reference: page,
      leakedUrls: [],
      referenceRevisionId: 1,
    });
    expect(grade.overall).toBe(1);
    expect(grade.rendered).toBe(false);
    for (const row of GRID_ROWS) {
      expect(grade.metrics[row.metric]).toBe(row.rendered ? null : 1);
    }
    expect(grade.channels.style).toBeNull();
    expect(grade.channels.layout).toBeNull();
  });

  test("partial reconstruction scores between 0 and 1 with per-section rows", () => {
    const graded = gradeCompletion(`Sure!\n${CANDIDATE_HTML}`, target);
    if (Result.isFailure(graded)) {
      throw new Error(graded.failure);
    }
    const grade = graded.success;
    expect(grade.overall).toBeGreaterThan(0);
    expect(grade.overall).toBeLessThan(1);
    expect(grade.referenceRevisionId).toBe(42);
    expect(grade.metrics.reference_url_f1).toBeCloseTo(2 / 3);
    expect(grade.metrics.section_heading_f1).toBeCloseTo(1 / 2);
    expect(
      grade.sections.map((s) => [s.referenceHeading, s.candidateHeading])
    ).toEqual([
      ["Early life", "Early life"],
      ["Career", null],
    ]);
    expect(grade.candidate.references).toBe(1);
    expect(grade.reference.references).toBe(2);
  });

  test("Wikipedia URLs in search or fetch results zero the overall score", () => {
    const items = [
      {
        type: "message",
        role: "user",
        content: "https://en.wikipedia.org/wiki/Ignored",
      },
      {
        type: "web_search_call",
        action: { sources: [{ type: "url", url: "https://ok.example/a" }] },
      },
      {
        type: "web_fetch_call",
        url: "https://en.m.wikipedia.org/wiki/Example",
      },
    ];
    expect(retrievedUrls(items)).toEqual([
      "https://en.m.wikipedia.org/wiki/Example",
      "https://ok.example/a",
    ]);
    const graded = gradeCompletion(CANDIDATE_HTML, target, items);
    if (Result.isFailure(graded)) {
      throw new Error(graded.failure);
    }
    expect(graded.success.retrievalLeak).toBe(true);
    expect(graded.success.retrievedUrlCount).toBe(2);
    expect(graded.success.retrievalLeakedUrls).toEqual([
      "https://en.m.wikipedia.org/wiki/Example",
    ]);
    expect(graded.success.overall).toBe(0);
    expect(
      Result.isSuccess(
        gradeCompletion(CANDIDATE_HTML, target, items.slice(0, 2))
      )
    ).toBe(true);
  });

  test("style features diff the page layout elements", () => {
    const reference = extractPage(REFERENCE_HTML, "Example Person");
    const candidate = extractPage(CANDIDATE_HTML);
    expect(reference.styleFeatures).toEqual([
      "bold_title_in_lead",
      "figcaption",
      "figure",
      "h2",
      "infobox",
      "inline_citation",
      "lead",
      "reference_list",
      "section_external_links",
      "section_references",
    ]);
    expect(candidate.styleFeatures).toEqual([
      "h2",
      "infobox",
      "inline_citation",
      "lead",
      "reference_list",
      "section_references",
    ]);
  });

  test("Wikipedia leak zeroes the overall score", () => {
    const graded = gradeCompletion(
      CANDIDATE_HTML.replace(
        "https://example.org/bio",
        "https://en.wikipedia.org/wiki/Example"
      ),
      target
    );
    expect(Result.isSuccess(graded) && graded.success.wikipediaLeak).toBe(true);
    expect(Result.isSuccess(graded) && graded.success.overall).toBe(0);
  });

  test("invalid target fails", () => {
    expect(Result.isFailure(gradeCompletion("", "{}"))).toBe(true);
  });
});

describe("dataset", () => {
  test("parseSubjects validates and rejects duplicates", () => {
    expect(
      Result.isSuccess(parseSubjects('[{"title":"A","category":"person"}]'))
    ).toBe(true);
    expect(
      Result.isFailure(parseSubjects('[{"title":"A","category":"nope"}]'))
    ).toBe(true);
    expect(
      Result.isFailure(
        parseSubjects(
          '[{"title":"A","category":"event"},{"title":"A","category":"event"}]'
        )
      )
    ).toBe(true);
    expect(Result.isFailure(parseSubjects("[]"))).toBe(true);
  });

  test("parseReferencePage reads the parse API shape", () => {
    const parsed = parseReferencePage({
      parse: { title: "T", revid: 7, text: "<p>x</p>" },
    });
    expect(Result.isSuccess(parsed) && parsed.success).toEqual({
      title: "T",
      revisionId: 7,
      html: "<p>x</p>",
    });
    expect(Result.isFailure(parseReferencePage({ error: {} }))).toBe(true);
  });

  test("subjectToSample is stable and does not leak the reference into the prompt", () => {
    const sample = subjectToSample(
      { title: "Example Person", category: "person" },
      { title: "Example Person", revisionId: 42, html: REFERENCE_HTML }
    );
    expect(sample.id).toBe("Example_Person");
    expect(sample.input).toContain("Subject: Example Person");
    expect(sample.input).not.toContain("bridge");
    expect(sample.metadata?.["reference_revision_id"]).toBe(42);
    expect(referencePageUrl("A B")).toContain("page=A+B");
  });
});

describe("registration", () => {
  test("registry, meta and config agree", () => {
    expect(getBenchmark(WIKI_RECONSTRUCT_META.id)).toBe(
      WIKI_RECONSTRUCT_BENCHMARK
    );
    expect(getBenchmarkMeta(WIKI_RECONSTRUCT_META.id)).toBe(
      WIKI_RECONSTRUCT_META
    );
    const parsed = KeplerBenchmarkRunConfigSchema.safeParse({
      benchmarkId: "search_wiki_reconstruct",
      model: "openai/gpt-4.1-mini",
      reasoningEffort: "high",
    });
    expect(parsed.success).toBe(true);
  });
});

describe("rendered rows", () => {
  const element = (style: Record<string, string>, x: number) => ({
    kind: "infobox" as const,
    tag: "table",
    section: 0,
    hasImage: false,
    x,
    width: 0.25,
    height: 300,
    style,
  });
  const styled = {
    rootWidth: 1000,
    elements: [
      element(
        {
          "font-family": '"Linux Libertine", Georgia, serif',
          float: "right",
          "background-color": "rgb(248, 249, 250)",
        },
        0.75
      ),
    ],
  };
  const plain = {
    rootWidth: 1000,
    elements: [
      element(
        {
          "font-family": '"Times New Roman"',
          float: "none",
          "background-color": "rgba(0, 0, 0, 0)",
        },
        0
      ),
    ],
  };

  test("style and layout tokens are typed per element kind", () => {
    expect(styleTokens(styled)).toEqual([
      "infobox:background-color=333",
      "infobox:float=right",
      "infobox:font-family=serif",
    ]);
    expect(layoutTokens(plain)).toEqual(["infobox:width=0.3", "infobox:x=0.0"]);
  });

  test("rendering adds style and layout channels to overall", () => {
    const page = extractPage(REFERENCE_HTML, "Example Person");
    const same = gradePage({
      candidate: page,
      reference: page,
      leakedUrls: [],
      referenceRevisionId: 1,
      rendered: { candidate: styled, reference: styled },
    });
    expect(same.rendered).toBe(true);
    expect(same.channels.style).toBe(1);
    const unstyled = gradePage({
      candidate: page,
      reference: page,
      leakedUrls: [],
      referenceRevisionId: 1,
      rendered: { candidate: plain, reference: styled },
    });
    expect(unstyled.metrics.style_token_f1).toBe(0);
    expect(unstyled.metrics.layout_token_f1).toBeCloseTo(0.5);
    expect(unstyled.overall).toBeLessThan(same.overall);
  });
});
