import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateRerank, summarizeRerank } from './rerank-ab.mjs';

const documents = { a: { title: 'Alpha' }, b: { title: 'Beta' } };
const source = (id, title, text) => ({ id, title, text, section: '', library: 'general' });
const alpha = source('a', 'Alpha', 'alpha evidence');
const beta = source('b', 'Beta', 'beta evidence');
const noise = Array.from({ length: 19 }, (_, index) => source(`n${index}`, 'Noise', 'other'));
const expected = [{ document: 'a', anchors: ['alpha'] }, { document: 'b', anchors: ['beta'] }];
const cases = [
  { id: 'paired', expected }, { id: 'fallback', expected }, { id: 'negative', expected: [] }, { id: 'error', expected },
];
const options = { username: 'user', library: 'general' };

test('scores paired evidence groups and keeps errors, fallback and negative cases visible', async () => {
  const calls = [];
  const runtime = { async compareReranking(username, question, library, signal) {
    calls.push({ username, question, library, signal });
    if (calls.length === 4) throw new Error('provider failed');
    const candidates = [noise[0], alpha, ...noise.slice(1, 18), beta];
    const baseline = candidates.slice(0, 5);
    return { intent: calls.length === 2 ? 'comparison' : 'exact', retrieval: { mode: 'hybrid', degraded: calls.length === 2 },
      candidates, baseline, treatment: calls.length === 2 ? baseline : [beta, alpha, ...noise.slice(0, 3)],
      rerankStatus: calls.length === 2 ? 'fallback' : 'applied', baselineMs: calls.length, treatmentMs: calls.length * 2 };
  } };
  const rows = await evaluateRerank(runtime, cases, documents, options);
  assert.equal(calls.length, cases.length);
  assert.ok(calls.every(({ signal }) => signal instanceof AbortSignal));
  assert.equal(rows[0].candidateScore.recall, 1);
  assert.equal(rows[0].baselineScore.mrr, 0.5);
  assert.equal(rows[0].treatmentScore.mrr, 1);
  const report = summarizeRerank(rows);
  assert.equal(report.overall.requested, 4);
  assert.equal(report.overall.errors, 1);
  assert.deepEqual(report.overall.statuses, { applied: 2, fallback: 1, skipped: 0 });
  assert.equal(report.overall.all.pairs, 3);
  assert.equal(report.overall.all.positive, 2);
  assert.equal(report.overall.all.baseline.p95Ms, 3);
  assert.equal(report.overall.all.treatment.p95Ms, 6);
  assert.equal(report.overall.all.baseline.negativeNonempty, 1);
  assert.equal(report.overall.healthy.pairs, 2);
  assert.equal(report.overall.healthyApplied.pairs, 2);
  assert.equal(report.byIntent.comparison.all.pairs, 1);
  assert.equal(report.unclassifiedErrors, 1);
});

test('rejects malformed responses without dropping their case', async () => {
  const rows = await evaluateRerank({ compareReranking: async () => ({}) }, [cases[0]], documents, options);
  assert.match(rows[0].error, /Invalid rerank comparison/);
  assert.equal(summarizeRerank(rows).overall.errors, 1);
  await assert.rejects(evaluateRerank({}, cases, documents, options), /unavailable/);
});

test('checks candidate bounds, arm pairing, and skipped behavior', async () => {
  const valid = { intent: 'balanced', retrieval: { mode: 'hybrid', degraded: false },
    candidates: [alpha], baseline: [alpha], treatment: [alpha], rerankStatus: 'skipped', baselineMs: 1, treatmentMs: 1 };
  const run = (result) => evaluateRerank({ compareReranking: async () => result }, [cases[0]], documents, options);
  assert.equal((await run(valid))[0].rerankStatus, 'skipped');
  for (const result of [
    { ...valid, candidates: [alpha, ...noise, beta] },
    { ...valid, baseline: [] },
    { ...valid, treatment: [beta] },
    { ...valid, rerankStatus: 'applied' },
    { ...valid, candidates: [alpha, beta], baseline: [alpha, beta], treatment: [beta, alpha], rerankStatus: 'fallback' },
  ]) assert.match((await run(result))[0].error, /pairing or status/);
});
