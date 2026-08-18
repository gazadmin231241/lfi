const normalize = (value: string): string =>
  value.toLowerCase().replace(/[\s\-_/.:]+/gu, "");

const levenshtein = (a: string, b: string): number => {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(
        (current[j - 1] ?? 0) + 1,
        (previous[j] ?? 0) + 1,
        (previous[j - 1] ?? 0) + cost,
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
};

const subsequenceScore = (query: string, candidate: string): number | undefined => {
  let index = 0;
  let gaps = 0;
  let lastMatch = -1;
  for (const char of query) {
    const found = candidate.indexOf(char, index);
    if (found === -1) return undefined;
    if (lastMatch >= 0) gaps += found - lastMatch - 1;
    lastMatch = found;
    index = found + 1;
  }
  return gaps;
};

/**
 * Best edit distance between the query and any same-length window of the
 * candidate, so a typo inside a long model id still matches.
 */
const windowDistance = (query: string, candidate: string): number => {
  if (query.length > candidate.length) return levenshtein(query, candidate);
  let best = Number.POSITIVE_INFINITY;
  const span = query.length;
  for (let start = 0; start + span <= candidate.length; start++) {
    const distance = levenshtein(query, candidate.slice(start, start + span));
    if (distance < best) best = distance;
    if (best === 0) break;
  }
  // Allow one extra/missing character inside the window.
  for (const span2 of [span - 1, span + 1]) {
    if (span2 <= 0) continue;
    for (let start = 0; start + span2 <= candidate.length; start++) {
      const distance = levenshtein(query, candidate.slice(start, start + span2));
      if (distance < best) best = distance;
    }
  }
  return best;
};

const typoBudget = (query: string): number =>
  query.length <= 3 ? 0 : query.length <= 5 ? 1 : 2;

export interface FuzzyMatch<T> {
  item: T;
  score: number;
}

/**
 * Ranks items against a partial, possibly misspelled query.
 * Lower score wins: exact substring beats subsequence beats typo-tolerant match.
 */
export const fuzzyRank = <T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string = (item) => String(item),
): FuzzyMatch<T>[] => {
  const needle = normalize(query);
  if (!needle) return items.map((item, index) => ({ item, score: index }));

  const matches: (FuzzyMatch<T> & { index: number })[] = [];
  items.forEach((item, index) => {
    const haystack = normalize(toText(item));
    const substring = haystack.indexOf(needle);
    if (substring !== -1) {
      matches.push({ item, index, score: substring });
      return;
    }
    const gaps = subsequenceScore(needle, haystack);
    if (gaps !== undefined) {
      matches.push({ item, index, score: 1_000 + gaps });
      return;
    }
    const distance = windowDistance(needle, haystack);
    if (distance <= typoBudget(needle)) {
      matches.push({ item, index, score: 10_000 + distance });
    }
  });

  return matches
    .sort((a, b) => (a.score === b.score ? a.index - b.index : a.score - b.score))
    .map(({ item, score }) => ({ item, score }));
};

export const fuzzyFilter = <T>(
  items: readonly T[],
  query: string,
  toText: (item: T) => string = (item) => String(item),
): T[] => fuzzyRank(items, query, toText).map((match) => match.item);
