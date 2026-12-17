const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export function words(text: string): string[] {
  return Array.from(segmenter.segment(text.normalize('NFKC')))
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment.toLowerCase());
}

export function ftsMatch(query: string, requireCodes = true): string {
  const codes = requireCodes ? errorCodes(query) : [];
  const terms = codes.length ? codes : [...new Set(words(query))].slice(0, 24);
  return terms.map((term) => `'${term.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`).join(codes.length ? ' & ' : ' | ');
}

export function errorCodes(query: string): string[] {
  return [...new Set(query.normalize('NFKC').toLowerCase().match(/\be\d+\b/g) ?? [])];
}

export function versions(text: string): string[] {
  const matches = text.normalize('NFKC').matchAll(/\bv\s*(\d+(?:\.\d+)*)(?![\w.])|版本\s*(\d+(?:\.\d+)*)|第\s*(\d+(?:\.\d+)*)\s*版/gi);
  return [...new Set(Array.from(matches, (match) => match[1] ?? match[2] ?? match[3]))];
}
