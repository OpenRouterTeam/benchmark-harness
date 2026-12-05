export const WIKIPEDIA_EXCLUDED_DOMAINS = [
  "wikipedia.org",
  "wikimedia.org",
  "wikidata.org",
  "wikiwand.com",
  "wikizero.com",
  "wiki2.org",
  "wikimili.com",
  "wikiless.org",
  "dbpedia.org",
  "everybodywiki.com",
  "infogalactic.com",
  "justapedia.org",
  "kiddle.co",
  "alchetron.com",
  "theinfolist.com",
  "en-academic.com",
  "dictionary.sensagent.com",
  "wikiversus.com",
  "wikinews.org",
  "wikiquote.org",
  "wikisource.org",
  "wikibooks.org",
  "wikiversity.org",
  "wikivoyage.org",
  "wiktionary.org",
  "wikifunctions.org",
  "wikispecies.org",
  "mediawiki.org",
  "wikimediafoundation.org",
] as const;

const URL_PATTERN = /https?:\/\/[^\s"'<>\\)\]]+/giu;

export function hostOf(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isExcludedHost(
  host: string,
  domains: readonly string[]
): boolean {
  return domains.some(
    (domain) => host === domain || host.endsWith(`.${domain}`)
  );
}

export function mergeExcludedDomains(
  configured: readonly string[] | undefined,
  base: readonly string[]
): readonly string[] {
  return [
    ...new Set([...base, ...(configured ?? []), ...WIKIPEDIA_EXCLUDED_DOMAINS]),
  ];
}

export function leakedUrls(
  text: string,
  domains: readonly string[] = WIKIPEDIA_EXCLUDED_DOMAINS
): readonly string[] {
  const urls =
    text.replaceAll(/\ssrc(?:set)?\s*=\s*"[^"]*"/giu, "").match(URL_PATTERN) ??
    [];
  return [
    ...new Set(
      urls.filter((url) => {
        const host = hostOf(url);
        return host !== undefined && isExcludedHost(host, domains);
      })
    ),
  ].sort();
}

const MODEL_AUTHORED_ITEM_TYPES: ReadonlySet<string> = new Set([
  "message",
  "function_call",
  "reasoning",
]);

export function retrievedUrls(items: readonly unknown[]): readonly string[] {
  const urls = items
    .filter(
      (item) =>
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        !MODEL_AUTHORED_ITEM_TYPES.has(String(item.type))
    )
    .flatMap((item) => JSON.stringify(item).match(URL_PATTERN) ?? []);
  return [...new Set(urls)].sort();
}
