const STOPWORDS: ReadonlySet<string> = new Set(
  `a about above after again against all also am an and any are as at be because been before being below between both but by can could did do does doing down during each few for from further had has have having he her here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of off on once only or other our ours ourselves out over own same she should so some such than that the their theirs them themselves then there these they this those through to too under until up very was we were what when where which while who whom why will with would you your yours yourself yourselves s t one two first new may many later became since however although within among would including well known used`.split(
    /\s+/u
  )
);

const WORD_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;

export function tokenize(text: string): readonly string[] {
  return (text.toLowerCase().match(WORD_PATTERN) ?? []).map((token) =>
    token.replaceAll(/['’-]+$/gu, "")
  );
}

export function isContentToken(token: string): boolean {
  return token.length >= 3 && !STOPWORDS.has(token) && !/^\d+$/u.test(token);
}

export function wordCount(text: string): number {
  return tokenize(text).length;
}

function topByCount(
  counts: Map<string, number>,
  k: number,
  minCount: number
): readonly string[] {
  return [...counts.entries()]
    .filter(([, count]) => count >= minCount)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "en"))
    .slice(0, k)
    .map(([term]) => term);
}

function increment(counts: Map<string, number>, key: string): void {
  counts.set(key, (counts.get(key) ?? 0) + 1);
}

export function topTerms(
  tokens: readonly string[],
  k: number
): readonly string[] {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    if (isContentToken(token)) {
      increment(counts, token);
    }
  }
  return topByCount(counts, k, 1);
}

export function repeatedPhrases(
  tokens: readonly string[],
  k: number
): readonly string[] {
  const counts = new Map<string, number>();
  for (const n of [2, 3]) {
    for (let i = 0; i + n <= tokens.length; i += 1) {
      const gram = tokens.slice(i, i + n);
      const first = gram[0];
      const last = gram.at(-1);
      if (
        first !== undefined &&
        last !== undefined &&
        isContentToken(first) &&
        isContentToken(last)
      ) {
        increment(counts, gram.join(" "));
      }
    }
  }
  return topByCount(counts, k, 2);
}

export function numberTokens(text: string): readonly string[] {
  const matches =
    text.match(/\b\d{1,3}(?:,\d{3})+(?:\.\d+)?\b|\b\d+(?:\.\d+)?\b/gu) ?? [];
  return [...new Set(matches.map((value) => value.replaceAll(",", "")))].sort();
}

export function normalizePhrase(text: string): string {
  return tokenize(text).join(" ");
}

export function headingTokens(heading: string): ReadonlySet<string> {
  const tokens = tokenize(heading);
  const content = tokens.filter((token) => !STOPWORDS.has(token));
  return new Set(content.length > 0 ? content : tokens);
}
