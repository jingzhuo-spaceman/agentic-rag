import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasAnchors, scoreSearch, summarizeSearch } from './multiformat-metrics.mjs';

const documents = { word: { title: 'Annual Report' }, excel: { title: 'Budget.xlsx' } };
const expected = [{ document: 'word', anchors: ['revenue', '12.5'] },
  { document: 'excel', anchors: ['total', '42'] }];
const source = (id, title, text) => ({ id, title, text, section: '', library: 'test' });

test('matches unicode, case, OCR punctuation and whitespace while preserving decimal values', () => {
  assert.equal(hasAnchors('ＲＥＶＥＮＵＥ：  12.5\n million', ['revenue', '12.5 million']), true);
  assert.equal(hasAnchors('Revenue, total: 12.5.', ['revenue total', '12.5']), true);
  assert.equal(hasAnchors('Revenue: 125 million', ['12.5']), false);
  assert.equal(hasAnchors('Revenue: 12.50 million', ['12.5']), false);
  assert.equal(hasAnchors('Revenue: 112.5 million', ['12.5']), false);
  assert.throws(() => hasAnchors('anything', []), /anchors/i);
});

test('scores groups only when all anchors occur in one chunk of the correct document', () => {
  const sources = [source('wrong', 'Other', 'Revenue 12.5 total 42'),
    source('split1', 'Annual Report', 'Revenue'), source('split2', 'Annual Report', '12.5'),
    source('word', 'Annual Report', 'Revenue: 12.5'), source('duplicate', 'Annual Report', 'Revenue 12.5'),
    source('excel', 'Budget.xlsx', 'Total 42')];
  assert.deepEqual(scoreSearch(sources, expected, documents), { answerable: true, hit: 1, mrr: 1 / 4,
    recallAt1: 0, recallAt3: 0, recallAt5: 0.5, ranks: [4, 6] });
  assert.deepEqual(scoreSearch(sources.slice(0, 3), expected, documents).ranks, [null, null]);
});

test('empty results retain zero metrics; no evidence groups are not answerable', () => {
  assert.deepEqual(scoreSearch([], expected, documents), { answerable: true, hit: 0, mrr: 0,
    recallAt1: 0, recallAt3: 0, recallAt5: 0, ranks: [null, null] });
  assert.deepEqual(scoreSearch([], [], documents), { answerable: false, hit: null, mrr: null,
    recallAt1: null, recallAt3: null, recallAt5: null, ranks: [] });
  assert.throws(() => scoreSearch([], [{ document: 'missing', anchors: ['x'] }], documents), /title/i);
});

test('summaries include misses, exclude unanswerable rows, and use nearest-rank latencies', () => {
  const hit = scoreSearch([source('word', 'Annual Report', 'Revenue 12.5')], expected, documents);
  const miss = scoreSearch([], expected, documents);
  const unanswerable = scoreSearch([], [], documents);
  assert.deepEqual(summarizeSearch([{ score: hit, elapsedMs: 10 }, { score: miss, elapsedMs: 30 },
    { score: unanswerable, elapsedMs: 20 }, { score: null, elapsedMs: 40 }]), {
    coverage: { rows: 4, scored: 3, answerable: 2, matched: 1 }, hit: 0.5, mrr: 0.5,
    recallAt1: 0.25, recallAt3: 0.25, recallAt5: 0.25, p50Ms: 20, p95Ms: 40 });
  assert.deepEqual(summarizeSearch([]), { coverage: { rows: 0, scored: 0, answerable: 0, matched: 0 },
    hit: null, mrr: null, recallAt1: null, recallAt3: null, recallAt5: null, p50Ms: null, p95Ms: null });
});
