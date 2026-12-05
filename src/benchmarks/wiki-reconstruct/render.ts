import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Result from "effect/Result";

import { parseSchema, z } from "../../internal/zod";

export const WIKI_RECONSTRUCT_CHROME_ENV = "WIKI_RECONSTRUCT_CHROME";
export const RENDER_VIEWPORT_WIDTH = 1280;
const RENDER_VIEWPORT_HEIGHT = 900;
const RENDER_TIMEOUT_MS = 60_000;

export const ELEMENT_KINDS = [
  "heading",
  "paragraph",
  "infobox",
  "table",
  "figure",
  "image",
  "citation_marker",
  "reference_item",
] as const;

export const STYLE_PROPERTIES = [
  "font-size",
  "font-family",
  "font-weight",
  "color",
  "background-color",
  "float",
  "border-top-style",
  "border-bottom-style",
  "border-left-style",
  "text-align",
  "display",
] as const;

export const RenderedElementSchema = z.object({
  kind: z.enum(ELEMENT_KINDS),
  tag: z.string(),
  section: z.number().int().min(0),
  hasImage: z.boolean(),
  x: z.number(),
  width: z.number(),
  height: z.number(),
  style: z.record(z.string(), z.string()),
});

export type RenderedElement = z.infer<typeof RenderedElementSchema>;

const RenderedPageSchema = z.object({
  rootWidth: z.number(),
  elements: z.array(RenderedElementSchema),
});

export type RenderedPage = z.infer<typeof RenderedPageSchema>;

const EXTRACT_SCRIPT = `(() => {
  const root = document.querySelector(".mw-parser-output") ?? document.body;
  const rootBox = root.getBoundingClientRect();
  const kinds = [
    ["heading", "h2, h3, h4"],
    ["paragraph", "p"],
    ["infobox", "table.infobox"],
    ["table", "table.wikitable"],
    ["figure", "figure, div.thumb"],
    ["image", "img"],
    ["citation_marker", "sup.reference"],
    ["reference_item", "ol.references > li"],
  ];
  const props = ${JSON.stringify(STYLE_PROPERTIES)};
  const headings = [...root.querySelectorAll("h2")];
  const sectionOf = (el) => {
    let index = 0;
    for (const h of headings) {
      if (h.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING || h === el || h.contains(el)) index += 1;
      else break;
    }
    return index;
  };
  const out = [];
  for (const [kind, selector] of kinds) {
    for (const el of root.querySelectorAll(selector)) {
      if (kind === "figure" && el.parentElement?.closest("figure, div.thumb")) continue;
      const target = kind === "heading" && el.parentElement?.classList.contains("mw-heading") ? el.parentElement : el;
      const box = target.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue;
      const computed = getComputedStyle(target);
      const style = {};
      for (const p of props) style[p] = computed.getPropertyValue(p);
      out.push({
        kind,
        tag: el.tagName.toLowerCase(),
        section: sectionOf(el),
        hasImage: el.tagName === "IMG" || el.querySelector("img") !== null,
        x: (box.left - rootBox.left) / (rootBox.width || 1),
        width: box.width / (rootBox.width || 1),
        height: box.height,
        style,
      });
    }
  }
  return { rootWidth: rootBox.width, elements: out };
})()`;

interface CdpReply {
  readonly id?: number;
  readonly result?: unknown;
  readonly error?: { readonly message: string };
}

function chromePath(): string {
  return process.env[WIKI_RECONSTRUCT_CHROME_ENV] ?? "google-chrome";
}

async function devtoolsUrl(
  stderr: ReadableStream<Uint8Array>
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of stderr) {
    buffer += decoder.decode(chunk);
    const match = /DevTools listening on (ws:\/\/\S+)/u.exec(buffer);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  throw new Error("chrome exited before DevTools was ready");
}

function cdpClient(socket: WebSocket) {
  let nextId = 0;
  const pending = new Map<number, (reply: CdpReply) => void>();
  socket.addEventListener("message", (event) => {
    const reply = JSON.parse(String(event.data)) as CdpReply;
    if (reply.id !== undefined) {
      pending.get(reply.id)?.(reply);
      pending.delete(reply.id);
    }
  });
  return (
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<unknown> => {
    nextId += 1;
    const id = nextId;
    socket.send(JSON.stringify({ id, method, params, sessionId }));
    return new Promise((resolve, reject) => {
      pending.set(id, (reply) =>
        reply.error === undefined
          ? resolve(reply.result)
          : reject(new Error(`${method}: ${reply.error.message}`))
      );
    });
  };
}

function field(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    current =
      typeof current === "object" && current !== null
        ? (current as Record<string, unknown>)[key]
        : undefined;
  }
  return current;
}

async function renderWithChrome(html: string): Promise<unknown> {
  const profile = await mkdtemp(join(tmpdir(), "wiki-render-"));
  const chrome = Bun.spawn(
    [
      chromePath(),
      "--headless=new",
      "--disable-gpu",
      "--no-sandbox",
      "--no-first-run",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "about:blank",
    ],
    { stdout: "ignore", stderr: "pipe" }
  );
  try {
    const socket = new WebSocket(await devtoolsUrl(chrome.stderr));
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve);
      socket.addEventListener("error", reject);
    });
    const send = cdpClient(socket);
    const targetId = field(
      await send("Target.createTarget", { url: "about:blank" }),
      "targetId"
    );
    const sessionId = String(
      field(
        await send("Target.attachToTarget", { targetId, flatten: true }),
        "sessionId"
      )
    );
    await send("Network.enable", {}, sessionId);
    await send(
      "Network.emulateNetworkConditions",
      { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 },
      sessionId
    );
    await send(
      "Emulation.setDeviceMetricsOverride",
      {
        width: RENDER_VIEWPORT_WIDTH,
        height: RENDER_VIEWPORT_HEIGHT,
        deviceScaleFactor: 1,
        mobile: false,
      },
      sessionId
    );
    await send("Page.enable", {}, sessionId);
    const frameId = field(
      await send("Page.getFrameTree", {}, sessionId),
      "frameTree",
      "frame",
      "id"
    );
    await send("Page.setDocumentContent", { frameId, html }, sessionId);
    await send(
      "Runtime.evaluate",
      {
        expression: "document.fonts.ready.then(() => true)",
        awaitPromise: true,
      },
      sessionId
    );
    const evaluated = await send(
      "Runtime.evaluate",
      { expression: EXTRACT_SCRIPT, returnByValue: true },
      sessionId
    );
    socket.close();
    return field(evaluated, "result", "value");
  } finally {
    chrome.kill();
    await chrome.exited;
    await rm(profile, { recursive: true, force: true });
  }
}

export function stripStyles(html: string): string {
  return html
    .replaceAll(/<style\b[\s\S]*?<\/style>/giu, "")
    .replaceAll(/<link\b[^>]*rel=["']?stylesheet["']?[^>]*>/giu, "")
    .replaceAll(/\sstyle=("[^"]*"|'[^']*')/giu, "");
}

export async function renderPage(
  html: string
): Promise<Result.Result<RenderedPage, string>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const value = await Promise.race([
      renderWithChrome(html),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("render timed out")),
          RENDER_TIMEOUT_MS
        );
      }),
    ]);
    const parsed = parseSchema(RenderedPageSchema, value);
    return Result.isFailure(parsed)
      ? Result.fail(
          `render output failed validation: ${parsed.failure.message}`
        )
      : Result.succeed(parsed.success);
  } catch (error) {
    return Result.fail(
      `render failed: ${error instanceof Error ? error.message : String(error)}`
    );
  } finally {
    clearTimeout(timer);
  }
}
