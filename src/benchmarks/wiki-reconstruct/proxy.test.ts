import { describe, expect, test } from "bun:test";

import { provide, runPromise, succeed } from "effect/Effect";
import { mergeAll } from "effect/Layer";

import {
  noopCheckpointLayer,
  noopProgressLayer,
} from "../../../test/helpers/noop-progress-layer";
import { initialTaskState } from "../../harness/core";
import type {
  ResponsesResult,
  ResponsesService,
} from "../../providers/responses-client";
import { SEARCH_SOLVER_METADATA_KEY } from "../search/core/solver";
import { WIKIPEDIA_EXCLUDED_DOMAINS, retrievedUrls } from "./blocklist";
import {
  PROXY_FINAL_ANSWER_NUDGE,
  PROXY_MAX_TURNS,
  PROXY_SEARCH_MAX_OUTPUT_TOKENS,
  SEARCH_PAGE_REFUSAL,
  fetchRefusal,
  formatSearchResults,
  htmlToReadable,
  rawSearchResults,
  makeProxiedSearchSolver,
  stripBlockedUrls,
} from "./proxy";

const EXCLUDED = WIKIPEDIA_EXCLUDED_DOMAINS;

describe("harness retrieval proxy", () => {
  test("strips blocked URLs and bare hosts from text", () => {
    const stripped = stripBlockedUrls(
      "See https://en.wikipedia.org/wiki/Paris and en.m.wikipedia.org/wiki/X or https://www.wikiwand.com/en/Y keep https://olympics.com/a",
      EXCLUDED
    );
    expect(stripped.text).toBe(
      "See [removed] and [removed] or [removed] keep https://olympics.com/a"
    );
    expect(stripped.removed).toBe(3);
  });

  test("refuses blocked, private and non-http URLs", () => {
    expect(fetchRefusal("https://fr.wikipedia.org/wiki/X", EXCLUDED)).toBe(
      "this domain is blocked for this task"
    );
    expect(fetchRefusal("https://upload.wikimedia.org/a.png", EXCLUDED)).toBe(
      "this domain is blocked for this task"
    );
    expect(fetchRefusal("http://127.0.0.1:8080/", EXCLUDED)).toBe(
      "private or local hosts cannot be fetched"
    );
    expect(fetchRefusal("file:///etc/passwd", EXCLUDED)).toBe(
      "only http(s) URLs can be fetched"
    );
    expect(fetchRefusal("not a url", EXCLUDED)).toBe("invalid URL");
    expect(
      fetchRefusal("https://www.olympics.com/en/", EXCLUDED)
    ).toBeUndefined();
  });

  test("readable page text drops scripts and blocked links", () => {
    const html = `<html><head><title>Paris 2024</title><script>var x=1</script></head><body>
      <nav>menu</nav><h1>Games</h1><p>Opened on 26 July 2024.</p>
      <a href="/results">Results</a><a href="https://en.wikipedia.org/wiki/Paris">wiki</a>
      <a href="https://apnews.com/x">AP</a></body></html>`;
    const text = htmlToReadable(html, "https://example.org/page", EXCLUDED);
    expect(text).toContain("Title: Paris 2024");
    expect(text).toContain("Opened on 26 July 2024.");
    expect(text).not.toContain("var x=1");
    expect(text).not.toContain("menu");
    expect(text).toContain("https://example.org/results");
    expect(text).toContain("https://apnews.com/x");
    expect(text).not.toContain("wikipedia.org");
  });

  test("raw results come from the server-tool payload, stripped", () => {
    const result = JSON.stringify({
      status: "ok",
      results: [
        {
          url: "https://www.olympics.com/a",
          title: "Olympics",
          text: "Opened 26 July; see https://en.wikipedia.org/wiki/B",
        },
        {
          url: "https://en.wikipedia.org/wiki/B",
          title: "Wiki",
          text: "blocked",
        },
      ],
    });
    const payload = Buffer.from(
      JSON.stringify({ server_tool_call: { v: 1, result } })
    ).toString("base64url");
    const output = [
      { type: "openrouter:web_search", action: { sources: [] } },
      {
        type: "reasoning",
        encrypted_content: `openrouter-server-tool.${payload}`,
      },
      {
        type: "message",
        content: [{ type: "output_text", text: "model prose" }],
      },
    ];
    const raw = rawSearchResults(output);
    expect(raw?.length).toBe(2);
    const text = formatSearchResults(raw ?? [], EXCLUDED);
    expect(text).toBe(
      "[1] Olympics\nhttps://www.olympics.com/a\nOpened 26 July; see [removed]"
    );
    expect(text).not.toContain("model prose");
    expect(rawSearchResults([{ type: "message" }])).toBeUndefined();
    const camel = rawSearchResults([
      {
        type: "reasoning",
        encryptedContent: `openrouter-server-tool.${payload}`,
      },
    ]);
    expect(camel?.length).toBe(2);
  });

  test("model-authored fetch requests are not counted as retrieved", () => {
    const items = [
      {
        type: "function_call",
        name: "web_fetch",
        arguments: '{"url":"https://en.wikipedia.org/wiki/X"}',
      },
      {
        type: "function_call_output",
        output: "Error: this domain is blocked for this task",
      },
      { type: "function_call_output", output: "see https://apnews.com/a" },
    ];
    expect(retrievedUrls(items)).toEqual(["https://apnews.com/a"]);
  });

  test("search model has room to write long queries", () => {
    expect(PROXY_SEARCH_MAX_OUTPUT_TOKENS).toBeGreaterThanOrEqual(512);
  });

  test("model reasoning is not counted as retrieved", () => {
    const items = [
      {
        type: "reasoning",
        summary: [
          {
            type: "summary_text",
            text: "maybe https://upload.wikimedia.org/wikipedia/commons/x.jpg",
          },
        ],
      },
      { type: "function_call_output", output: "see https://apnews.com/a" },
    ];
    expect(retrievedUrls(items)).toEqual(["https://apnews.com/a"]);
  });

  test("refuses Wikimedia sister projects", () => {
    for (const url of [
      "https://en.wikinews.org/wiki/Paris_2024",
      "https://en.wikiquote.org/wiki/X",
      "https://en.wikisource.org/wiki/X",
      "https://en.wiktionary.org/wiki/x",
      "https://www.mediawiki.org/wiki/API",
    ]) {
      expect(fetchRefusal(url, EXCLUDED)).toBe(
        "this domain is blocked for this task"
      );
    }
  });

  test("refuses search engine result pages", () => {
    for (const url of [
      "https://www.bing.com/search?q=Paris+2024",
      "https://www.bing.com/search?q=x&format=rss",
      "https://html.duckduckgo.com/html/?q=Paris+2024",
      "https://lite.duckduckgo.com/lite/?q=x",
      "https://www.google.com/search?q=x",
      "https://www.google.co.uk/search?q=x",
      "https://search.yahoo.com/search?p=x",
      "https://search.brave.com/search?q=x",
      "https://yandex.ru/search/?text=x",
      "https://www.baidu.com/s?wd=x",
      "https://www.startpage.com/do/search?q=x",
    ]) {
      expect(fetchRefusal(url, EXCLUDED)).toBe(SEARCH_PAGE_REFUSAL);
    }
    expect(
      fetchRefusal("https://www.bbc.com/sport/search-results", EXCLUDED)
    ).toBeUndefined();
    expect(
      fetchRefusal("https://www.baidu.com/sports", EXCLUDED)
    ).toBeUndefined();
  });

  test("trace records tool outputs, turns and the nudge", async () => {
    const replies: Partial<ResponsesResult>[] = [
      {
        output: [
          {
            type: "function_call",
            id: "fc-1",
            call_id: "call-1",
            name: "web_fetch",
            arguments: JSON.stringify({
              url: "https://www.bing.com/search?q=Paris",
            }),
            status: "completed",
          },
        ],
      },
      { text: "" },
      {
        output: [
          {
            type: "message",
            id: "m-1",
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: "<html></html>", annotations: [] },
            ],
          },
        ],
      },
    ];
    const sent: unknown[] = [];
    const service: ResponsesService = {
      send: (body) => {
        sent.push(body);
        return succeed({
          id: "r",
          model: "m",
          status: "completed",
          output: [],
          usage: null,
          text: "",
          generationId: "g",
          provider: "p",
          generationTimeMs: 0,
          ...replies[sent.length - 1],
        } as ResponsesResult);
      },
    };
    const solver = makeProxiedSearchSolver(
      service,
      { model: "m", lane: { engine: "exa" } } as never,
      EXCLUDED
    );
    const state = await runPromise(
      solver(
        initialTaskState({ id: "s", input: "Write it.", target: { text: "" } })
      ).pipe(provide(mergeAll(noopProgressLayer, noopCheckpointLayer)))
    );
    expect(state.output?.completion).toBe("<html></html>");
    expect(JSON.stringify(sent[2])).toContain(PROXY_FINAL_ANSWER_NUDGE);
    expect(state.sample.metadata?.[SEARCH_SOLVER_METADATA_KEY]).toMatchObject({
      turns: 3,
      maxTurns: PROXY_MAX_TURNS,
      nudgeFired: true,
      nudgeTurn: 3,
      nudgeReason: "empty_answer",
      toolCalls: [
        {
          turn: 1,
          name: "web_fetch",
          argument: "https://www.bing.com/search?q=Paris",
          refused: true,
          output: `Error: ${SEARCH_PAGE_REFUSAL}`,
        },
      ],
    });
  });
});
