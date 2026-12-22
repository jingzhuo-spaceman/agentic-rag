import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { hasAnchors } from './multiformat-metrics.mjs';

const cutoffs = [1, 3, 5];

export function scoreRanking(sources, expected, chunks) {
  if (!expected.length) throw new TypeError('Ranking metrics require positive gold documents');
  const gold = new Map();
  for (const group of expected) {
    if (gold.has(group.document)) throw new Error(`Multiple gold groups for document: ${group.document}`);
    gold.set(group.document, group.anchors);
  }
  const seen = new Set();
  const relevance = sources.slice(0, 5).map(({ id }) => {
    const chunk = chunks.get(id);
    if (!chunk) throw new Error(`Unknown source ID: ${id}`);
    const anchors = gold.get(chunk.document);
    if (!anchors || seen.has(chunk.document) || !hasAnchors(chunk.text, anchors)) return 0;
    seen.add(chunk.document);
    return 1;
  });
  const result = {};
  for (const cutoff of cutoffs) {
    const hits = relevance.slice(0, cutoff).reduce((sum, relevant) => sum + relevant, 0);
    const precision = hits / cutoff;
    const recall = hits / gold.size;
    result[`precisionAt${cutoff}`] = precision;
    result[`recallAt${cutoff}`] = recall;
    result[`f1At${cutoff}`] = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
  }
  const first = relevance.indexOf(1);
  result.mrrAt5 = first < 0 ? 0 : 1 / (first + 1);
  let hits = 0;
  const precisionSum = relevance.reduce((sum, relevant, index) => {
    hits += relevant;
    return sum + (relevant ? hits / (index + 1) : 0);
  }, 0);
  result.mapAt5 = precisionSum / Math.min(gold.size, 5);
  result.matched = hits > 0;
  return result;
}

export function scoreReport(report) {
  const chunks = new Map();
  const documents = new Set();
  for (const upload of report.uploads) {
    if (documents.has(upload.key)) throw new Error(`Duplicate upload: ${upload.key}`);
    documents.add(upload.key);
    for (const chunk of upload.preview ?? []) {
      if (chunks.has(chunk.id)) throw new Error(`Duplicate chunk ID: ${chunk.id}`);
      if (typeof chunk.id !== 'string' || typeof chunk.text !== 'string') throw new Error('Invalid preview chunk');
      chunks.set(chunk.id, { document: upload.key, text: chunk.text });
    }
  }
  const cases = new Map();
  for (const item of report.cases) {
    if (cases.has(item.id)) throw new Error(`Duplicate case: ${item.id}`);
    if (!Array.isArray(item.expected)) throw new Error(`Missing expected groups: ${item.id}`);
    const groups = new Set();
    for (const group of item.expected) {
      if (!documents.has(group.document)) throw new Error(`Missing gold document: ${group.document}`);
      if (groups.has(group.document)) throw new Error(`Multiple gold groups for document: ${group.document}`);
      groups.add(group.document);
      hasAnchors('', group.anchors);
    }
    cases.set(item.id, item);
  }
  const modes = [...new Set(report.rows.map((row) => row.requestedMode))];
  const results = {};
  for (const mode of modes) {
    const rows = report.rows.filter((row) => row.requestedMode === mode);
    const seen = new Set();
    for (const row of rows) {
      if (!cases.has(row.id)) throw new Error(`Unknown case: ${row.id}`);
      if (seen.has(row.id)) throw new Error(`Duplicate ${mode} row: ${row.id}`);
      seen.add(row.id);
    }
    const summarize = (selected) => {
      const positive = selected.filter((row) => cases.get(row.id).expected.length);
      const negative = selected.filter((row) => !cases.get(row.id).expected.length);
      const scores = positive.map((row) => scoreRanking(row.sources, cases.get(row.id).expected, chunks));
      const metrics = {};
      for (const key of [...cutoffs.flatMap((k) => [`precisionAt${k}`, `recallAt${k}`, `f1At${k}`]), 'mrrAt5', 'mapAt5']) {
        metrics[key] = scores.length ? scores.reduce((sum, score) => sum + score[key], 0) / scores.length : null;
      }
      return { positive: { scored: scores.length, matched: scores.filter((score) => score.matched).length, ...metrics },
        negative: { scored: negative.length, nonempty: negative.filter((row) => row.sources.length > 0).length } };
    };
    const responses = rows.filter((row) => Array.isArray(row.sources));
    const healthy = responses.filter((row) => row.health === 'available' &&
      row.retrieval?.mode === mode && row.retrieval?.degraded === false);
    const degraded = responses.filter((row) => !healthy.includes(row));
    results[mode] = {
      coverage: {
        positiveRequested: [...cases.values()].filter((item) => item.expected.length).length,
        positiveRows: rows.filter((row) => cases.get(row.id).expected.length).length,
        positiveHealthy: healthy.filter((row) => cases.get(row.id).expected.length).length,
        negativeRequested: [...cases.values()].filter((item) => !item.expected.length).length,
        negativeRows: rows.filter((row) => !cases.get(row.id).expected.length).length,
        negativeHealthy: healthy.filter((row) => !cases.get(row.id).expected.length).length,
        health: Object.fromEntries(['available', 'degraded', 'unknown', 'error'].map((health) =>
          [health, rows.filter((row) => row.health === health).length])),
      },
      allResponses: summarize(responses),
      healthy: summarize(healthy),
      otherResponses: summarize(degraded),
    };
  }
  return {
    definitions: {
      precision: 'Relevant unique gold documents in the first k ranked chunks divided by k, including unfilled ranks.',
      recall: 'Relevant unique gold documents in the first k ranked chunks divided by all gold documents.',
      f1: 'Macro average of each positive query’s harmonic mean of precision and recall.',
      mapAt5: 'Macro mean of AP@5: sum of precision at each relevant rank through 5 divided by min(all gold documents, 5).',
      relevance: 'A chunk matches its gold document only when its preview text contains all anchors; repeated evidence is relevant once.',
    },
    corpus: { uploads: report.uploads.length, previewChunks: chunks.size,
      chunksPerDocument: Object.fromEntries(report.uploads.map((upload) => [upload.key, upload.preview?.length ?? 0])) },
    modes: results,
  };
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: node eval/multiformat-ranking.mjs <existing_report.json>');
  const report = JSON.parse(await readFile(process.argv[2], 'utf8'));
  console.log(JSON.stringify(scoreReport(report), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
