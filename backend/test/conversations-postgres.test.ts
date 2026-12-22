import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { emptyCheckpoint } from '@langchain/langgraph';
import pg from 'pg';
import { ConversationError, postgresConversations } from '../src/answers/conversations.ts';

const connectionString = process.env.TEST_POSTGRES_URL;

test('Postgres direct replies persist without affecting checkpoints or title generation', { skip: !connectionString }, async () => {
  const store = postgresConversations(connectionString!);
  const pool = new pg.Pool({ connectionString });
  const username = randomUUID();
  let id = '';
  try {
    await store.setup();
    await store.withTurn(username, null, undefined, async (session) => {
      id = session.id;
      assert.equal(await session.commitTurn(undefined, { question: 'A long direct greeting', status: 'direct_reply', answer: 'Hello', sources: [] }), 1);
    });
    const first = await store.detail(username, ['library-a'], id);
    assert.equal(first?.conversation.title, '新会话');
    assert.equal(first?.conversation.titlePending, false);
    assert.equal(first?.turns[0].status, 'direct_reply');
    assert.equal(first?.turns[0].answer, 'Hello');
    assert.equal(await store.claimTitle(username, id), undefined);
    await store.withTurn(username, null, id, async (session) => {
      assert.equal(session.checkpointId, undefined);
      await session.commitTurn('business-checkpoint', { question: 'What is the leave policy?', status: 'answered', sources: [] });
    });
    for (let index = 0; index < 4; index++) {
      await store.withTurn(username, null, id, async (session) => {
        assert.equal(session.checkpointId, 'business-checkpoint');
        await session.commitTurn(undefined, { question: `Direct message ${index}`, status: 'direct_reply', sources: [] });
      });
    }
    const detail = await store.detail(username, ['library-a'], id);
    assert.equal(detail?.conversation.title, 'What is the leave policy?');
    assert.equal(detail?.conversation.titlePending, true);
    assert.deepEqual(detail?.turns.map((turn) => turn.status), ['direct_reply', 'answered', 'direct_reply', 'direct_reply', 'direct_reply', 'direct_reply']);
    assert.deepEqual(await store.claimTitle(username, id), { attempt: 1, questions: ['What is the leave policy?'] });
    await store.completeTitle(username, id, 1);
    await store.withTurn(username, null, id, async (session) => {
      assert.equal(session.checkpointId, 'business-checkpoint');
      await session.commitTurn(undefined, { question: 'Another direct message', status: 'direct_reply', sources: [] });
    });
    assert.equal((await store.detail(username, ['library-a'], id))?.conversation.titlePending, false);
    assert.equal(await store.claimTitle(username, id), undefined);
    await store.withTurn(username, null, id, async (session) => {
      await session.commitTurn(undefined, { question: 'Explain the leave policy', status: 'answered', sources: [] });
    });
    assert.deepEqual(await store.claimTitle(username, id), { attempt: 2, questions: ['What is the leave policy?', 'Explain the leave policy'] });
  } finally {
    await pool.query('DELETE FROM public.conversation_sessions WHERE username = $1', [username]);
    if (id) await store.checkpointer.deleteThread(id);
    await Promise.all([store.close(), pool.end()]);
  }
});

