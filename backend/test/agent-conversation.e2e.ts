import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createApplication } from '../src/application.ts';
import { MemorySaver } from '@langchain/langgraph';
import { ConversationError, type ConversationStore, type StoredConversationTurn } from '../src/answers/conversations.ts';
import type { KnowledgeStore } from '../src/database/knowledge-store.ts';
import type { RuntimeOptions } from '../src/runtime/runtime.module.ts';
import { Runtime } from '../src/runtime/runtime.module.ts';

test('JSON and SSE share conversation ownership, checkpoint and commit rules', { timeout: 10_000 }, async (t) => {
  type Session = { user: string; scope: string | null; checkpoint?: string;
    title: string; history: StoredConversationTurn[]; titleAttempt?: number };
  const sessions = new Map<string, Session>();
  const titleRecorded = Promise.withResolvers<string | undefined>();
  const fallbackRecorded = Promise.withResolvers<string>();
  const turns: Array<string | undefined> = [];
  let admissions = 0;
  let scopeAvailable = true;
  let libraryAccess = true;
  let sourceAccess = true;
  let onList: (() => Promise<void>) | undefined;
  let onCommit: (() => Promise<void>) | undefined;
  const date = '2026-12-18T00:00:00.000Z';
  const summary = (id: string, session: Session) =>
    ({ id, library: session.scope, title: session.title, updatedAt: date });
  const conversations: ConversationStore = {
    checkpointer: new MemorySaver(),
    async setup() {},
    async close() {},
    async list(user, libraries, cursor) {
      if (cursor) throw new ConversationError('invalid_cursor');
      const result = [...sessions].filter(([, session]) => session.user === user && libraries.length &&
        (session.scope === null || libraries.includes(session.scope))).map(([id, session]) => summary(id, session));
      await onList?.();
      return { conversations: result, nextCursor: onList ? 'stale-cursor' : null };
    },
    async detail(user, libraries, id, before) {
      const session = sessions.get(id);
      if (!session || session.user !== user || !libraries.length || (session.scope !== null && !libraries.includes(session.scope))) return;
      return { conversation: summary(id, session), turns: session.history.filter(({ sequence }) => !before || sequence < before), nextBefore: null };
    },
    async claimTitle(user, id) {
      const session = sessions.get(id);
      if (!session || session.user !== user || session.titleAttempt) return;
      session.titleAttempt = 1;
      return { attempt: 1, questions: session.history.map(({ question }) => question) };
    },
    async completeTitle(user, id, attempt, title) {
      const session = sessions.get(id);
      if (title && session?.user === user && session.titleAttempt === attempt) session.title = title;
      if (session?.history[0].question === 'missing') fallbackRecorded.resolve(session.title);
      else titleRecorded.resolve(title);
    },
    async withTurn(user, scope, id, work) {
      admissions++;
      if (id === 'locked') throw new ConversationError('conflict');
      const existing = id === undefined ? undefined : sessions.get(id);
      if (id && (!existing || existing.user !== user || existing.scope !== scope)) throw new ConversationError('not_found');
      const sessionId = id ?? randomUUID();
      return work({ id: sessionId, checkpointId: existing?.checkpoint,
        async commit() { throw new Error('Use atomic history commit'); },
        async commitTurn(checkpoint, turn, signal) {
          signal?.throwIfAborted();
          const session: Session = existing ?? { user, scope, title: turn.question, history: [] };
          if (checkpoint) session.checkpoint = checkpoint;
          const sequence = session.history.length + 1;
          session.history.push({ ...turn, sequence, createdAt: date });
          sessions.set(sessionId, session);
          await onCommit?.();
          return sequence;
        } });
    },
  };
  const source = { id: 'source-1', title: 'Guide', section: 'One', text: 'Evidence', library: 'engineering' };
  const store = {
    user: async (token: string | undefined) => token === 'alice' || token === 'bob' ? token : undefined,
    libraries: async () => libraryAccess ? [{ id: 'engineering' }, { id: 'general' }] : [{ id: 'general' }],
    source: async () => sourceAccess ? source : undefined,
    sources: async (_username: string, ids: readonly string[]) => ids.filter((id) => sourceAccess && id === source.id).map(() => source),
    vectorScope: async () => scopeAvailable ? [{}] : [],
    recordAnswer: async () => randomUUID(),
  } as unknown as KnowledgeStore;
  const agentRun = async (options: { question: string; conversation?: { checkpointId?: string } }) => {
    turns.push(options.conversation?.checkpointId);
    const action = options.question.startsWith('clarify') ? 'clarify' : options.question === 'missing' ? 'insufficient' :
      options.question === 'unavailable' ? 'unavailable' : 'answered';
    return { action, sources: options.question === 'clarify empty' ? [] : [source], searches: 1, modelCalls: 1,
      answer: { answer: 'Answer', citations: ['1'] }, missing: [], checkpointId: `checkpoint-${turns.length}` };
  };
  const titleStarted = Promise.withResolvers<readonly string[]>();
  const finishTitle = Promise.withResolvers<string>();
  const options: RuntimeOptions = { store, conversations, agentDecision: async () => ({ action: 'clarify' }),
    conversationTitle: async (questions, signal) => {
      if (questions[0] === 'missing') throw new Error('Title model unavailable');
      titleStarted.resolve(questions);
      return Promise.race([finishTitle.promise, new Promise<never>((_, reject) => {
        if (signal?.aborted) reject(signal.reason);
        else signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      })]);
    } };
  let app = await createApplication(options);
  Object.defineProperty(app.get(Runtime), 'agentRun', { value: agentRun });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  let base = await app.getUrl();
  const post = (path: string, input: object, user = 'alice') => fetch(`${base}${path}`, {
    method: 'POST', headers: { cookie: `rag_session=${user}`, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const get = (path: string, user = 'alice') => fetch(`${base}${path}`, { headers: { cookie: `rag_session=${user}` } });

  const first = await post('/api/answers', { question: 'clarify', library: 'engineering', strategy: 'agent' });
  assert.equal(first.status, 200);
  const firstBody = await first.json();
  assert.equal(firstBody.status, 'clarification_required');
  assert.equal(typeof firstBody.conversationId, 'string');
  assert.equal(firstBody.turnSequence, 1);
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-1');
  assert.deepEqual(await titleStarted.promise, ['clarify']);
  const historyPath = `/api/conversations/${firstBody.conversationId}`;
  assert.equal((await (await get(historyPath)).json()).conversation.title, 'clarify');
  finishTitle.resolve('  故障处理  ');
  assert.equal(await titleRecorded.promise, '故障处理');
  assert.equal((await get(historyPath, 'bob')).status, 404);
  assert.deepEqual(await (await get('/api/conversations', 'bob')).json(), { conversations: [], nextCursor: null });
  assert.equal((await get('/api/conversations?cursor=invalid')).status, 400);
  assert.equal((await get(`${historyPath}?before=0`)).status, 400);
  assert.equal((await get(`${historyPath}?before=2147483648`)).status, 400);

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
  assert.equal(secondBody.turnSequence, 2);
  assert.deepEqual(turns, [undefined, 'checkpoint-1']);
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-2');
  const replay = await (await get(historyPath)).json();
  assert.equal(replay.conversation.title, '故障处理');
  assert.deepEqual(replay.turns.map(({ question }: { question: string }) => question), ['clarify', 'answer']);
  assert.deepEqual(replay.turns[1].answer.citations, [{ number: '1', url: '/api/sources/source-1' }]);
  assert.equal(replay.turns[1].answer.sources[0].text, undefined);
  assert.equal((await (await get(`${historyPath}?before=2`)).json()).turns.length, 1);

  const insufficient = await post('/api/answers', { question: 'missing', library: 'engineering', conversationId: firstBody.conversationId });
  const insufficientBody = await insufficient.json();
  assert.equal(insufficientBody.status, 'insufficient');
  assert.equal(insufficientBody.turnSequence, 3);
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-2');
  const empty = await post('/api/answers', { question: 'clarify empty', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal((await empty.json()).status, 'clarification_required');
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-4');
  scopeAvailable = false;
  await post('/api/answers', { question: 'clarify empty', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal(sessions.get(firstBody.conversationId)?.checkpoint, 'checkpoint-4');
  const unavailable = await post('/api/answers', { question: 'unavailable', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal((await unavailable.json()).turnSequence, undefined);
  assert.equal(sessions.get(firstBody.conversationId)?.history.length, 4);
  const missingFirst = await (await post('/api/answers', { question: 'missing' })).json();
  assert.equal(missingFirst.turnSequence, 1);
  assert.notEqual(missingFirst.conversationId, firstBody.conversationId);
  assert.equal(sessions.get(missingFirst.conversationId)?.checkpoint, undefined);
  assert.equal(await fallbackRecorded.promise, 'missing');

  sourceAccess = false;
  const redacted = await (await get(historyPath)).json();
  assert.equal(redacted.turns[1].answer, null);
  assert.equal(redacted.turns[1].question, 'answer');
  assert.equal(redacted.turns[3].answer.status, 'clarification_required');
  assert.equal((await (await get(`/api/conversations/${missingFirst.conversationId}`)).json()).turns[0].answer, null);

  sourceAccess = true;
  scopeAvailable = true;
  onCommit = async () => { sourceAccess = false; };
  const revokedDuringCommit = await (await post('/api/answers', { question: 'during commit', library: 'engineering', conversationId: firstBody.conversationId })).json();
  onCommit = undefined;
  assert.equal(revokedDuringCommit.status, 'insufficient');
  assert.equal(revokedDuringCommit.turnSequence, undefined);
  assert.deepEqual(revokedDuringCommit.sources, []);
  assert.equal((await (await get(historyPath)).json()).turns.at(-1).answer, null);

  onList = async () => { libraryAccess = false; };
  const revokedDuringList = await (await get('/api/conversations')).json();
  assert.equal(revokedDuringList.nextCursor, null);
  assert.deepEqual(revokedDuringList.conversations.map(({ id }: { id: string }) => id), [missingFirst.conversationId]);
  onList = undefined;

  libraryAccess = false;
  const beforeRevocation = turns.length;
  const revoked = await post('/api/answers/stream', { question: 'answer', library: 'engineering', conversationId: firstBody.conversationId });
  assert.equal(revoked.status, 404);
  assert.equal(turns.length, beforeRevocation);
  assert.equal((await get(historyPath)).status, 404);
  assert.ok(!(await (await get('/api/conversations')).json()).conversations.some(({ id }: { id: string }) => id === firstBody.conversationId));

  const previousAdmissions = admissions;
  Object.defineProperty(app.get(Runtime), 'search', { value: async () => ({ sources: [], retrieval: { mode: 'keyword', degraded: false } }) });
  const baseline = await post('/api/answers', { question: 'baseline', strategy: 'baseline' });
  assert.equal(baseline.status, 200);
  assert.equal(admissions, previousAdmissions);

  await app.close();
  app = await createApplication({ store, conversations });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();
  libraryAccess = true;
  assert.equal((await get(historyPath)).status, 200);
  assert.equal((await post('/api/answers', { question: 'answer', strategy: 'agent', conversationId: firstBody.conversationId })).status, 503);

  await app.close();
  const plannerInputs: Parameters<NonNullable<RuntimeOptions['agentPlanner']>>[0][] = [];
  const searches: string[] = [];
  let decisions = 0;
  app = await createApplication({ store, conversations,
    agentPlanner: async (input) => {
      plannerInputs.push(input);
      if (input.question === '你好') return { action: 'respond', reply: 'greeting' };
      if (input.question === '报销多少') return { action: 'clarify', field: 'category', question: '你想了解实际报销金额还是每月上限？' };
      return { action: 'search_knowledge', query: `${input.memory?.topic}\n${input.question}` };
    },
    agentDecision: async () => { decisions++; return { action: 'insufficient' }; },
  });
  Object.defineProperty(app.get(Runtime), 'search', { value: async (_username: string, query: string) => {
    searches.push(query);
    return { sources: [], retrieval: { mode: 'keyword', degraded: false } };
  } });
  await app.listen(0, '127.0.0.1');
  base = await app.getUrl();

  const greetingResponse = await post('/api/answers', { question: '你好', library: 'engineering', strategy: 'agent' });
  assert.equal(greetingResponse.status, 200);
  const greeting = await greetingResponse.json();
  assert.equal(greeting.status, 'direct_reply');
  assert.equal(greeting.turnSequence, 1);
  assert.equal(sessions.get(greeting.conversationId)?.checkpoint, undefined);
  assert.deepEqual(searches, []);
  assert.equal(decisions, 0);

  const clarifyResponse = await post('/api/answers/stream', { question: '报销多少', library: 'engineering', conversationId: greeting.conversationId });
  assert.equal(clarifyResponse.status, 200);
  const clarifyEvent = /event: result\ndata: (.+)/.exec(await clarifyResponse.text());
  assert.ok(clarifyEvent);
  const clarification = JSON.parse(clarifyEvent[1]);
  assert.equal(clarification.status, 'clarification_required');
  assert.equal(clarification.turnSequence, 2);
  const clarificationCheckpoint = sessions.get(greeting.conversationId)?.checkpoint;
  assert.ok(clarificationCheckpoint);
  assert.deepEqual(searches, []);

  const followupResponse = await post('/api/answers', { question: '每月上限', library: 'engineering', conversationId: greeting.conversationId });
  assert.equal(followupResponse.status, 200);
  const followup = await followupResponse.json();
  assert.equal(followup.status, 'insufficient');
  assert.equal(followup.turnSequence, 3);
  assert.equal(sessions.get(greeting.conversationId)?.checkpoint, clarificationCheckpoint);
  assert.equal(plannerInputs[2].memory?.topic, '报销多少');
  assert.equal(plannerInputs[2].memory?.awaiting, 'category');
  assert.equal(plannerInputs[2].memory?.clarification, '你想了解实际报销金额还是每月上限？');
  assert.deepEqual(searches, ['报销多少\n每月上限']);
  assert.equal(decisions, 1);
  assert.doesNotMatch(JSON.stringify(followup), /[$￥¥]|\d+\s*(?:元|美元|dollars?)/i);

  const graphHistory = await (await get(`/api/conversations/${greeting.conversationId}`)).json();
  assert.deepEqual(graphHistory.turns.map(({ question, answer }: { question: string; answer: { status: string } }) =>
    [question, answer.status]), [['你好', 'direct_reply'], ['报销多少', 'clarification_required'], ['每月上限', 'insufficient']]);
  assert.equal(graphHistory.turns[0].answer.answer, greeting.answer);
  assert.equal(graphHistory.turns[1].answer.answer, clarification.answer);
});
