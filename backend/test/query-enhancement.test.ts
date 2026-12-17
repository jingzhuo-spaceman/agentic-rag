import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAgent } from '../src/answers/agent.ts';
import type { Source } from '../src/database/knowledge-store.ts';

const question = 'Where do I put a reimbursement request?';
const rewrite = {
  action: 'rewrite' as const,
  query: 'reimbursement submission portal',
  stepBackQuery: 'How does the reimbursement policy define expense submission?',
  hydeDocument: 'The expense reimbursement handbook describes submitting a claim through the employee portal.',
};
const source = (id: string): Source => ({ id, library: 'general', title: 'Handbook', section: id, text: `Real source ${id}.` });
const hybrid = (...sources: Source[]) => ({ sources, retrieval: { mode: 'hybrid' as const, degraded: false } });
const options = () => ({
  question, signal: new AbortController().signal, queryEnhancement: true,
  authorize: () => true, hasScope: () => true,
});

test('the first pass exits without enhancements on answers and clarifications', async () => {
  for (const decision of [{ action: 'answer' as const, answer: 'Use the portal.', citations: ['1'] }, { action: 'clarify' as const }]) {
    const result = await runAgent({
      ...options(), search: async () => hybrid(source('initial')), decide: async () => decision,
    });
    assert.equal(result.action, decision.action === 'answer' ? 'answered' : 'clarify');
    assert.equal(result.searches, 1);
    assert.equal(result.modelCalls, 1);
  }
});

test('one retry can use both hints, reserves direct evidence, and only supplies actual sources', async () => {
  const lookups: { query: string; vectorInput?: string }[] = [];
  const first = source('initial');
  const direct = source('rewrite');
  const semantic = source('semantic');
  const policy = source('policy');
  const revoked = source('revoked');
  let actualEvidence: string[] = [];
  const result = await runAgent({
    ...options(), authorize: ({ id }) => id !== revoked.id,
    search: async (query, _signal, _intent, vectorInput) => {
      lookups.push({ query, vectorInput });
      if (vectorInput) return { sources: [revoked, semantic], retrieval: { mode: 'vector', degraded: false } };
      if (query === rewrite.stepBackQuery) return hybrid(semantic, policy);
      return query === question ? hybrid(first) : hybrid(direct);
    },
    decide: async (input) => {
      if (input.canRewrite) return rewrite;
      assert.equal(input.question, question);
      assert.equal(input.queryEnhancement, undefined);
      actualEvidence = input.evidence.map(({ text }) => text);
      return { action: 'answer', answer: 'Use the portal.', citations: ['3'] };
    },
  });
  assert.equal(lookups.length, 4);
  assert.deepEqual(lookups, [
    { query: question, vectorInput: undefined }, { query: rewrite.query, vectorInput: undefined },
    { query: rewrite.stepBackQuery, vectorInput: undefined }, { query: question, vectorInput: rewrite.hydeDocument },
  ]);
  assert.equal(result.searches, 2);
  assert.equal(result.modelCalls, 2);
  assert.equal(result.action, 'answered');
  assert.deepEqual(result.sources, [direct, first, semantic, policy]);
  assert.deepEqual(actualEvidence, [direct, first, semantic, policy].map(({ section, text }) => `${section}\n${text}`));
});

test('disabled and constrained requests use only the validated rewrite', async () => {
  for (const { original, query, enabled, expected } of [
    { original: question, query: rewrite.query, enabled: false, expected: 2 },
    { original: 'How to fix E102?', query: 'E102 index recovery', enabled: true, expected: 2 },
    { original: 'How to restore on v2?', query: 'v2 restore process', enabled: true, expected: 2 },
    { original: 'How to fix E102 in v2?', query: 'index recovery', enabled: true, expected: 1 },
  ]) {
    const calls: string[] = [];
    const result = await runAgent({
      ...options(), question: original, queryEnhancement: enabled,
      search: async (text) => { calls.push(text); return hybrid(); },
      decide: async (input) => {
        assert.equal(input.queryEnhancement, undefined);
        return { ...rewrite, query };
      },
    });
    assert.equal(result.action, 'insufficient');
    assert.equal(result.searches, expected);
    assert.equal(result.modelCalls, expected);
    assert.deepEqual(calls, expected === 2 ? [original, query] : [original]);
  }
});