test('Postgres conversation ownership, exclusion, CAS and persistence', { skip: !connectionString }, async () => {
  const restrictedSearchPath = new URL(connectionString!);
  restrictedSearchPath.searchParams.set('options', '-c search_path=pg_catalog');
  const store = postgresConversations(restrictedSearchPath.href);
  const other = postgresConversations(connectionString!);
  const pool = new pg.Pool({ connectionString });
  const username = randomUUID();
  let id = '';
  let conflictingId = '';
  try {
    await store.setup();
    await other.setup();
    await store.withTurn(username, null, undefined, async (session) => {
      id = session.id;
      assert.equal(session.checkpointId, undefined);
      assert.equal((await pool.query('SELECT 1 FROM conversation_sessions WHERE id = $1', [id])).rowCount, 0);
      const checkpoint = emptyCheckpoint();
      await store.checkpointer.put({ configurable: { thread_id: id, checkpoint_ns: '' } }, checkpoint, { source: 'input', step: -1, parents: {} }, {});
      assert.equal((await other.checkpointer.get({ configurable: { thread_id: id } }))?.id, checkpoint.id);
      await session.commit('checkpoint-1');
    });
    const rejects = (code: string) => (error: unknown) => error instanceof ConversationError && error.code === code;
    await assert.rejects(other.withTurn('wrong-user', null, id, async () => {}), rejects('not_found'));
    await assert.rejects(other.withTurn(username, 'wrong-scope', id, async () => {}), rejects('not_found'));
    await store.withTurn(username, null, id, async (session) => {
      assert.equal(session.checkpointId, 'checkpoint-1');
      await assert.rejects(other.withTurn('wrong-user', null, id, async () => {}), rejects('not_found'));
      await assert.rejects(other.withTurn(username, null, id, async () => {}), rejects('conflict'));
      await session.commit('checkpoint-2');
      await assert.rejects(session.commit('checkpoint-3'), rejects('conflict'));
    });
    await other.withTurn(username, null, id, async (session) => {
      assert.equal(session.checkpointId, 'checkpoint-2');
      await pool.query('UPDATE conversation_sessions SET revision = revision + 1 WHERE id = $1', [id]);
      await assert.rejects(session.commit('stale'), rejects('conflict'));
    });
    await assert.rejects(store.withTurn(username, null, id, async () => {
      throw new Error('existing turn failed');
    }), /existing turn failed/);
    assert.ok(await other.checkpointer.get({ configurable: { thread_id: id } }));
    let abandoned = '';
    await assert.rejects(store.withTurn(username, null, undefined, async (session) => {
      abandoned = session.id;
      const checkpoint = emptyCheckpoint();
      await store.checkpointer.put({ configurable: { thread_id: abandoned, checkpoint_ns: '' } }, checkpoint, { source: 'input', step: -1, parents: {} }, {});
      throw new Error('failed turn');
    }), /failed turn/);
    assert.equal((await pool.query('SELECT 1 FROM conversation_sessions WHERE id = $1', [abandoned])).rowCount, 0);
    assert.equal(await other.checkpointer.get({ configurable: { thread_id: abandoned } }), undefined);
    await store.withTurn(username, null, undefined, async (session) => {
      abandoned = session.id;
      await store.checkpointer.put({ configurable: { thread_id: abandoned, checkpoint_ns: '' } }, emptyCheckpoint(), { source: 'input', step: -1, parents: {} }, {});
    });
    assert.equal(await other.checkpointer.get({ configurable: { thread_id: abandoned } }), undefined);
    await assert.rejects(store.withTurn(username, null, undefined, async (session) => {
      conflictingId = session.id;
      const checkpoint = emptyCheckpoint();
      await store.checkpointer.put({ configurable: { thread_id: conflictingId, checkpoint_ns: '' } }, checkpoint, { source: 'input', step: -1, parents: {} }, {});
      await pool.query('INSERT INTO public.conversation_sessions (id, username, scope, checkpoint_id) VALUES ($1, $2, NULL, $3)', [conflictingId, username, checkpoint.id]);
      await session.commit(checkpoint.id);
    }), rejects('conflict'));
    assert.ok(await other.checkpointer.get({ configurable: { thread_id: conflictingId } }));
    await other.withTurn(username, null, id, async (session) => assert.equal(session.checkpointId, 'checkpoint-2'));
  } finally {
    if (id) await pool.query('DELETE FROM conversation_sessions WHERE id = $1 AND username = $2', [id, username]);
    if (conflictingId) {
      await pool.query('DELETE FROM public.conversation_sessions WHERE id = $1 AND username = $2', [conflictingId, username]);
      await store.checkpointer.deleteThread(conflictingId);
    }
    if (id) await store.checkpointer.deleteThread(id);
    await Promise.all([store.close(), other.close(), pool.end()]);
  }
});

