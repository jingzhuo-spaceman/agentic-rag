import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApplication } from '../src/application.ts';
import { ConversationError, type ConversationStore } from '../src/answers/conversations.ts';
import type { KnowledgeStore } from '../src/database/knowledge-store.ts';
import type { RuntimeOptions } from '../src/runtime/runtime.module.ts';
import { Runtime } from '../src/runtime/runtime.module.ts';

test('JSON and SSE share conversation ownership, checkpoint and commit rules', async (t) => {
  const sessions = new Map<string, { user: string; scope: string | null; checkpoint: string }>();
  const turns: Array<string | undefined> = [];
  let admissions = 0;
  let scopeAvailable = true;
  let libraryAccess = true;
  const conversations = {
    async setup() {},
    async close() {},
    async withTurn<T>(user: string, scope: string | null, id: string | undefined,
      work: (session: { id: string; checkpointId?: string; commit(checkpoint: string): Promise<void> }) => Promise<T>) {
      admissions++;
      if (id === 'locked') throw new ConversationError('conflict');
      const existing = id === undefined ? undefined : sessions.get(id);
      if (id && (!existing || existing.user !== user || existing.scope !== scope)) throw new ConversationError('not_found');
      const sessionId = id ?? randomUUID();
      return work({ id: sessionId, checkpointId: existing?.checkpoint,
        async commit(checkpoint) { sessions.set(sessionId, { user, scope, checkpoint }); } });
    },
  } as ConversationStore;
  const source = { id: 'source-1', title: 'Guide', section: 'One', text: 'Evidence', library: 'engineering' };
  const store = {
    user: async (token: string | undefined) => token === 'alice' || token === 'bob' ? token : undefined,
    libraries: async () => libraryAccess ? [{ id: 'engineering' }, { id: 'general' }] : [{ id: 'general' }],
    source: async () => source,
    sources: async (_username: string, ids: readonly string[]) => ids.filter((id) => id === source.id).map(() => source),
    vectorScope: async () => scopeAvailable ? [{}] : [],
    recordAnswer: async () => randomUUID(),
  } as unknown as KnowledgeStore;
  const agentRun = async (options: { question: string; conversation?: { checkpointId?: string } }) => {
    turns.push(options.conversation?.checkpointId);
    const action = options.question.startsWith('clarify') ? 'clarify' : options.question === 'missing' ? 'insufficient' : 'answered';
    return { action, sources: options.question === 'clarify empty' ? [] : [source], searches: 1, modelCalls: 1,
      answer: { answer: 'Answer', citations: ['1'] }, missing: [], checkpointId: `checkpoint-${turns.length}` };
  };
  const options = { store, conversations, agentDecision: async () => ({ action: 'clarify' }) } as RuntimeOptions;
  let app = await createApplication(options);
  Object.defineProperty(app.get(Runtime), 'agentRun', { value: agentRun });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  let base = await app.getUrl();
  const post = (path: string, input: object, user = 'alice') => fetch(`${base}${path}`, {
    method: 'POST', headers: { cookie: `rag_session=${user}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });

  const first = await post('/api/answers', { question: 'clarify', library: 'engineering', strategy: 'agent' });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.status, 'clarification_required');
  assert.equal(typeof firstBody.conversationId, 'string');
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-1');

  const otherUser = await post('/api/answers', { question: 'answer', library: 'engineering', conversationId: firstBody.conversationId }, 'bob');
  assert.equal(otherUser.status, 404);
  const otherScope = await post('/api/answers', { question: 'answer', library: 'general', conversationId: firstBody.conversationId });
  assert.equal(otherScope.status, 404);
  const otherUserStream = await post('/api/answers/stream', { question: 'answer', library: 'engineering', conversationId: firstBody.conversationId }, 'bob');
  assert.equal(otherUserStream.status, 404);
  assert.match(otherUserStream.headers.get('content-type') ?? '', /application\/json/);
  const conflict = await post('/api/answers/stream', { question: 'answer', conversationId: 'locked' });
  assert.equal(conflict.status, 409);
  assert.match(conflict.headers.get('content-type') ?? '', /application\/json/);
  assert.equal(turns.length, 1);

  await app.close();
  app = await createApplication(options);
  Object.defineProperty(app.get(Runtime), 'agentRun', { value: agentRun });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();

  const second = await post('/api/answers/stream', { question: 'answer', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal(second.status, 200);
  const stream = await second.text();
  const result = /event: result\ndata: (.+)/.exec(stream);
  assert.ok(result);
  const secondBody = JSON.parse(result[1]);
  assert.equal(secondBody.status, 'answered');
  assert.equal(secondBody.conversationId, firstBody.conversationId);
  assert.deepEqual(turns, [undefined, 'checkpoint-1']);
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-2');

  const insufficient = await post('/api/answers', { question: 'missing', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal((await insufficient.json()).status, 'insufficient');
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-2');
  const empty = await post('/api/answers', { question: 'clarify empty', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal((await empty.json()).status, 'clarification_required');
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-4');
  scopeAvailable = false;
  await post('/api/answers', { question: 'clarify empty', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-4');

  libraryAccess = false;
  const beforeRevocation = turns.length;
  const revoked = await post('/api/answers/stream', { question: 'answer', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal(revoked.status, 404);
  assert.equal(turns.length, beforeRevocation);

  const previousAdmissions = admissions;
  Object.defineProperty(app.get(Runtime), 'search', { value: async () => ({ sources: [], retrieval: { mode: 'keyword', degraded: false } }) });
  const baseline = await post('/api/answers', { question: 'baseline', strategy: 'baseline' });
  assert.equal(baseline.status, 200);
  assert.equal(admissions, previousAdmissions);
});
