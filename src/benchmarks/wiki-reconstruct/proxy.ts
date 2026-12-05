import type { ResponsesRequest } from "@openrouter/sdk/models";
import type { Effect } from "effect/Effect";
import { catch as catch_, gen, map, promise, succeed } from "effect/Effect";
import { parse } from "node-html-parser";

import type { ModelUsage, ResponseItem, TaskState } from "../../harness/core";
import { MessageRole } from "../../harness/core";
import type { SolverService } from "../../harness/solver";
import { definedValues } from "../../internal/guards";
import type { ResponsesService } from "../../providers/responses-client";
import { usageFromResponses } from "../../providers/responses-client";
import type {
  ResponsesFunctionTool,
  ResponsesInputItem,
} from "../../providers/responses-model";
import { generate, responsesMessage } from "../../providers/responses-model";
import type { SearchSolverOptions } from "../search/core/solver";
import { SEARCH_SOLVER_METADATA_KEY } from "../search/core/solver";
import { mergeModelUsages } from "../search/core/usage";
import { hostOf, isExcludedHost } from "./blocklist";

export const PROXY_SEARCH_ENGINE = "exa";
export const PROXY_SEARCH_MODEL = "openai/gpt-4.1-mini";
export const PROXY_SEARCH_MAX_OUTPUT_TOKENS = 1024;
export const PROXY_MAX_TURNS = 40;
export const PROXY_MAX_FETCH_CHARS = 20_000;
export const PROXY_FINAL_ANSWER_NUDGE =
  "Stop researching. Write the complete HTML article now as your final answer, without calling any tools.";
