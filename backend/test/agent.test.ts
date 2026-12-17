import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Source } from '../src/database/knowledge-store.ts';
import { runAgent } from '../src/answers/agent.ts';

const source: Source = { id: 'v2-1', library: 'engineering', title: 'Guide', section: 'E102 v2', text: 'Restart the index' };
const initial = () => ({
  question: 'How do I fix E102?',
  signal: new AbortController().signal,
  authorize: () => true,
  hasScope: () => true,
  search: async () => ({ sources: [source], retrieval: { mode: 'hybrid' as const, degraded: false } }),
  assess: async () => ({ action: 'answer' as const, query: '' }),
  answer: async () => ({ answer: 'Restart the index.', citations: ['1'] }),
});

test('agent searches once more for missing evidence and answers the original question', async () => {
  const options = initial();
  const searches: string[] = [];
  const result = await runAgent({
    ...options,
    search: async (query) => {
      searches.push(query);
      return { ...await options.search(), sources: searches.length === 1 ? [] : [source] };
    },
    assess: async ({ canRewrite, evidence }) => {
      assert.equal(evidence.length, canRewrite ? 0 : 1);
      return canRewrite ? { action: 'rewrite', query: 'E102 index recovery' } : { action: 'answer', query: '' };
    },
    answer: async (question, evidence) => {
      assert.equal(question, options.question);
      assert.deepEqual(evidence.map(({ id }) => id), ['1']);
      return options.answer();
    },
  });
  assert.deepEqual(searches, [options.question, 'E102 index recovery']);
  assert.equal(result.action, 'answered');
  assert.equal(result.modelCalls, 3);
});

test('agent limits rewrites and refuses to drop explicit constraints', async () => {
  const secondRewrite = await runAgent({ ...initial(), assess: async () => ({ action: 'rewrite', query: 'E102 index recovery' }) });
  assert.equal(secondRewrite.searches, 2);
  assert.equal(secondRewrite.action, 'insufficient');
  for (const query of ['E1020 v2 index recovery', 'E102 v3 index recovery']) {
    const result = await runAgent({ ...initial(), question: 'How to fix E102 in v2?', assess: async () => ({ action: 'rewrite', query }) });
    assert.equal(result.searches, 1);
    assert.equal(result.action, 'insufficient');
  }
});

test('agent requests clarification and checks both explicit versions', async () => {
  const clarify = await runAgent({ ...initial(), assess: async () => ({ action: 'clarify', query: '' }) });
  assert.equal(clarify.action, 'clarify');
  assert.equal(clarify.modelCalls, 1);
  const comparison = await runAgent({ ...initial(), question: 'Compare E102 in v1 and v2' });
  assert.equal(comparison.action, 'insufficient');
  assert.equal(comparison.modelCalls, 1);
});

test('agent stops before a second lookup after revocation', async () => {
  let permitted = true;
  const result = await runAgent({ ...initial(), authorize: () => permitted, hasScope: () => permitted,
    assess: async () => {
      permitted = false;
      return { action: 'rewrite', query: 'E102 index recovery' };
    },
  });
  assert.equal(result.searches, 1);
  assert.equal(result.action, 'insufficient');
});
