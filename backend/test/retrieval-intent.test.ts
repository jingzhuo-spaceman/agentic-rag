import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Source } from '../src/database/knowledge-store.ts';
import { classifyIntent, type RetrievalIntent } from '../src/retrieval/intent.ts';
import { compareReranking, retrieve, type RerankStatus } from '../src/retrieval/retrieve.ts';

test('classifies the original request with exact codes and comparison taking precedence', () => {
  for (const [question, intent] of [
    ['Ｅ１０２在 v1 和 v2 有什么区别？', 'exact'], ['What is E102?', 'exact'],
    ['如何查版本 2.3 的配置？', 'exact'], ['请比较 v1 和 v2 的发布流程', 'comparison'],
    ['年假和病假分别怎么请？', 'comparison'], ['Compare v1 vs v2', 'comparison'],
    ['为什么发布前要做回退演练？', 'semantic'], ['How does the vector index work?', 'semantic'],
    ['怎么预约 2 楼的会议室？', 'balanced'], ['这条提示比较重要，在哪查看？', 'balanced'],
  ] as const) assert.equal(classifyIntent(question), intent, question);
});

const source = (id: string, library = 'engineering'): Source => ({ id, library, title: id, section: 'Manual', text: id });
const keywordFirst = source('keyword-first');
const vectorFirst = source('vector-first');
const request = { username: 'member', query: 'recovery guide', library: 'engineering', mode: 'hybrid' as const };

function fixture() {
  const keywordLimits: (number | undefined)[] = [];
  const vectorLimits: (number | undefined)[] = [];
  const documents = [keywordFirst, vectorFirst, source('vector-only'), source('other-library', 'general')];
  const store: Parameters<typeof retrieve>[0] = {
    async search(_username, _query, _library, limit) { keywordLimits.push(limit); return [keywordFirst, vectorFirst]; },
    vectorScope: async () => [{ library: 'engineering', version: 'v2' }],
    sources: async (_username, ids) => ids.flatMap((id) => documents.filter((item) => item.id === id)),
  };
  const vectors: NonNullable<Parameters<typeof retrieve>[2]> = {
    async query(_question, _scope, _signal, limit) {
      vectorLimits.push(limit);
      return ['vector-first', 'keyword-first', 'vector-only', 'other-library', 'not-authorized'];
    },
  };
  return { store, vectors, keywordLimits, vectorLimits };
}

test('hybrid weights flip opposing ranks and profiles set both candidate budgets', async () => {
  const ids: string[][] = [];
  const { store, vectors, keywordLimits, vectorLimits } = fixture();
  for (const intent of [undefined, 'balanced', 'exact', 'semantic', 'comparison'] satisfies (RetrievalIntent | undefined)[]) {
    const result = await retrieve(store, { ...request, intent }, vectors);
    assert.deepEqual(result.retrieval, { mode: 'hybrid', degraded: false });
    ids.push(result.sources.map(({ id }) => id));
  }
  assert.deepEqual(ids.map(([first]) => first), ['keyword-first', 'keyword-first', 'keyword-first', 'vector-first', 'keyword-first']);
  assert.deepEqual(ids[0], ids[1]);
  assert.ok(ids.every((list) => list.length === 3 && list.includes('vector-only')));
  assert.deepEqual(keywordLimits, [15, 15, 15, 12, 20]);
  assert.deepEqual(vectorLimits, [15, 15, 10, 20, 20]);
});

test('fault codes still require keyword corroboration and vector failure falls back to keywords', async () => {
  const { store, vectors, keywordLimits, vectorLimits } = fixture();
  const exact = await retrieve(store, { ...request, query: 'E102', intent: 'exact' }, vectors);
  assert.deepEqual(exact.sources, [keywordFirst, vectorFirst]);
  assert.deepEqual(await retrieve(store, { ...request, intent: 'semantic' }, {
    query: async () => { throw new Error('Chroma unavailable'); },
  }), { sources: [keywordFirst, vectorFirst], retrieval: { mode: 'keyword', degraded: true } });
  const keyword = await retrieve(store, { ...request, mode: 'keyword', intent: 'semantic' }, vectors);
  assert.deepEqual(keyword.sources, [keywordFirst, vectorFirst]);
  assert.deepEqual(keyword.retrieval, { mode: 'keyword', degraded: false });
  const vector = await retrieve(store, { ...request, mode: 'vector', intent: 'semantic' }, vectors);
  assert.deepEqual(vector.sources.map(({ id }) => id), ['vector-first', 'keyword-first', 'vector-only']);
  assert.deepEqual(keywordLimits, [15, 15, 15]);
  assert.deepEqual(vectorLimits, [10, 15]);
});