test('a novel auxiliary result can reach the final five even with full direct rankings', async () => {
  const original = Array.from({ length: 5 }, (_, index) => source(`original-${index}`));
  const rewritten = Array.from({ length: 5 }, (_, index) => source(`rewrite-${index}`));
  const novel = source('novel');
  const result = await runAgent({
    ...options(),
    search: async (query, _signal, _intent, vectorInput) => {
      if (vectorInput) return hybrid();
      if (query === rewrite.stepBackQuery) return hybrid(novel);
      return hybrid(...(query === question ? original : rewritten));
    },
    decide: async ({ canRewrite }) => canRewrite ? rewrite : { action: 'insufficient' },
  });
  assert.equal(result.sources.length, 5);
  assert.deepEqual(result.sources.slice(0, 2), [rewritten[0], original[0]]);
  assert.deepEqual(result.sources.at(-1), novel);
});

test('the decision after an enhanced rewrite cannot schedule a third search pass', async () => {
  const result = await runAgent({
    ...options(), search: async () => hybrid(),
    decide: async ({ canRewrite }) => canRewrite ? rewrite : {
      action: 'search', requests: [{ taskId: 'expense', target: 'reimbursement', query: 'reimbursement another lookup' }],
    },
  });
  assert.equal(result.action, 'insufficient');
  assert.equal(result.searches, 2);
  assert.equal(result.modelCalls, 2);
});

test('duplicate, oversized, and malformed hints do not interfere with a valid rewrite', async () => {
  for (const hints of [
    { stepBackQuery: 'REIMBURSEMENT   SUBMISSION PORTAL', hydeDocument: question },
    { stepBackQuery: 'x'.repeat(501), hydeDocument: 'x'.repeat(801) },
    { stepBackQuery: 42 as unknown as string, hydeDocument: ' ' },
    { stepBackQuery: 'How did policy v9 change reimbursement?', hydeDocument: 'Fix E999 first.' },
  ]) {
    const calls: string[] = [];
    const result = await runAgent({
      ...options(),
      search: async (text) => { calls.push(text); return hybrid(source(text)); },
      decide: async ({ canRewrite }) => canRewrite ? { ...rewrite, ...hints } : { action: 'insufficient' },
    });
    assert.equal(result.action, 'insufficient');
    assert.deepEqual(calls, [question, rewrite.query]);
  }
});

test('keyword-only and degraded retrieval still use Step-Back but not HyDE', async () => {
  for (const degraded of [false, true]) {
    const calls: string[] = [];
    const result = await runAgent({
      ...options(),
      search: async (query, _signal, _intent, vectorInput) => {
        assert.equal(vectorInput, undefined);
        calls.push(query);
        return { sources: [source(query)], retrieval: { mode: 'keyword', degraded } };
      },
      decide: async ({ canRewrite, queryEnhancement }) => {
        if (!canRewrite) return { action: 'insufficient' };
        assert.deepEqual(queryEnhancement, { hyde: false });
        return rewrite;
      },
    });
    assert.equal(result.action, 'insufficient');
    assert.deepEqual(calls, [question, rewrite.query, rewrite.stepBackQuery]);
    assert.deepEqual(result.retrieval, { mode: 'keyword', degraded });
  }
});

test('a failing branch and a timed-out branch leave direct evidence usable', { timeout: 6000 }, async () => {
  let optionalSignal: AbortSignal | undefined;
  const result = await runAgent({
    ...options(),
    search: async (query, signal, _intent, vectorInput) => {
      if (vectorInput) {
        optionalSignal = signal;
        return new Promise(() => {});
      }
      if (query === rewrite.stepBackQuery) throw new Error('Optional search failed');
      return hybrid(source(query));
    },
    decide: async ({ canRewrite }) => canRewrite ? rewrite : { action: 'answer', answer: 'Use the portal.', citations: ['1'] },
  });
  assert.equal(optionalSignal?.aborted, true);
  assert.equal(result.action, 'answered');
  assert.deepEqual(result.sources.map(({ id }) => id), [rewrite.query, question]);
});

test('request cancellation aborts both optional searches and prevents a second decision', async () => {
  const controller = new AbortController();
  const signals: AbortSignal[] = [];
  let decisions = 0;
  await assert.rejects(runAgent({
    ...options(), signal: controller.signal,
    search: async (query, signal, _intent, vectorInput) => {
      if (query === rewrite.stepBackQuery || vectorInput) {
        signals.push(signal);
        if (signals.length === 2) controller.abort();
        return new Promise(() => {});
      }
      return hybrid();
    },
    decide: async () => { decisions++; return rewrite; },
  }), { name: 'AbortError' });
  assert.equal(signals.length, 2);
  assert.ok(signals.every(({ aborted }) => aborted));
  assert.equal(decisions, 1);
});
