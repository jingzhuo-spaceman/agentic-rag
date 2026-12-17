import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Source } from '../src/database/knowledge-store.ts';
import { classifyIntent, type RetrievalIntent } from '../src/retrieval/intent.ts';
import { retrieve } from '../src/retrieval/retrieve.ts';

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
