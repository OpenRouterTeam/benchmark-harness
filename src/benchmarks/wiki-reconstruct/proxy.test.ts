import { describe, expect, test } from "bun:test";

import { WIKIPEDIA_EXCLUDED_DOMAINS, retrievedUrls } from "./blocklist";
import {
  fetchRefusal,
  formatSearchResults,
  htmlToReadable,
  rawSearchResults,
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
});