test('Postgres history commits atomically, scopes reads, and manages title attempts', { skip: !connectionString }, async () => {
  const store = postgresConversations(connectionString!);
  const pool = new pg.Pool({ connectionString });
  const username = randomUUID();
  const ids: string[] = [];
  try {
    await store.setup();
    await store.withTurn(username, 'library-a', undefined, async (session) => {
      ids.push(session.id);
      await store.checkpointer.put({ configurable: { thread_id: session.id, checkpoint_ns: '' } }, emptyCheckpoint(), { source: 'input', step: -1, parents: {} }, {});
      assert.equal(await session.commitTurn(undefined, { question: '你好', status: 'insufficient', sources: [] }), 1);
    });
    const id = ids[0];
    assert.equal((await store.detail(username, ['library-a'], id))?.conversation.titlePending, false);
    assert.equal(await store.claimTitle(username, id), undefined);
    await store.withTurn(username, 'library-a', id, async (session) => {
      assert.equal(session.checkpointId, undefined);
      assert.equal(await store.checkpointer.get({ configurable: { thread_id: id } }), undefined);
      assert.equal(await session.commitTurn('checkpoint-2', { question: 'What is E102?', status: 'answered', answer: 'Answer', sources: ['source'], citations: [{ number: '1', sourceId: 'source' }], retrieval: { mode: 'hybrid', degraded: false } }), 2);
    });
    const detail = await store.detail(username, ['library-a'], id);
    assert.equal(detail?.conversation.title, 'What is E102?');
    assert.equal(detail?.conversation.titlePending, true);
    assert.deepEqual(detail?.turns.map((turn) => turn.sequence), [1, 2]);
    assert.deepEqual(detail?.turns[1].citations, [{ number: '1', sourceId: 'source' }]);
    assert.equal(await store.detail(username, [], id), undefined);
    assert.equal(await store.detail(username, ['library-b'], id), undefined);
    assert.equal(await store.detail('other', ['library-a'], id), undefined);
    await assert.rejects(store.detail(username, ['library-a'], id, 2147483648), (error: unknown) => error instanceof ConversationError && error.code === 'invalid_cursor');
    assert.equal((await store.list(username, [])).conversations.length, 0);
    assert.equal((await store.list(username, ['library-b'])).conversations.length, 0);
    await assert.rejects(store.list(username, ['library-a'], 'bad'), (error: unknown) => error instanceof ConversationError && error.code === 'invalid_cursor');
    const claims = await Promise.all([store.claimTitle(username, id), store.claimTitle(username, id)]);
    assert.equal(claims.filter(Boolean).length, 1);
    await store.completeTitle(username, id, 1);
    assert.equal(await store.claimTitle(username, id), undefined);
    const beforeFailure = (await pool.query('SELECT checkpoint_id, revision, updated_at FROM public.conversation_sessions WHERE id = $1', [id])).rows[0];
    await store.withTurn(username, 'library-a', id, async (session) => {
      await assert.rejects(session.commitTurn('discard', { question: 'Valid question', status: null as unknown as 'answered', sources: [] }));
    });
    assert.deepEqual((await pool.query('SELECT checkpoint_id, revision, updated_at FROM public.conversation_sessions WHERE id = $1', [id])).rows[0], beforeFailure);
    await store.withTurn(username, 'library-a', id, async (session) => {
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(session.commitTurn('discard', { question: 'aborted', status: 'answered', sources: [] }, controller.signal));
    });
    assert.equal((await store.detail(username, ['library-a'], id))?.turns.length, 2);
    await store.withTurn(username, 'library-a', id, async (session) => {
      assert.equal(session.checkpointId, 'checkpoint-2');
      await session.commitTurn(undefined, { question: 'Explain version two', status: 'clarification_required', sources: [] });
    });
    assert.equal((await store.claimTitle(username, id))?.attempt, 2);
    await store.completeTitle(username, id, 1, 'stale');
    await store.completeTitle(username, id, 2, 'Generated title');
    assert.equal((await store.detail(username, ['library-a'], id))?.conversation.title, 'Generated title');
    assert.equal(await store.claimTitle(username, id), undefined);
    for (let index = 0; index < 21; index++) {
      await store.withTurn(username, 'library-a', id, async (session) => {
        await session.commitTurn(undefined, { question: `Question ${index}`, status: 'answered', sources: [] });
      });
    }
    const latest = await store.detail(username, ['library-a'], id);
    assert.equal(latest?.turns.length, 20);
    assert.equal(latest?.nextBefore, 5);
    assert.equal((await store.detail(username, ['library-a'], id, latest?.nextBefore ?? undefined))?.turns.length, 4);
    for (let index = 0; index < 21; index++) {
      await store.withTurn(username, null, undefined, async (session) => {
        ids.push(session.id);
        await session.commitTurn(undefined, { question: `Question ${index}`, status: 'insufficient', sources: [] });
      });
    }
    const first = await store.list(username, ['library-a']);
    assert.equal(first.conversations.length, 20);
    assert.ok(first.nextCursor);
    const second = await store.list(username, ['library-a'], first.nextCursor!);
    assert.equal(second.conversations.length, 2);
    assert.equal(new Set([...first.conversations, ...second.conversations].map((item) => item.id)).size, 22);
    await store.withTurn(username, 'library-a', undefined, async (session) => {
      ids.push(session.id);
      await session.commitTurn(undefined, { question: '请用列表格式回答', status: 'clarification_required', sources: [] });
    });
    const chineseId = ids.at(-1)!;
    assert.equal(await store.claimTitle(username, chineseId), undefined);
    await store.withTurn(username, 'library-a', chineseId, async (session) => {
      await session.commitTurn(undefined, { question: '年假规则', status: 'answered', sources: [] });
    });
    assert.equal((await store.claimTitle('other', chineseId)), undefined);
    assert.deepEqual((await store.claimTitle(username, chineseId))?.questions, ['请用列表格式回答', '年假规则']);
  } finally {
    await pool.query('DELETE FROM public.conversation_sessions WHERE username = $1', [username]);
    for (const id of ids) await store.checkpointer.deleteThread(id);
    await Promise.all([store.close(), pool.end()]);
  }
});
