import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { emptyCheckpoint } from '@langchain/langgraph';
import pg from 'pg';
import { ConversationError, postgresConversations } from '../src/answers/conversations.ts';

const connectionString = process.env.TEST_POSTGRES_URL;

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
