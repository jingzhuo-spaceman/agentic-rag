import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { evaluate } from './multiformat-judge.mjs';

function fixture() {
  const cases = ['a', 'b', 'c', 'n', 'outage'].map((id) => ({ id, expected: ['n', 'outage'].includes(id) ? [] : [{}], group: 'g', kind: 'query' }));
  const response = (answer, citations = [{ url: '/source' }]) => ({ status: 'answered', answer,
    sources: [{ id: 's', text: 'evidence', url: '/source' }], citations });
  const answers = [
    { id: 'a', elapsedMs: 10, response: response('first'), trace: [{ event: 'answer.stage', stage: 'model_generate' }] },
    { id: 'b', elapsedMs: 20, response: response('second', [{ url: '/wrong' }]), trace: [] },
    { id: 'c', elapsedMs: 30, response: response(''), trace: [] },
    { id: 'n', elapsedMs: 40, response: { ...response('no', []), status: 'insufficient', retrieval: { degraded: true } }, trace: [] },
    { id: 'outage', elapsedMs: 50, error: 'HTTP 503', trace: [] },
  ];
  const judgments = [
    { id: 'a', relevance: 1, correct: true, refused: null, claims: [
      { text: 'one', supported: true, sourceIds: ['s'] }, { text: 'two', supported: false, sourceIds: [] }], notes: '' },
    { id: 'b', relevance: 0.5, correct: false, refused: null, claims: [{ text: 'three', supported: true, sourceIds: ['s'] }], notes: '' },
    { id: 'c', relevance: 0, correct: false, refused: null, claims: [], notes: '' },
    { id: 'n', relevance: null, correct: null, refused: true, claims: [], notes: '' },
    { id: 'outage', relevance: null, correct: null, refused: false, claims: [], notes: '' },
  ];
  return [{ cases, answers }, { judgments }];
}

test('aggregates manual judgments with separate denominators and operational counts', () => {
  const result = evaluate(...fixture());
  assert.deepEqual(result.relevance, { total: 3, sum: 1.5, mean: 0.5, direct: 1, partial: 1, nonAnswer: 1 });
  assert.deepEqual(result.correctness, { correct: 1, total: 3, rate: 1 / 3 });
  assert.deepEqual(result.refusal, { success: 1, total: 2, rate: 0.5 });
  assert.deepEqual(result.faithfulness, { scoredResponses: 2, unscoredPositive: 1, macro: 0.75,
    supportedClaims: 2, totalClaims: 3, micro: 2 / 3 });
  assert.deepEqual(result.citations, { responses: 4, validResponses: 3, invalidResponses: 1,
    totalLinks: 3, linkedToSources: 2, invalidLinks: 1 });
  assert.deepEqual(result.latencyMs, { requests: 5, p50: 30, p95: 50 });
  assert.deepEqual(result.modelCalls, { observed: 1, requestsWithTrace: 1, requestsWithoutTrace: 4 });
  assert.deepEqual(result.degradation, { degraded: 1, healthy: 0, unknown: 4 });
  assert.equal(result.counts.errors, 1);
});

test('rejects missing, duplicated, and foreign runs or judgments', () => {
  for (const collection of ['answers', 'judgments']) {
    for (const mutation of ['missing', 'duplicate', 'foreign']) {
      const [report, reviews] = fixture();
      const rows = collection === 'answers' ? report.answers : reviews.judgments;
      if (mutation === 'missing') rows.pop();
      if (mutation === 'duplicate') rows.push(rows[0]);
      if (mutation === 'foreign') rows[0].id = 'unknown';
      assert.throws(() => evaluate(report, reviews), /cover exactly|Duplicate/);
    }
  }
});

test('rejects malformed reviews, fabricated source support, and outage passes', () => {
  const changes = [
    (report, reviews) => { reviews.judgments[0].claims[0].sourceIds = []; },
    (report, reviews) => { reviews.judgments[0].claims[0].sourceIds = ['missing']; },
    (report, reviews) => { reviews.judgments[0].correct = null; },
    (report, reviews) => { reviews.judgments[3].relevance = 0; },
    (report, reviews) => { reviews.judgments[4].refused = true; },
    (report) => { report.answers[0].response.citations = null; },
    (report) => { report.answers[0].response.status = 'HTTP 503'; },
    (report) => { report.answers[0].elapsedMs = -1; },
    (report, reviews) => { report.answers[0].response.status = 'generation_unavailable'; reviews.judgments[0].claims = []; },
  ];
  for (const change of changes) {
    const [report, reviews] = fixture();
    change(report, reviews);
    assert.throws(() => evaluate(report, reviews));
  }
});

test('empty datasets have null rates and percentiles', () => {
  const result = evaluate({ cases: [], answers: [] }, { judgments: [] });
  assert.equal(result.faithfulness.macro, null);
  assert.equal(result.relevance.mean, null);
  assert.equal(result.latencyMs.p95, null);
});

test('accepts generation unavailable without answer or citations but never as a pass', () => {
  const [report, reviews] = fixture();
  report.answers[0].response = { status: 'generation_unavailable', sources: [{ id: 's', text: 'evidence', url: '/source' }] };
  Object.assign(reviews.judgments[0], { relevance: 0, correct: false, claims: [] });
  assert.equal(evaluate(report, reviews).counts.unavailable, 2);
  for (const change of [
    () => { reviews.judgments[0].relevance = 1; },
    () => { reviews.judgments[0].correct = true; },
    () => { reviews.judgments[0].claims = [{ text: 'claim', supported: false, sourceIds: [] }]; },
    () => { report.answers[0].response.answer = null; },
    () => { report.answers[0].response.citations = null; },
  ]) {
    const [nextReport, nextReviews] = fixture();
    report.answers[0].response = { status: 'generation_unavailable', sources: nextReport.answers[0].response.sources };
    Object.assign(reviews.judgments[0], nextReviews.judgments[0], { relevance: 0, correct: false, claims: [] });
    change();
    assert.throws(() => evaluate(report, reviews));
  }
  report.answers[3].response = { status: 'generation_unavailable', sources: [] };
  reviews.judgments[0] = { ...reviews.judgments[0], relevance: 0, correct: false, claims: [] };
  report.answers[0].response = { status: 'generation_unavailable', sources: [] };
  assert.throws(() => evaluate(report, reviews), /cannot pass/);
  reviews.judgments[3].refused = false;
  assert.equal(evaluate(report, reviews).refusal.success, 0);
});

test('CLI emits JSON and fails on invalid input', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'multiformat-judge-'));
  try {
    const [report, reviews] = fixture();
    const reportPath = join(directory, 'report.json');
    const reviewPath = join(directory, 'reviews.json');
    await writeFile(reportPath, JSON.stringify(report));
    await writeFile(reviewPath, JSON.stringify(reviews));
    const executable = fileURLToPath(new URL('./multiformat-judge.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [executable, reportPath, reviewPath], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).counts.cases, 5);
    const invalid = spawnSync(process.execPath, [executable, reportPath], { encoding: 'utf8' });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Usage:/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