const PROXY_FETCH_TIMEOUT_MS = 20_000;
const PROXY_MAX_REDIRECTS = 5;
const PROXY_MAX_LINKS = 60;
const PROXY_MAX_IMAGES = 30;
const REMOVED = "[removed]";
const URL_IN_TEXT = /https?:\/\/[^\s"'<>\\)\]]+/giu;
const BARE_BLOCKED_HOST =
  /\b(?:[a-z0-9-]+\.)*(?:wikipedia|wikimedia|wikidata|wikiwand|wikizero|wiki2|wikimili|wikiless|dbpedia|everybodywiki|infogalactic|justapedia|kiddle|alchetron|theinfolist|en-academic|wikiversus)\.[a-z]{2,}(?:\/[^\s"'<>)\]]*)?/giu;

export const PROXY_TOOLS: readonly ResponsesFunctionTool[] = [
  {
    type: "function",
    name: "web_search",
    description:
      "Search the web. Returns result URLs with titles and a short summary of what the results say.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "Search query" } },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    type: "function",
    name: "web_fetch",
    description:
      "Fetch a web page and return its readable text, outgoing links, and image URLs with their alt text.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute http(s) URL" },
      },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

export interface StripResult {
  readonly text: string;
  readonly removed: number;
}

export function stripBlockedUrls(
  text: string,
  excluded: readonly string[]
): StripResult {
  let removed = 0;
  const withoutUrls = text.replaceAll(URL_IN_TEXT, (url) => {
    const host = hostOf(url);
    if (host !== undefined && isExcludedHost(host, excluded)) {
      removed += 1;
      return REMOVED;
    }
    return url;
  });
  const withoutHosts = withoutUrls.replaceAll(BARE_BLOCKED_HOST, () => {
    removed += 1;
    return REMOVED;
  });
  return { text: withoutHosts, removed };
}

const PRIVATE_HOST =
  /^(?:localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|\[?::1\]?|\[?f[cd][0-9a-f]*:.*)$/iu;

export const BLOCKED_DOMAIN_REFUSAL = "this domain is blocked for this task";
export const SEARCH_PAGE_REFUSAL =
  "search engine result pages cannot be fetched; use web_search";

const SEARCH_RESULT_PAGES: readonly (readonly [RegExp, RegExp])[] = [
  [
    /(?:^|\.)bing\.com$/u,
    /^\/(?:search|news\/search|images\/search|videos\/search)/u,
  ],
  [/(?:^|\.)google\.[a-z]{2,3}(?:\.[a-z]{2})?$/u, /^\/(?:search|url)\b/u],
  [/(?:^|\.)duckduckgo\.com$/u, /^\//u],
  [/(?:^|\.)search\.yahoo\.com$/u, /^\//u],
  [/(?:^|\.)search\.brave\.com$/u, /^\//u],
  [/(?:^|\.)search\.aol\.com$/u, /^\//u],
  [/(?:^|\.)startpage\.com$/u, /^\//u],
  [/(?:^|\.)qwant\.com$/u, /^\//u],
  [/(?:^|\.)yandex\.[a-z]{2,3}$/u, /^\/search/u],
  [/(?:^|\.)baidu\.com$/u, /^\/s$/u],
  [/(?:^|\.)ecosia\.org$/u, /^\/search/u],
  [/(?:^|\.)kagi\.com$/u, /^\/search/u],
  [/(?:^|\.)mojeek\.com$/u, /^\/search/u],
  [/(?:^|\.)ask\.com$/u, /^\/web/u],
];

export function isSearchResultPage(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return SEARCH_RESULT_PAGES.some(
    ([hostPattern, pathPattern]) =>
      hostPattern.test(host) && pathPattern.test(url.pathname)
  );
}

export function fetchRefusal(
  url: string,
  excluded: readonly string[]
): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "invalid URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "only http(s) URLs can be fetched";
  }
  const host = parsed.hostname.toLowerCase();
  if (PRIVATE_HOST.test(host)) {
    return "private or local hosts cannot be fetched";
  }
  if (isExcludedHost(host, excluded)) {
    return BLOCKED_DOMAIN_REFUSAL;
  }
  if (isSearchResultPage(parsed)) {
    return SEARCH_PAGE_REFUSAL;
  }
  return undefined;
}

export function htmlToReadable(
  html: string,
  baseUrl: string,
  excluded: readonly string[]
): string {
  const root = parse(html);
  for (const node of root.querySelectorAll(
    "script, style, noscript, svg, nav, footer, header, form, iframe"
  )) {
    node.remove();
  }
  const title = root.querySelector("title")?.text.trim() ?? "";
  const body = root.querySelector("body") ?? root;
  const text = body.structuredText.replaceAll(/\n{3,}/gu, "\n\n").trim();
  const links: string[] = [];
  for (const anchor of body.querySelectorAll("a[href]")) {
    const href = anchor.getAttribute("href") ?? "";
    let absolute: string;
    try {
      absolute = new URL(href, baseUrl).toString();
    } catch {
      continue;
    }
    const host = hostOf(absolute);
    if (
      !absolute.startsWith("http") ||
      host === undefined ||
      isExcludedHost(host, excluded) ||
      links.includes(absolute)
    ) {
      continue;
    }
    links.push(absolute);
    if (links.length >= PROXY_MAX_LINKS) {
      break;
    }
  }
  const images: string[] = [];
  for (const image of body.querySelectorAll("img[src]")) {
    let absolute: string;
    try {
      absolute = new URL(image.getAttribute("src") ?? "", baseUrl).toString();
    } catch {
      continue;
    }
    const host = hostOf(absolute);
    if (
      !absolute.startsWith("http") ||
      host === undefined ||
      isExcludedHost(host, excluded) ||
      images.some((entry) => entry.startsWith(absolute))
    ) {
      continue;
    }
    const alt = (image.getAttribute("alt") ?? "").trim();
    images.push(alt === "" ? absolute : `${absolute} | ${alt}`);
    if (images.length >= PROXY_MAX_IMAGES) {
      break;
    }
  }
  return [
    title === "" ? "" : `Title: ${title}`,
    text,
    links.length > 0 ? `Links:\n${links.join("\n")}` : "",
    images.length > 0 ? `Images:\n${images.join("\n")}` : "",
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

export async function proxyFetch(
  url: string,
  excluded: readonly string[]
): Promise<string> {
  let current = url;
  for (let hop = 0; hop <= PROXY_MAX_REDIRECTS; hop += 1) {
    const refusal = fetchRefusal(current, excluded);
    if (refusal !== undefined) {
      return `Error: ${refusal}`;
    }
    let response: Response;
    try {
      response = await fetch(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; benchmark-harness research fetcher)",
          Accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
        },
      });
    } catch (error) {
      return `Error: fetch failed (${error instanceof Error ? error.name : "unknown"})`;
    }
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location !== null) {
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      return `Error: HTTP ${response.status}`;
    }
    const type = response.headers.get("content-type") ?? "";
    if (!/text\/|json|xml/u.test(type)) {
      return `Error: unsupported content type ${type || "unknown"}`;
    }
    const raw = await response.text();
    const readable = type.includes("html")
      ? htmlToReadable(raw, current, excluded)
      : raw;
    const { text } = stripBlockedUrls(readable, excluded);
    return `URL: ${current}\n\n${text.slice(0, PROXY_MAX_FETCH_CHARS)}`;
  }
  return "Error: too many redirects";
}

const SERVER_TOOL_PREFIX = "openrouter-server-tool.";
const MAX_RESULT_TEXT_CHARS = 1500;

export interface RawSearchResult {
  readonly url: string;
  readonly title: string;
  readonly text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function decodeServerToolPayload(encrypted: string): unknown {
  if (!encrypted.startsWith(SERVER_TOOL_PREFIX)) {
    return undefined;
  }
  const encoded = encrypted.slice(SERVER_TOOL_PREFIX.length);
  return parseJson(Buffer.from(encoded, "base64url").toString("utf8"));
}

export function rawSearchResults(
  output: readonly unknown[]
): readonly RawSearchResult[] | undefined {
  let found = false;
  const results: RawSearchResult[] = [];
  for (const item of output) {
    const encrypted = isRecord(item)
      ? (item.encrypted_content ?? item.encryptedContent)
      : undefined;
    if (typeof encrypted !== "string") {
      continue;
    }
    const payload = decodeServerToolPayload(encrypted);
    if (!isRecord(payload) || !isRecord(payload.server_tool_call)) {
      continue;
    }
    const call = payload.server_tool_call;
    if (typeof call.result !== "string") {
      continue;
    }
    const parsed = parseJson(call.result);
    if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
      continue;
    }
    found = true;
    for (const entry of parsed.results) {
      if (isRecord(entry) && typeof entry.url === "string") {
        results.push({
          url: entry.url,
          title: typeof entry.title === "string" ? entry.title : "",
          text: typeof entry.text === "string" ? entry.text : "",
        });
      }
    }
  }
  return found ? results : undefined;
}

export function formatSearchResults(
  results: readonly RawSearchResult[],
  excluded: readonly string[]
): string {
  const kept = results.filter((result) => {
    const host = hostOf(result.url);
    return host !== undefined && !isExcludedHost(host, excluded);
  });
  if (kept.length === 0) {
    return "Results: none";
  }
  return kept
    .map((result, index) => {
      const title = stripBlockedUrls(result.title, excluded).text.trim();
      const text = stripBlockedUrls(
        result.text.slice(0, MAX_RESULT_TEXT_CHARS),
        excluded
      ).text.trim();
      return `[${index + 1}] ${title}\n${result.url}\n${text}`;
    })
    .join("\n\n");
}

interface ProxySearchOutcome {
  readonly text: string;
  readonly usage: ModelUsage | undefined;
}

function proxySearch(
  responses: ResponsesService,
  query: string,
  excluded: readonly string[]
): Effect<ProxySearchOutcome> {
  const body = {
    model: PROXY_SEARCH_MODEL,
    input: [responsesMessage("user", `Search the web for: ${query}`)],
    tools: [
      {
        type: "openrouter:web_search",
        parameters: {
          engine: PROXY_SEARCH_ENGINE,
          maxResults: 8,
          excludedDomains: [...excluded],
        },
      },
    ],
    toolChoice: "required",
    maxOutputTokens: PROXY_SEARCH_MAX_OUTPUT_TOKENS,
    temperature: 0,
  } as unknown as ResponsesRequest;
  return responses.send(body, { timeoutMs: 90_000 }).pipe(
    map((result): ProxySearchOutcome => {
      const raw = rawSearchResults(result.output);
      return {
        text:
          raw === undefined
            ? "Error: search results unavailable"
            : formatSearchResults(raw, excluded),
        usage: usageFromResponses(result.usage),
      };
    }),
    catch_(() =>
      succeed<ProxySearchOutcome>({
        text: "Error: search failed",
        usage: undefined,
      })
    )
  );
}

function parseArgument(raw: string, key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null) {
      const value = (parsed as Record<string, unknown>)[key];
      return typeof value === "string" && value.trim() !== ""
        ? value
        : undefined;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface ProxyToolCall {
  readonly turn: number;
  readonly name: string;
  readonly argument: string;
  readonly refused: boolean;
  readonly output: string;
}

export type ProxyNudgeReason = "final_turn" | "empty_answer";

export interface ProxyTrace {
  readonly turns: number;
  readonly maxTurns: number;
  readonly nudgeFired: boolean;
  readonly nudgeTurn: number | null;
  readonly nudgeReason: ProxyNudgeReason | null;
}

export function isPolicyRefusal(output: string): boolean {
  return (
    output === `Error: ${BLOCKED_DOMAIN_REFUSAL}` ||
    output === `Error: ${SEARCH_PAGE_REFUSAL}`
  );
}

export function makeProxiedSearchSolver(
  responses: ResponsesService,
  options: SearchSolverOptions,
  excluded: readonly string[]
): SolverService {
  return (state) =>
    gen(function* () {
      const input: ResponsesInputItem[] = [
        responsesMessage("user", state.sample.input),
      ];
      const usages: (ModelUsage | undefined)[] = [];
      const calls: ProxyToolCall[] = [];
      let generationTimeMs = 0;
      let text = "";
      let nudged = false;
      let nudgeTurn: number | null = null;
      let nudgeReason: ProxyNudgeReason | null = null;
      let turns = 0;
      for (let turn = 0; turn < PROXY_MAX_TURNS; turn += 1) {
        const finalTurn = turn === PROXY_MAX_TURNS - 1;
        if (finalTurn && !nudged) {
          input.push(responsesMessage("user", PROXY_FINAL_ANSWER_NUDGE));
          nudged = true;
          nudgeTurn = turn + 1;
          nudgeReason = "final_turn";
        }
        turns = turn + 1;
        const result = yield* generate(
          definedValues({
            model: options.model,
            models: options.models,
            input,
            retry: options.retry,
            genConfig: definedValues({
              instructions: options.instructions,
              tools: finalTurn ? undefined : PROXY_TOOLS,
              temperature: options.temperature,
              maxTokens: options.maxOutputTokens,
              reasoningEffort: options.reasoningEffort,
              endpointId: options.endpointId,
              sort: options.sort,
              providerOrder: options.providerOrder,
              providerOnly: options.providerOnly,
              providerIgnore: options.providerIgnore,
              allowFallbacks: options.allowFallbacks,
              experimentIds: options.experimentIds,
            }),
          }),
          responses
        );
        input.push(...result.outputItems);
        generationTimeMs += result.generationTimeMs;
        usages.push(result.usage);
        text = result.text;
        if (result.functionCalls.length === 0) {
          if (text.trim() !== "" || nudged) {
            break;
          }
          input.push(responsesMessage("user", PROXY_FINAL_ANSWER_NUDGE));
          nudged = true;
          nudgeTurn = turn + 2;
          nudgeReason = "empty_answer";
          continue;
        }
        for (const call of result.functionCalls) {
          const key = call.name === "web_fetch" ? "url" : "query";
          const argument = parseArgument(call.arguments, key);
          let output: string;
          if (argument === undefined) {
            output = `Error: missing "${key}" argument`;
          } else if (call.name === "web_search") {
            const searched = yield* proxySearch(responses, argument, excluded);
            output = searched.text;
            usages.push(searched.usage);
          } else if (call.name === "web_fetch") {
            output = yield* promise(() => proxyFetch(argument, excluded));
          } else {
            output = `Error: unknown tool ${call.name}`;
          }
          calls.push({
            turn: turns,
            name: call.name,
            argument: argument ?? "",
            refused: isPolicyRefusal(output),
            output,
          });
          input.push({
            type: "function_call_output",
            call_id: call.callId,
            output,
          });
        }
      }
      return completedProxyState(
        state,
        input,
        calls,
        {
          turns,
          maxTurns: PROXY_MAX_TURNS,
          nudgeFired: nudged,
          nudgeTurn,
          nudgeReason,
        },
        text.trim(),
        usages,
        generationTimeMs
      );
    });
}

function completedProxyState(
  state: TaskState,
  items: readonly ResponsesInputItem[],
  calls: readonly ProxyToolCall[],
  trace: ProxyTrace,
  text: string,
  usages: readonly (ModelUsage | undefined)[],
  generationTimeMs: number
): TaskState {
  return definedValues({
    sample: {
      ...state.sample,
      metadata: {
        ...state.sample.metadata,
        [SEARCH_SOLVER_METADATA_KEY]: {
          retrieval: "harness_proxy",
          searchEngine: PROXY_SEARCH_ENGINE,
          ...trace,
          toolCalls: calls,
        },
      },
    },
    messages: [
      { role: MessageRole.User, content: state.sample.input },
      ...(text === ""
        ? []
        : [{ role: MessageRole.Assistant, content: text } as const]),
    ],
    responseItems: items as readonly ResponseItem[],
    output: definedValues({
      completion: text,
      message: { role: MessageRole.Assistant, content: text },
      usage: mergeModelUsages(usages),
      generationTimeMs: generationTimeMs > 0 ? generationTimeMs : undefined,
    }),
    completed: true,
    epoch: state.epoch,
  });
}
