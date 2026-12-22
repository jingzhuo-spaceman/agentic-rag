import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Source } from '../src/database/knowledge-store.ts';
import { runAgent } from '../src/answers/agent.ts';
import type { RetrievalIntent } from '../src/retrieval/intent.ts';

const source: Source = { id: 'v2-1', library: 'engineering', title: 'Guide', section: 'E102 v2', text: 'Restart the index' };
const initial = () => ({
  question: 'How do I fix E102?',
  signal: new AbortController().signal,
  authorize: () => true,
  hasScope: () => true,
  search: async () => ({ sources: [source], retrieval: { mode: 'hybrid' as const, degraded: false } }),
  decide: async () => ({ action: 'answer' as const, answer: 'Restart the index.', citations: ['1'] }),
});

test('LangGraph custom stream emits verified text only and keeps final state', async () => {
  const options = initial();
  const text = '检查索引状态。\n'.repeat(25) + '恢复完成。';
  let chunks = '';
  const result = await runAgent({
    ...options,
    decide: async () => ({ ...await options.decide(), answer: text }),
    onAnswerDelta: async (delta, sources) => { assert.deepEqual(sources, [source]); chunks += delta; return true; },
  });
  assert.equal(chunks, text);
  assert.equal(result.action, 'answered');
  assert.equal(result.answer?.answer, text);

  let emitted = false;
  const unverified = await runAgent({
    ...options,
    decide: async () => ({ ...await options.decide(), citations: ['unknown'] }),
    onAnswerDelta: async () => { emitted = true; return true; },
  });
  assert.equal(unverified.action, 'insufficient');
  assert.equal(emitted, false);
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
    decide: async ({ question, canRewrite, evidence }) => {
      assert.equal(question, options.question);
      assert.equal(evidence.length, canRewrite ? 0 : 1);
      if (canRewrite) return { action: 'rewrite', query: 'E102 index recovery' };
      assert.deepEqual(evidence.map(({ id }) => id), ['1']);
      return options.decide();
    },
  });
  assert.deepEqual(searches, [options.question, 'E102 index recovery']);
  assert.equal(result.action, 'answered');
  assert.equal(result.modelCalls, 2);
});

test('agent limits rewrites and refuses to drop explicit constraints', async () => {
  const secondRewrite = await runAgent({ ...initial(), decide: async () => ({ action: 'rewrite', query: 'E102 index recovery' }) });
  assert.equal(secondRewrite.searches, 2);
  assert.equal(secondRewrite.action, 'insufficient');
  for (const query of ['E1020 v2 index recovery', 'E102 v3 index recovery']) {
    const result = await runAgent({ ...initial(), question: 'How to fix E102 in v2?', decide: async () => ({ action: 'rewrite', query }) });
    assert.equal(result.searches, 1);
    assert.equal(result.action, 'insufficient');
  }
});

test('both searches use the original intent without adding model calls', async () => {
  const calls: { query: string; intent?: RetrievalIntent }[] = [];
  const result = await runAgent({
    ...initial(),
    question: '为什么索引会出现故障？',
    intentRouting: true,
    captureFirstSearch: true,
    search: async (query, _signal, intent) => {
      calls.push({ query, intent });
      return { ...await initial().search(), sources: calls.length === 1 ? [] : [source] };
    },
    decide: async ({ canRewrite }) => canRewrite ? { action: 'rewrite', query: '索引 E102 排障' } : initial().decide(),
  });
  assert.deepEqual(calls, [
    { query: '为什么索引会出现故障？', intent: 'semantic' }, { query: '索引 E102 排障', intent: 'semantic' },
  ]);
  assert.equal(result.intent, 'semantic');
  assert.equal(result.action, 'answered');
  assert.equal(result.modelCalls, 2);
  assert.deepEqual(result.firstSearch?.sources, []);
  assert.deepEqual(result.sources, [source]);
});

test('model failure preserves the search and its intent for diagnostics', async () => {
  const result = await runAgent({ ...initial(), intentRouting: true, captureFirstSearch: true,
    decide: async () => { throw new Error('Model unavailable'); },
  });
  assert.equal(result.action, 'unavailable');
  assert.equal(result.intent, 'exact');
  assert.deepEqual(result.firstSearch?.sources, [source]);
});

test('agent requests clarification and checks both explicit versions', async () => {
  const clarify = await runAgent({ ...initial(), decide: async () => ({ action: 'clarify' }) });
  assert.equal(clarify.action, 'clarify');
  assert.equal(clarify.modelCalls, 1);
  const comparison = await runAgent({ ...initial(), question: 'Compare E102 in v1 and v2' });
  assert.equal(comparison.action, 'insufficient');
  assert.equal(comparison.modelCalls, 1);
});

test('agent stops before a second lookup after revocation', async () => {
  let permitted = true;
  const result = await runAgent({ ...initial(), authorize: () => permitted, hasScope: () => permitted,
    decide: async () => {
      permitted = false;
      return { action: 'rewrite', query: 'E102 index recovery' };
    },
  });
  assert.equal(result.searches, 1);
  assert.equal(result.action, 'insufficient');
});

test('agent answers a broad leave question from scoped evidence in one decision', async () => {
  const leaveSource: Source = { id: 'leave-1', library: 'hr', title: 'Leave policy', section: 'Annual leave', text: 'Submit annual leave in the HR system.' };
  const searches: string[] = [];
  const result = await runAgent({
    ...initial(),
    question: '怎么请假？',
    search: async (query) => {
      searches.push(query);
      return { sources: [leaveSource], retrieval: { mode: 'hybrid' as const, degraded: false } };
    },
    decide: async ({ question, evidence, canRewrite }) => {
      assert.equal(question, '怎么请假？');
      assert.equal(canRewrite, true);
      assert.deepEqual(evidence, [{ id: '1', text: 'Annual leave\nSubmit annual leave in the HR system.' }]);
      return { action: 'answer', answer: '年假可以在 HR 系统中提交。', citations: ['1'] };
    },
  });
  assert.deepEqual(searches, ['怎么请假？']);
  assert.equal(result.action, 'answered');
  assert.equal(result.searches, 1);
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(result.answer, { answer: '年假可以在 HR 系统中提交。', citations: ['1'] });
});

test('agent does not answer an explicit two-type leave question with incomplete evidence', async () => {
  const leaveSource: Source = { id: 'leave-1', library: 'hr', title: 'Leave policy', section: 'Annual leave', text: 'Submit annual leave in the HR system.' };
  const searches: string[] = [];
  const question = '年假和病假分别怎么请？';
  const result = await runAgent({
    ...initial(),
    question,
    search: async (query) => {
      searches.push(query);
      return { sources: [leaveSource], retrieval: { mode: 'hybrid' as const, degraded: false } };
    },
    decide: async ({ question: original, evidence, canRewrite }) => {
      assert.equal(original, question);
      assert.deepEqual(evidence.map(({ text }) => text), ['Annual leave\nSubmit annual leave in the HR system.']);
      return canRewrite ? { action: 'rewrite', query: '年假 病假 请假流程' } : { action: 'insufficient' };
    },
  });
  assert.deepEqual(searches, [question, '年假 病假 请假流程']);
  assert.equal(result.action, 'insufficient');
  assert.equal(result.searches, 2);
  assert.equal(result.modelCalls, 2);
  assert.equal(result.answer, undefined);
});
