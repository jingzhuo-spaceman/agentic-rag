import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemorySaver } from '@langchain/langgraph';
import { createAgent, runAgent } from '../src/answers/agent.ts';
import type { Source } from '../src/database/knowledge-store.ts';
import type { PlanInput } from '../src/integrations/models.ts';

const source: Source = { id: 'expenses', library: 'general', title: '报销 FAQ', section: '退回流程', text: '补充信息后重新提交。' };
const retrieval = { mode: 'keyword' as const, degraded: false };
const options = () => ({ signal: new AbortController().signal, hasScope: () => true, authorize: () => true });
const clarification = '你指这张报销单的实际金额，还是制度规定的报销上限？';
const rejectSearch = async (): Promise<never> => assert.fail('Unexpected search');
const rejectDecide = async (): Promise<never> => assert.fail('Unexpected decision');

test('dynamic tools clarify a related follow-up, keep business memory across greetings, and search the resolved question', async () => {
  const agent = createAgent(new MemorySaver());
  const id = 'dynamic-thread';
  const question = '报销申请被退回后怎么办？';
  const first = await agent({ ...options(), question, conversation: { id },
    plan: async () => ({ action: 'search_knowledge', query: question }), search: async () => ({ sources: [source], retrieval }),
    decide: async () => ({ action: 'answer', answer: source.text, citations: ['1'] }),
  });
  assert.equal(first.action, 'answered');
  assert.ok(first.checkpointId);

  const second = await agent({ ...options(), question: '报销金额是多少？', conversation: { id, checkpointId: first.checkpointId },
    plan: async (input) => {
      assert.equal(input.memory?.topic, question);
      return { action: 'clarify', field: 'referent', question: clarification };
    }, search: rejectSearch, decide: rejectDecide,
  });
  assert.equal(second.action, 'clarify');
  assert.equal(second.clarification, clarification);
  assert.ok(second.checkpointId);

  const conversation = { id, checkpointId: second.checkpointId };
  const greeting = await agent({ ...options(), question: '你好', conversation,
    plan: async () => ({ action: 'respond', reply: 'greeting' }), search: rejectSearch, decide: rejectDecide,
  });
  assert.equal(greeting.action, 'respond');
  assert.match(greeting.directReply ?? '', /你好/);
  assert.equal(greeting.searches, 0);
  assert.equal(greeting.checkpointId, undefined);
  assert.equal(greeting.answer, undefined);

  const queries: string[] = [];
  const third = await agent({ ...options(), question: '每月上限', conversation,
    plan: async (input) => {
      assert.deepEqual(input.memory, { topic: '报销金额是多少？', awaiting: 'referent', clarification, priorTopic: question });
      return { action: 'search_knowledge', query: '报销每月上限是多少？' };
    }, search: async (query) => { queries.push(query); return { sources: [source], retrieval }; },
    decide: async (input) => {
      assert.equal(input.originalQuestion, '每月上限');
      assert.equal(input.question, '报销每月上限是多少？');
      return { action: 'insufficient' };
    },
  });
  assert.deepEqual(queries, ['报销每月上限是多少？']);
  assert.equal(third.action, 'insufficient');
  assert.equal(third.modelCalls, 2);
  assert.equal(third.checkpointId, undefined);
});

test('dynamic tools do not read graph memory with no committed checkpoint', async () => {
  const agent = createAgent(new MemorySaver());
  const conversation = { id: 'uncommitted-thread' };
  const unanswered = await agent({ ...options(), question: '之前的业务问题', conversation,
    plan: async () => ({ action: 'clarify', field: 'referent', question: clarification }),
    search: rejectSearch, decide: rejectDecide,
  });
  assert.ok(unanswered.checkpointId);
  let observed: PlanInput | undefined;
  const greeting = await agent({ ...options(), question: '你好', conversation,
    plan: async (input) => { observed = input; return { action: 'respond', reply: 'greeting' }; },
    search: rejectSearch, decide: rejectDecide,
  });
  assert.equal(greeting.action, 'respond');
  assert.equal(observed?.memory, undefined);
});

test('planner failures and invalid rewrites safely fall back and consume one model call', async () => {
  const question = 'E102 v2 怎么恢复？';
  const queries: string[] = [];
  for (const query of ['v2 怎么恢复？', 'E102 v3 怎么恢复？', 'E102 v2 或 E999 如何恢复？']) {
    const response = await runAgent({ ...options(), question,
      plan: async () => ({ action: 'search_knowledge', query }),
      search: async (value) => { queries.push(value); return { sources: [], retrieval }; },
      decide: async () => ({ action: 'insufficient' }),
    });
    assert.equal(response.plan, 'fallback');
    assert.equal(response.action, 'insufficient');
    assert.equal(response.modelCalls, 2);
  }
  assert.deepEqual(queries, [question, question, question]);

  const timeout = await runAgent({ ...options(), question, planTimeoutMs: 5,
    plan: async (_, signal) => new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error('Planner did not time out')), 1000);
      signal!.addEventListener('abort', () => { clearTimeout(timer); reject(signal!.reason); }, { once: true });
    }),
    search: async () => { throw new Error('Search service down'); }, decide: rejectDecide,
  });
  assert.equal(timeout.plan, 'fallback');
  assert.equal(timeout.action, 'unavailable');
  assert.equal(timeout.modelCalls, 1);
});

test('planning shares the existing model budget and retrieval still rechecks authorization', async () => {
  const question = 'E102 v2 怎么恢复？';
  let decisions = 0;
  const result = await runAgent({ ...options(), question,
    plan: async () => ({ action: 'search_knowledge', query: question }),
    authorize: () => false,
    search: async () => ({ sources: [source], retrieval }),
    decide: async (input) => {
      assert.deepEqual(input.evidence, []);
      assert.equal(input.canRewrite, ++decisions === 1);
      return { action: 'rewrite', query: 'E102 v2 恢复步骤' };
    },
  });
  assert.equal(result.action, 'insufficient');
  assert.equal(result.modelCalls, 3);
  assert.equal(result.searches, 2);
  assert.deepEqual(result.sources, []);
});
