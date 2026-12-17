const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export function words(text: string): string[] {
  return Array.from(segmenter.segment(text.normalize('NFKC')))
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment.toLowerCase());
}

export function keywordQuery(query: string) {
  const terms = [...new Set(words(query))].slice(0, 24);
  const match = (tokens: string[], separator: string) =>
    tokens.map((term) => `'${term.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`).join(separator);
  return { match: match(terms, ' | '), terms: terms.join(' '), codes: match(errorCodes(query), ' & ') || null };
}

export function errorCodes(query: string): string[] {
  return [...new Set(query.normalize('NFKC').toLowerCase().match(/\be\d+\b/g) ?? [])];
}

export function versions(text: string): string[] {
  const matches = text.normalize('NFKC').matchAll(/\bv\s*(\d+(?:\.\d+)*)(?![\w.])|版本\s*(\d+(?:\.\d+)*)|第\s*(\d+(?:\.\d+)*)\s*版/gi);
  return [...new Set(Array.from(matches, (match) => match[1] ?? match[2] ?? match[3]))];
}
