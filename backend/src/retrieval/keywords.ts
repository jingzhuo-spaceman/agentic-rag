const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });

export function words(text: string): string[] {
  return Array.from(segmenter.segment(text.normalize('NFKC')))
    .filter(({ isWordLike }) => isWordLike)
    .map(({ segment }) => segment.toLowerCase());
}

export function ftsMatch(query: string, requireCodes = true): string {
  const codes = requireCodes ? errorCodes(query) : [];
  const terms = codes.length ? codes : [...new Set(words(query))].slice(0, 24);
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(codes.length ? ' AND ' : ' OR ');
}

export function errorCodes(query: string): string[] {
  return [...new Set(query.normalize('NFKC').toLowerCase().match(/\be\d+\b/g) ?? [])];
}