test('rerank comparison and production both use the same scoped top-20 before returning five', async () => {
  const { store, vectors } = fixture();
  const documents = Array.from({ length: 24 }, (_, i) => source(`chunk-${i}`));
  let searches = 0;
  store.search = async () => documents.slice(0, 15);
  vectors.query = async () => {
    searches++;
    return ['unauthorized', 'other-library', ...documents.slice(15).map(({ id }) => id)];
  };
  store.sources = async (_username, ids) => ids.flatMap((id) =>
    [...documents, source('other-library', 'general')].filter((item) => item.id === id));
  const actual = { ...request, intent: 'balanced' as const };
  const statuses: RerankStatus[] = [];
  const pools: Source[][] = [];
  const reranker = async (query: string, candidates: readonly Source[]) => {
    assert.equal(query, actual.query);
    pools.push([...candidates]);
    return candidates.map((_, index) => index).reverse();
  };
  const comparison = await compareReranking(store, actual, vectors, reranker);
  assert.equal(searches, 1);
  assert.equal(comparison.candidates.length, 20);
  assert.ok(comparison.candidates.every(({ id, library }) => id !== 'unauthorized' && library === 'engineering'));
  assert.deepEqual(comparison.baseline, comparison.candidates.slice(0, 5));
  assert.deepEqual(comparison.treatment, comparison.candidates.slice(-5).reverse());
  assert.equal(comparison.rerankStatus, 'applied');
  assert.ok(comparison.treatmentMs >= comparison.baselineMs);
  assert.deepEqual(await retrieve(store, { ...actual, onRerank: (status) => statuses.push(status) }, vectors, reranker), {
    sources: comparison.treatment, retrieval: { mode: 'hybrid', degraded: false },
  });
  assert.deepEqual(pools, [comparison.candidates, comparison.candidates]);
  assert.deepEqual(statuses, ['applied']);
});

test('rerank preserves exact-code filtering and keeps RRF on invalid/unavailable ranking', async () => {
  const { store, vectors } = fixture();
  const exact = { ...request, query: 'E102', intent: 'exact' as const };
  const baseline = await retrieve(store, exact, vectors);
  const statuses: RerankStatus[] = [];
  const tracked = { ...exact, onRerank: (status: RerankStatus) => statuses.push(status) };
  for (const reranker of [async () => [0, 0], async () => { throw new Error('provider unavailable'); }]) {
    assert.deepEqual(await retrieve(store, tracked, vectors, reranker), baseline);
  }
  const reranked = await retrieve(store, tracked, vectors, async (_query, candidates) => {
    assert.deepEqual(candidates, [keywordFirst, vectorFirst]);
    return [1, 0];
  });
  assert.deepEqual(reranked.sources, [vectorFirst, keywordFirst]);
  let calls = 0;
  const reranker = async () => { calls++; return []; };
  await retrieve(store, { ...tracked, mode: 'keyword' }, vectors, reranker);
  await retrieve(store, { ...tracked, mode: 'vector' }, vectors, reranker);
  const degraded = await retrieve(store, tracked, undefined, reranker);
  assert.deepEqual(degraded.retrieval, { mode: 'keyword', degraded: true });
  assert.equal(calls, 0);
  assert.deepEqual(statuses, ['fallback', 'fallback', 'applied', 'skipped']);
});

test('rerank propagates caller cancellation instead of returning a fallback', async () => {
  const { store, vectors } = fixture();
  const controller = new AbortController();
  const cancelled = new Error('client disconnected');
  await assert.rejects(retrieve(store, { ...request, signal: controller.signal }, vectors, async () => {
    controller.abort(cancelled);
    return new Promise<readonly number[]>(() => {});
  }), cancelled);
});

test('rerank deadline returns the original RRF ranking without degrading retrieval', async () => {
  const { store, vectors } = fixture();
  const outcomes: unknown[] = [];
  const original = await retrieve(store, request, vectors);
  let timeout = false;
  const result = await retrieve(store, { ...request, onRerank: (status, reason) => outcomes.push({ status, reason }) }, vectors,
    async (_query, _sources, signal) => {
      signal.addEventListener('abort', () => { timeout = signal.reason.name === 'TimeoutError'; }, { once: true });
      return new Promise<readonly number[]>(() => {});
    });
  assert.equal(timeout, true);
  assert.deepEqual(outcomes, [{ status: 'fallback', reason: 'timeout' }]);
  assert.deepEqual(result, original);
});
