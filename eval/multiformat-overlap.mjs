import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const metrics = ['rouge1Recall', 'rougeLRecall', 'bleu4', 'meteorExact'];

export function tokenize(text) {
  return Array.from(text.normalize('NFKC').toLowerCase()).filter((character) => /[\p{L}\p{N}\p{M}]/u.test(character));
}

function overlap(candidate, reference) {
  const counts = new Map();
  for (const token of reference) counts.set(token, (counts.get(token) ?? 0) + 1);
  let matches = 0;
  for (const token of candidate) {
    const count = counts.get(token) ?? 0;
    if (count > 0) { matches++; counts.set(token, count - 1); }
  }
  return matches;
}

function lcsLength(candidate, reference) {
  let previous = Array(reference.length + 1).fill(0);
  for (const token of candidate) {
    const current = [0];
    for (let index = 0; index < reference.length; index++) {
      current.push(token === reference[index] ? previous[index] + 1 : Math.max(previous[index + 1], current[index]));
    }
    previous = current;
  }
  return previous[reference.length];
}

function ngrams(tokens, size) {
  const counts = new Map();
  for (let index = 0; index <= tokens.length - size; index++) {
    const key = JSON.stringify(tokens.slice(index, index + size));
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function bleu(candidate, reference) {
  let logPrecision = 0;
  for (let size = 1; size <= 4; size++) {
    const candidateCounts = ngrams(candidate, size);
    const referenceCounts = ngrams(reference, size);
    let matches = 0;
    let total = 0;
    for (const [key, count] of candidateCounts) {
      matches += Math.min(count, referenceCounts.get(key) ?? 0);
      total += count;
    }
    logPrecision += Math.log((matches + 1) / (total + 1)) / 4;
  }
  return Math.exp(Math.min(0, 1 - reference.length / candidate.length) + logPrecision);
}

function meteor(candidate, reference) {
  const available = new Set(reference.map((_, index) => index));
  const alignment = [];
  for (const [candidateIndex, token] of candidate.entries()) {
    const index = reference.findIndex((value, position) => value === token && available.has(position));
    if (index !== -1) { available.delete(index); alignment.push([candidateIndex, index]); }
  }
  const matches = alignment.length;
  if (!matches) return 0;
  let chunks = 1;
  for (let index = 1; index < matches; index++) {
    if (alignment[index][0] !== alignment[index - 1][0] + 1 ||
        alignment[index][1] !== alignment[index - 1][1] + 1) chunks++;
  }
  const precision = matches / candidate.length;
  const recall = matches / reference.length;
  return (10 * precision * recall / (recall + 9 * precision)) * (1 - 0.5 * (chunks / matches) ** 3);
}

export function scoreOverlap(answer, reference) {
  const candidate = tokenize(answer);
  const gold = tokenize(reference);
  if (!gold.length) throw new TypeError('Reference must contain tokens');
  if (!candidate.length) return Object.fromEntries(metrics.map((name) => [name, 0]));
  return { rouge1Recall: overlap(candidate, gold) / gold.length,
    rougeLRecall: lcsLength(candidate, gold) / gold.length,
    bleu4: bleu(candidate, gold), meteorExact: meteor(candidate, gold) };
}

export function evaluate(report, cases, references) {
  if (!report || !Array.isArray(report.answers)) throw new TypeError('Report must contain an answers array');
  const answerable = cases.filter((item) => item.kind !== 'negative');
  const referenceIds = Object.keys(references);
  const caseIds = new Set(answerable.map((item) => item.id));
  if (caseIds.size !== answerable.length || referenceIds.length !== caseIds.size ||
      referenceIds.some((id) => !caseIds.has(id)) ||
      answerable.some(({ id }) => typeof references[id] !== 'string' || !tokenize(references[id]).length)) {
    throw new TypeError('References must cover exactly the answerable case IDs');
  }
  const answers = new Map();
  for (const row of report.answers) {
    if (!row || typeof row.id !== 'string') throw new TypeError('Each answer must have a string id');
    if (answers.has(row.id)) throw new TypeError(`Duplicate answer ID: ${row.id}`);
    answers.set(row.id, row);
  }
  const rows = answerable.map(({ id }) => {
    const row = answers.get(id);
    const answer = !row?.error && row?.response?.status === 'answered' && typeof row.response.answer === 'string'
      ? row.response.answer : '';
    const present = tokenize(answer).length > 0;
    return { id, present, scores: scoreOverlap(answer, references[id]) };
  });
  const denominator = rows.length;
  return {
    definitions: {
      tokenization: 'NFKC, lowercase, Unicode letters/numbers/marks as individual character tokens; discard whitespace and punctuation.',
      aggregation: 'Arithmetic mean of per-case scores over all answerable cases; absent, errored, non-answered and empty responses score zero; negative cases excluded.',
      rouge1Recall: 'Clipped unigram overlap divided by reference length.',
      rougeLRecall: 'Longest common subsequence length divided by reference length.',
      bleu4: 'Sentence-level BLEU-4, clipped precision with add-one smoothing for all orders, standard brevity penalty; macro averaged, not corpus BLEU.',
      meteorExact: 'METEOR-inspired exact-token variant: greedy first-unmatched reference alignment, weighted harmonic mean (alpha=0.9), chunk penalty (gamma=0.5, beta=3); no stemming or synonyms, not standard METEOR.'
    },
    coverage: { answerable: denominator, present: rows.filter((row) => row.present).length,
      missing: rows.filter((row) => !row.present).length, excludedNegative: cases.length - denominator },
    denominator,
    macro: Object.fromEntries(metrics.map((name) => [name, denominator ? rows.reduce((sum, row) => sum + row.scores[name], 0) / denominator : null])),
    cases: rows
  };
}

async function main() {
  if (process.argv.length !== 3) throw new Error('Usage: node eval/multiformat-overlap.mjs <answer-report.json>');
  const [report, cases, references] = await Promise.all([
    readFile(process.argv[2], 'utf8').then(JSON.parse),
    readFile(new URL('./multiformat-cases.json', import.meta.url), 'utf8').then(JSON.parse),
    readFile(new URL('./multiformat-references.json', import.meta.url), 'utf8').then(JSON.parse)
  ]);
  console.log(JSON.stringify(evaluate(report, cases.cases, references.references), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
