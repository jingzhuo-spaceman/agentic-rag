import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreRanking, scoreReport } from './multiformat-ranking.mjs';

const chunks = new Map([
  ['a', { document: 'a', text: 'alpha evidence' }],
  ['a2', { document: 'a', text: 'alpha evidence again' }],
  ['wrong', { document: 'a', text: 'missing anchor' }],
  ['b', { document: 'b', text: 'beta evidence' }],
  ['noise', { document: 'noise', text: 'alpha beta evidence' }],
]);
const gold = [{ document: 'a', anchors: ['alpha'] }, { document: 'b', anchors: ['beta'] }];
const sources = (...ids) => ids.map((id) => ({ id }));

test('scores unique evidence at its original ranks with fixed k denominators', () => {
  const result = scoreRanking(sources('noise', 'a', 'a2', 'b'), gold, chunks);
  assert.equal(result.precisionAt1, 0);
  assert.equal(result.precisionAt3, 1 / 3);
  assert.equal(result.recallAt3, 1 / 2);
  assert.equal(result.f1At3, 2 / 5);
  assert.equal(result.precisionAt5, 2 / 5);
  assert.equal(result.recallAt5, 1);
  assert.equal(result.mrrAt5, 1 / 2);
  assert.equal(result.mapAt5, (1 / 2 + 2 / 4) / 2);
  assert.equal(scoreRanking(sources('wrong', 'a'), gold, chunks).mrrAt5, 1 / 2);
  assert.equal(scoreRanking([], gold, chunks).mapAt5, 0);
  assert.throws(() => scoreRanking(sources('unknown'), gold, chunks), /Unknown source ID/);
  assert.throws(() => scoreRanking([], [...gold, gold[0]], chunks), /Multiple gold groups/);
});

test('AP denominator caps the total gold count at five', () => {
  const many = Array.from({ length: 6 }, (_, index) => ({ document: `d${index}`, anchors: ['yes'] }));
  const index = new Map(many.map(({ document }) => [document, { document, text: 'yes' }]));
  assert.equal(scoreRanking(sources(...many.map(({ document }) => document)), many, index).mapAt5, 1);
});

test('separates healthy, fallback, failed and negative coverage', () => {
  const report = {
    uploads: [{ key: 'a', preview: [{ id: 'a', text: 'alpha' }] }],
    cases: [{ id: 'hit', expected: [gold[0]] }, { id: 'miss', expected: [gold[0]] },
      { id: 'negative', expected: [] }, { id: 'failed', expected: [gold[0]] }],
    rows: [
      { id: 'hit', requestedMode: 'hybrid', health: 'available', retrieval: { mode: 'hybrid', degraded: false }, sources: sources('a') },
      { id: 'miss', requestedMode: 'hybrid', health: 'degraded', retrieval: { mode: 'keyword', degraded: true }, sources: [] },
      { id: 'negative', requestedMode: 'hybrid', health: 'available', retrieval: { mode: 'hybrid', degraded: false }, sources: sources('a') },
      { id: 'failed', requestedMode: 'hybrid', health: 'error' },
    ],
  };
  const mode = scoreReport(report).modes.hybrid;
  assert.equal(mode.coverage.positiveRequested, 3);
  assert.equal(mode.coverage.positiveHealthy, 1);
  assert.equal(mode.healthy.positive.matched, 1);
  assert.equal(mode.healthy.negative.nonempty, 1);
  assert.equal(mode.allResponses.positive.scored, 2);
  assert.equal(mode.allResponses.positive.matched, 1);
  assert.equal(mode.allResponses.positive.precisionAt1, 1 / 2);
  assert.equal(mode.allResponses.negative.nonempty, 1);
  assert.equal(mode.otherResponses.positive.scored, 1);
  assert.equal(mode.otherResponses.positive.matched, 0);
  assert.equal(mode.coverage.health.error, 1);
});

