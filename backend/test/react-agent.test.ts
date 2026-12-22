import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MemorySaver } from '@langchain/langgraph';
import { createAgent, runAgent } from '../src/answers/agent.ts';
import { postgresConversations } from '../src/answers/conversations.ts';
import type { Source } from '../src/database/knowledge-store.ts';
import { createPool } from '../src/database/postgres.ts';
import type { SearchRequest } from '../src/integrations/models.ts';

const source = (version: number): Source => ({ id: `source-${version}`, library: 'engineering',
  title: `Manual v${version}`, section: `E102 v${version}`, text: `E102 v${version} recovery, source body ${version}.` });
const searchResult = (...sources: Source[]) => ({ sources, retrieval: { mode: 'keyword' as const, degraded: false } });
const options = () => ({ signal: new AbortController().signal, hasScope: async () => true, authorize: async () => true });

test('ReAct searches each version and only accepts citations linked to the right task', async () => {
  for (const outcome of ['complete', 'missing', 'mismatched'] as const) {
    const queries: string[] = [];
    const result = await runAgent({ ...options(), question: 'E102 在 v1 和 v2 的恢复步骤分别是什么？',
      search: async (query) => {
        queries.push(query);
        if (query === 'E102 v1 恢复') return searchResult(source(1));
        if (query === 'E102 v2 恢复' && outcome !== 'missing') return searchResult(source(2));
        return searchResult();
      },
      decide: async ({ tasks, evidence, canRewrite }) => {
        assert.deepEqual(tasks?.map(({ target }) => target), ['v1', 'v2']);
        if (canRewrite) return { action: 'search', requests: tasks!.map(({ id, target }) => ({ taskId: id, query: `E102 ${target} 恢复` })) };
        assert.equal(evidence.length, outcome === 'missing' ? 1 : 2);
        const coverage = tasks!.map(({ id, evidenceIds }, i) => ({ taskId: id,
          sourceIds: outcome === 'mismatched' ? tasks![1 - i].evidenceIds : evidenceIds }));
        return { action: 'answer', answer: 'The two versions differ.', citations: evidence.map(({ id }) => id), coverage };
      },
    });
    assert.deepEqual(queries.slice(1), ['E102 v1 恢复', 'E102 v2 恢复']);
    assert.equal(result.modelCalls, 2);
    assert.equal(result.action, outcome === 'complete' ? 'answered' : 'insufficient');
    if (outcome === 'missing') assert.deepEqual(result.missing, ['v2']);
    if (outcome === 'mismatched') assert.equal(result.answer, undefined);
  }
});

test('invalid tool queries never reach retrieval', async () => {
  const requests: SearchRequest[] = [
    { taskId: 't1', query: 'E102 v9 恢复' },
    { taskId: 't1', query: 'E999 v1 恢复' },
    { taskId: 't1', query: 'v1 恢复' },
    { taskId: 'external', query: 'E102 v1 外部数据', target: '外部数据' },
  ];
  for (const request of requests) {
    const result = await runAgent({ ...options(), question: 'E102 v1 和 v2 有什么区别？',
      search: async () => searchResult(), decide: async () => ({ action: 'search', requests: [request] }) });
    assert.equal(result.searches, 1);
    assert.equal(result.action, 'insufficient');
  }
});

test('a requested version cannot be answered with citations to a different version', async () => {
  const result = await runAgent({ ...options(), question: 'E102 v2 怎么恢复？', search: async () => searchResult(source(1)),
    decide: async () => ({ action: 'answer', answer: 'Only v1 has been cited.', citations: ['1'] }) });
  assert.equal(result.action, 'insufficient');
  assert.equal(result.answer, undefined);
});

test('ReAct uses a follow-on search and stops before exceeding the model or lookup budget', async () => {
  let lookups = 0;
  let decisions = 0;
  const result = await runAgent({ ...options(), question: 'E102 v1 和 v2 有什么区别？',
    search: async () => { lookups++; return searchResult(); },
    decide: async ({ searchBudget }) => {
      decisions++;
      assert.equal(searchBudget, [4, 2, 0][decisions - 1]);
      return { action: 'search', requests: ['v1', 'v2'].map((version, i) => ({ taskId: `t${i + 1}`,
        query: `E102 ${version} stage ${decisions}` })) };
    },
  });
  assert.equal(lookups, 5);
  assert.equal(decisions, 3);
  assert.equal(result.action, 'insufficient');
});

