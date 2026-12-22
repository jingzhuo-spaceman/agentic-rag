import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const modelStages = new Set(['model_plan', 'model_decide', 'model_generate']);
const statusesAllowed = new Set(['answered', 'direct_reply', 'insufficient', 'clarification_required', 'generation_unavailable']);

function indexRows(rows, name) {
  if (!Array.isArray(rows)) throw new TypeError(`${name} must be an array`);
  const index = new Map();
  for (const row of rows) {
    if (!object(row) || !text(row.id)) throw new TypeError(`${name} entries require an id`);
    if (index.has(row.id)) throw new TypeError(`Duplicate ${name} ID: ${row.id}`);
    index.set(row.id, row);
  }
  return index;
}

function percentile(sorted, fraction) {
  return sorted.length ? sorted[Math.ceil(sorted.length * fraction) - 1] : null;
}

export function evaluate(report, reviews) {
  if (!object(report) || !object(reviews)) throw new TypeError('Report and judgments must be objects');
  const cases = indexRows(report.cases, 'cases');
  const answers = indexRows(report.answers, 'answers');
  const judgments = indexRows(reviews.judgments, 'judgments');
  for (const [name, index] of [['answers', answers], ['judgments', judgments]]) {
    if (index.size !== cases.size || [...index.keys()].some((id) => !cases.has(id))) {
      throw new TypeError(`${name} must cover exactly the case IDs`);
    }
  }

  const rows = [];
  for (const item of cases.values()) {
    const { id } = item;
    const run = answers.get(id);
    const review = judgments.get(id);
    if (!Array.isArray(item.expected) || !text(item.group) || !text(item.kind)) throw new TypeError(`Invalid case: ${id}`);
    if (!Number.isFinite(run.elapsedMs) || run.elapsedMs < 0 || !Array.isArray(run.trace) ||
        run.trace.some((entry) => !object(entry) || !text(entry.event) ||
          ['stage', 'outcome', 'reason'].some((key) => entry[key] !== undefined && typeof entry[key] !== 'string'))) {
      throw new TypeError(`Invalid run: ${id}`);
    }
    if (run.error !== undefined && !text(run.error)) throw new TypeError(`Invalid error: ${id}`);
    const failed = run.error !== undefined;
    const response = run.response;
    if (!failed && (!object(response) || !statusesAllowed.has(response.status) ||
        (response.status !== 'generation_unavailable' || response.answer !== undefined) && typeof response.answer !== 'string' ||
        !Array.isArray(response.sources) ||
        (response.status !== 'generation_unavailable' || response.citations !== undefined) && !Array.isArray(response.citations) ||
        response.sources.some((source) => !object(source) || !text(source.id) || typeof source.text !== 'string' || !text(source.url)) ||
        (response.citations ?? []).some((citation) => !object(citation) || !text(citation.url)) ||
        (response.retrieval !== undefined && (!object(response.retrieval) ||
          (response.retrieval.degraded !== undefined && typeof response.retrieval.degraded !== 'boolean'))))) {
      throw new TypeError(`Invalid response: ${id}`);
    }
    const positive = item.expected.length > 0;
    if (!Array.isArray(review.claims) || typeof review.notes !== 'string' ||
        (positive ? ![0, 0.5, 1].includes(review.relevance) || typeof review.correct !== 'boolean' || review.refused !== null
          : review.relevance !== null || review.correct !== null || typeof review.refused !== 'boolean')) {
      throw new TypeError(`Invalid judgment: ${id}`);
    }
    const sourceIds = new Set(failed ? [] : response.sources.map((source) => source.id));
    if (!failed && sourceIds.size !== response.sources.length) throw new TypeError(`Duplicate source ID: ${id}`);
    for (const claim of review.claims) {
      if (!object(claim) || !text(claim.text) || typeof claim.supported !== 'boolean' || !Array.isArray(claim.sourceIds) ||
          claim.sourceIds.some((sourceId) => !text(sourceId) || !sourceIds.has(sourceId)) ||
          (claim.supported && !claim.sourceIds.length)) throw new TypeError(`Invalid claim: ${id}`);
    }
    const unavailable = failed || response.status === 'generation_unavailable';
    const missingAnswer = !unavailable && !response.answer.trim();
    if ((unavailable || missingAnswer) && (positive ? review.relevance !== 0 || review.correct : review.refused)) {
      throw new TypeError(`Unavailable run cannot pass: ${id}`);
    }
    if ((unavailable || missingAnswer) && review.claims.length) throw new TypeError(`Unavailable run cannot have claims: ${id}`);
    const sourceUrls = new Set(failed ? [] : response.sources.map((source) => source.url));
    const citations = failed ? [] : response.citations ?? [];
    const linked = citations.filter((citation) => sourceUrls.has(citation.url)).length;
    const generated = !unavailable && response.answer.trim().length > 0;
    rows.push({ id, positive, status: failed ? 'error' : response.status, elapsedMs: run.elapsedMs,
      relevance: review.relevance, correct: review.correct, refused: review.refused,
      claims: review.claims.length, supported: review.claims.filter((claim) => claim.supported).length,
      generated, unavailable, citations: citations.length, linked,
      citationValid: !failed && citations.every((citation) => sourceUrls.has(citation.url)) &&
        (response.status !== 'answered' || citations.length > 0),
      sourceCount: sourceUrls.size, degraded: failed ? null : response.retrieval?.degraded ?? null,
      tracePresent: run.trace.length > 0,
      modelCalls: run.trace.filter((entry) => entry.event === 'answer.stage' && modelStages.has(entry.stage)).length });
  }
  const positives = rows.filter((row) => row.positive);
  const negatives = rows.filter((row) => !row.positive);
  const scored = positives.filter((row) => row.generated && row.claims > 0);
  const supported = scored.reduce((sum, row) => sum + row.supported, 0);
  const totalClaims = scored.reduce((sum, row) => sum + row.claims, 0);
  const successful = rows.filter((row) => row.status !== 'error');
  const times = rows.map((row) => row.elapsedMs).sort((left, right) => left - right);
  const count = (items, predicate) => items.filter(predicate).length;
  const cited = successful.reduce((sum, row) => sum + row.citations, 0);
  const linked = successful.reduce((sum, row) => sum + row.linked, 0);
  const statuses = Object.create(null);
  for (const row of rows) statuses[row.status] = (statuses[row.status] ?? 0) + 1;
  return {
    definitions: {
      faithfulness: 'Macro over positive generated responses with claims; micro over those claims. Empty and negative claims are excluded.',
      citations: 'Answer citation URLs must match returned source URLs; answered responses require at least one citation. Link validity does not establish faithfulness.',
      latency: 'Nearest-rank percentiles over all answer requests, including failures.',
      modelCalls: 'Observed answer.stage events for model_plan, model_decide, or model_generate; missing or incomplete traces may undercount.'
    },
    counts: { cases: rows.length, positive: positives.length, negative: negatives.length,
      errors: count(rows, (row) => row.status === 'error'), unavailable: count(rows, (row) => row.unavailable), statuses },
    relevance: { total: positives.length, sum: positives.reduce((sum, row) => sum + row.relevance, 0),
      mean: ratio(positives.reduce((sum, row) => sum + row.relevance, 0), positives.length),
      direct: count(positives, (row) => row.relevance === 1), partial: count(positives, (row) => row.relevance === 0.5),
      nonAnswer: count(positives, (row) => row.relevance === 0) },
    correctness: { correct: count(positives, (row) => row.correct), total: positives.length,
      rate: ratio(count(positives, (row) => row.correct), positives.length) },
    refusal: { success: count(negatives, (row) => row.refused), total: negatives.length,
      rate: ratio(count(negatives, (row) => row.refused), negatives.length) },
    faithfulness: { scoredResponses: scored.length, unscoredPositive: positives.length - scored.length,
      macro: ratio(scored.reduce((sum, row) => sum + row.supported / row.claims, 0), scored.length),
      supportedClaims: supported, totalClaims, micro: ratio(supported, totalClaims) },
    citations: { responses: successful.length, validResponses: count(successful, (row) => row.citationValid),
      invalidResponses: count(successful, (row) => !row.citationValid), totalLinks: cited, linkedToSources: linked,
      invalidLinks: cited - linked },
    latencyMs: { requests: times.length, p50: percentile(times, 0.5), p95: percentile(times, 0.95) },
    degradation: { degraded: count(rows, (row) => row.degraded === true),
      healthy: count(rows, (row) => row.degraded === false), unknown: count(rows, (row) => row.degraded === null) },
    modelCalls: { observed: rows.reduce((sum, row) => sum + row.modelCalls, 0),
      requestsWithTrace: count(rows, (row) => row.tracePresent), requestsWithoutTrace: count(rows, (row) => !row.tracePresent) },
    cases: rows
  };
}

async function main() {
  if (process.argv.length !== 4) throw new Error('Usage: node eval/multiformat-judge.mjs <answer-report.json> <judgments.json>');
  const [report, reviews] = await Promise.all(process.argv.slice(2).map((path) => readFile(path, 'utf8').then(JSON.parse)));
  console.log(JSON.stringify(evaluate(report, reviews), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
