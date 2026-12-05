import type { RenderedElement, RenderedPage } from "./render";

export interface StyledPair {
  readonly styled: RenderedPage;
  readonly plain: RenderedPage;
}

const BOX_KINDS: ReadonlySet<string> = new Set(["infobox", "figure", "table"]);

function label(element: RenderedElement): string {
  return element.kind === "heading" ? `heading_${element.tag}` : element.kind;
}

function genericFamily(family: string): string {
  return (
    family.split(",").at(-1)?.trim().replaceAll(/["']/gu, "").toLowerCase() ??
    ""
  );
}

function colorBin(value: string): string {
  const parts = /rgba?\(([^)]+)\)/u.exec(value)?.[1]?.split(",").map(Number);
  if (parts === undefined || parts.length < 3) {
    return value;
  }
  if (parts.length === 4 && parts[3] === 0) {
    return "transparent";
  }
  return parts
    .slice(0, 3)
    .map((channel) => Math.floor(channel / 16).toString(16))
    .join("");
}

export function styleBin(property: string, value: string): string {
  if (property === "font-size") {
    return String(Math.round(Number.parseFloat(value) / 2) * 2);
  }
  if (property === "font-family") {
    return genericFamily(value);
  }
  if (property === "font-weight") {
    return Number(value) >= 600 ? "bold" : "normal";
  }
  if (property === "color" || property === "background-color") {
    return colorBin(value);
  }
  return value;
}

function median(values: readonly number[], fallback: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? fallback;
}

function boxBin(value: number): string {
  return (Math.round(Math.max(0, Math.min(1, value)) * 10) / 10).toFixed(1);
}

function features(page: RenderedPage): readonly [string, string][] {
  const paragraphs = page.elements.filter((e) => e.kind === "paragraph");
  const columnX = median(
    paragraphs.map((e) => e.x),
    0
  );
  const columnWidth = median(
    paragraphs.map((e) => e.width),
    1
  );
  return page.elements
    .filter((element) => element.kind !== "image")
    .flatMap((element) => {
      const key = label(element);
      const style = Object.entries(element.style).map(
        ([property, value]): [string, string] => [
          `${key}:${property}`,
          styleBin(property, value),
        ]
      );
      if (!BOX_KINDS.has(element.kind) || columnWidth <= 0) {
        return style;
      }
      return [
        ...style,
        [`${key}:x`, boxBin((element.x - columnX) / columnWidth)],
        [`${key}:width`, boxBin(element.width / columnWidth)],
      ];
    });
}

function modes(page: RenderedPage): ReadonlyMap<string, string> {
  const counts = new Map<string, Map<string, number>>();
  for (const [key, value] of features(page)) {
    const values = counts.get(key) ?? new Map<string, number>();
    values.set(value, (values.get(value) ?? 0) + 1);
    counts.set(key, values);
  }
  return new Map(
    [...counts].map(([key, values]) => [
      key,
      [...values].toSorted(
        (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en")
      )[0]?.[0] ?? "",
    ])
  );
}

export function styleSignature(pair: StyledPair): readonly string[] {
  const plain = modes(pair.plain);
  return [...modes(pair.styled)]
    .filter(([key, value]) => plain.get(key) !== value)
    .map(([key, value]) => `${key}=${value}`)
    .toSorted();
}

export function renderedStyleF1(
  candidate: readonly string[],
  reference: readonly string[]
): number {
  if (candidate.length === 0 && reference.length === 0) {
    return 1;
  }
  const referenceSet = new Set(reference);
  const hits = new Set(candidate.filter((entry) => referenceSet.has(entry)))
    .size;
  return (2 * hits) / (new Set(candidate).size + referenceSet.size);
}