test('a model-defined subtask can use a discovery from the previous tool result', async () => {
  const question = '怎么备份数据，再恢复访问权限？';
  let decisions = 0;
  const result = await runAgent({ ...options(), question,
    search: async (query) => {
      if (query === question) return searchResult();
      const first = query.includes('备份数据');
      return searchResult({ ...source(1), id: first ? 'snapshot' : 'restore',
        section: first ? '备份流程' : '还原角色', text: first ? '先创建 AccessMap 快照。' : '从 AccessMap 导入角色映射。' });
    },
    decide: async ({ evidence, tasks }) => {
      if (++decisions === 1) return { action: 'search', requests: [{ taskId: 'backup', target: '备份数据', query: '备份数据 操作流程' }] };
      if (decisions === 2) {
        assert.match(evidence[0].text, /AccessMap/);
        return { action: 'search', requests: [{ taskId: 'restore', target: '恢复访问权限', query: 'AccessMap 恢复访问权限' }] };
      }
      return { action: 'answer', answer: '先创建快照，再导入角色映射。', citations: ['1', '2'],
        coverage: tasks!.map(({ id, evidenceIds }) => ({ taskId: id, sourceIds: evidenceIds })) };
    },
  });
  assert.equal(result.action, 'answered');
  assert.deepEqual(result.answer?.citations, ['1', '2']);
});

test('committed checkpoint drives a fresh lookup and does not contain evidence or model answer text', async () => {
  const saver = new MemorySaver();
  const run = createAgent(saver);
  const conversation = { id: 'thread-one' };
  const query: string[] = [];
  const turn = { ...options(), search: async (text: string) => {
    query.push(text);
    return searchResult(source(1), source(2));
  } };
  const decide = async () => ({ action: 'answer' as const, answer: 'Fresh generated answer', citations: ['1'] });
  const accepted = await run({ ...turn, question: 'E102 v1 怎么恢复？', decide, conversation });
  assert.equal(accepted.action, 'answered');
  assert.ok(accepted.checkpointId);
  const committed = { ...conversation, checkpointId: accepted.checkpointId };
  const uncommitted = await run({ ...turn, question: 'E999 与前一轮无关', decide, conversation: committed });
  assert.ok(uncommitted.checkpointId);
  assert.notEqual(uncommitted.checkpointId, accepted.checkpointId);
  const followup = await run({ ...turn, question: '那 v2 呢？', conversation: committed, decide: async ({ question, evidence }) => {
    assert.match(question, /E102.*\n那 v2/);
    assert.doesNotMatch(question, /v1|E999/);
    assert.deepEqual(evidence.map(({ text }) => text), [`${source(2).section}\n${source(2).text}`]);
    return decide();
  } });
  assert.equal(followup.action, 'answered');
  assert.match(query.at(-1) ?? '', /E102/);
  const format = '可以ppt展示吗？';
  const continued = await run({ ...turn, question: format, conversation: committed, decide: async ({ question }) => {
    assert.equal(question, `E102 v1 怎么恢复？\n${format}`);
    return decide();
  } });
  assert.equal(continued.action, 'answered');
  assert.equal((await run({ ...turn, question: format, decide, conversation: { id: 'new-thread' } })).action, 'clarify');
  assert.equal(query.at(-1), `E102 v1 怎么恢复？\n${format}`);
  for await (const snapshot of saver.list({ configurable: { thread_id: conversation.id } })) {
    assert.doesNotMatch(JSON.stringify(snapshot.checkpoint), /source body|Fresh generated answer/);
  }
});

const postgresUrl = process.env.TEST_POSTGRES_URL;
test('PostgreSQL restores a completed ReAct turn after reopening all database connections', { skip: !postgresUrl }, async () => {
  const first = postgresConversations(postgresUrl!);
  const reopened = postgresConversations(postgresUrl!);
  const username = `agent-${randomUUID()}`;
  let closed = false;
  let id: string | undefined;
  const turn = { ...options(), search: async (question: string) => searchResult(source(question.includes('v2') ? 2 : 1)),
    decide: async () => ({ action: 'answer' as const, answer: 'Evidence-backed recovery.', citations: ['1'] }) };
  try {
    await first.setup();
    await first.withTurn(username, 'engineering', undefined, async (session) => {
      id = session.id;
      const result = await createAgent(first.checkpointer)({ ...turn, question: 'E102 v1 怎么恢复？', conversation: session });
      assert.equal(result.action, 'answered');
      assert.ok(result.checkpointId);
      await session.commit(result.checkpointId);
    });
    await first.close();
    closed = true;
    await reopened.setup();
    await reopened.withTurn(username, 'engineering', id, async (session) => {
      assert.ok(session.checkpointId);
      const result = await createAgent(reopened.checkpointer)({ ...turn, question: '那 v2 呢？', conversation: session,
        decide: async (input) => {
          assert.match(input.question, /E102/);
          assert.match(input.evidence[0].text, /v2/);
          return turn.decide();
        } });
      assert.equal(result.action, 'answered');
      assert.equal(result.sources[0].id, 'source-2');
      assert.ok(result.checkpointId);
      await session.commit(result.checkpointId);
    });
  } finally {
    const cleanup = createPool(postgresUrl);
    try {
      if (id) {
        await cleanup.query('DELETE FROM public.conversation_sessions WHERE id = $1 AND username = $2', [id, username]);
        await reopened.checkpointer.deleteThread(id);
      }
    } finally {
      await Promise.all([closed ? undefined : first.close(), reopened.close(), cleanup.end()]);
    }
  }
});
