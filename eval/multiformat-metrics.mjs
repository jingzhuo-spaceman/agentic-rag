function normalize(text) {
  return text.normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]/gu, (part, offset, input) =>
      /[.,]/u.test(part) && /\p{N}/u.test(input[offset - 1] ?? '') &&
      /\p{N}/u.test(input[offset + 1] ?? '') ? part : ' ')
    .replace(/\s+/gu, ' ').trim();
}

function anchorPattern(anchor) {
  const value = normalize(anchor);
  if (!value) throw new TypeError('Anchors must contain meaningful text');
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const start = /^\p{N}/u.test(value) ? '(?<![\\p{N}.,])' : '';
  const end = /\p{N}$/u.test(value) ? '(?![\\p{N}.,])' : '';
  return new RegExp(`${start}${escaped}${end}`, 'u');
}

export function hasAnchors(text, anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) throw new TypeError('Evidence groups must have anchors');
  const patterns = anchors.map(anchorPattern);
  const normalized = normalize(text);
  return patterns.every((pattern) => pattern.test(normalized));
}

export function scoreSearch(sources, expected, documents) {
  const ranks = expected.map(({ document, anchors }) => {
    const title = documents[document]?.title;
    if (typeof title !== 'string' || !normalize(title)) throw new TypeError(`Missing document title: ${document}`);
    const patterns = anchors.map(anchorPattern);
    if (!patterns.length) throw new TypeError('Evidence groups must have anchors');
    const index = sources.findIndex((source) => normalize(source.title) === normalize(title) &&
      patterns.every((pattern) => pattern.test(normalize(source.text))));
    return index === -1 ? null : index + 1;
  });
  const answerable = ranks.length > 0;
  const hits = ranks.filter((rank) => rank !== null);
  const firstRank = hits.length ? Math.min(...hits) : null;
  const recall = (limit) => answerable ? hits.filter((rank) => rank <= limit).length / ranks.length : null;
  return { answerable, hit: answerable ? Number(firstRank !== null) : null,
    mrr: answerable ? (firstRank === null ? 0 : 1 / firstRank) : null,
    recallAt1: recall(1), recallAt3: recall(3), recallAt5: recall(5), ranks };
}

export function summarizeSearch(scoredRows) {
  const scored = scoredRows.filter((row) => row.score != null);
  const answerable = scored.filter((row) => row.score.answerable);
  const elapsed = scoredRows.map((row) => row.elapsedMs)
    .filter((value) => Number.isFinite(value) && value >= 0).sort((left, right) => left - right);
  const percentile = (fraction) => elapsed.length ? elapsed[Math.ceil(elapsed.length * fraction) - 1] : null;
  const average = (key) => answerable.length
    ? answerable.reduce((sum, row) => sum + row.score[key], 0) / answerable.length : null;
  return { coverage: { rows: scoredRows.length, scored: scored.length, answerable: answerable.length,
    matched: answerable.filter((row) => row.score.hit === 1).length },
  hit: average('hit'), mrr: average('mrr'), recallAt1: average('recallAt1'),
  recallAt3: average('recallAt3'), recallAt5: average('recallAt5'),
  p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
}
