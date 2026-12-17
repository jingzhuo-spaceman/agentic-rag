import { randomUUID } from 'node:crypto';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { createPool } from '../database/postgres.ts';

export type ConversationSession = {
  id: string;
  checkpointId?: string;
  commit(checkpointId: string): Promise<void>;
};

export interface ConversationStore {
  checkpointer: BaseCheckpointSaver;
  setup(): Promise<void>;
  close(): Promise<void>;
  withTurn<T>(username: string, scope: string | null, id: string | undefined, work: (session: ConversationSession) => Promise<T>): Promise<T>;
}

export class ConversationError extends Error {
  readonly code: 'not_found' | 'conflict';
  constructor(code: 'not_found' | 'conflict') {
    super(code);
    this.code = code;
    this.name = 'ConversationError';
  }
}

export function postgresConversations(connectionString: string): ConversationStore {
  const pool = createPool(connectionString);
  const lockPool = createPool(connectionString);
  const checkpointer = new PostgresSaver(pool);

  return {
    checkpointer,
    async setup() {
      const client = await lockPool.connect();
      let connectionError: Error | undefined;
      let unlocked = false;
      const onError = (error: Error) => { connectionError = error; };
      client.on('error', onError);
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', ['conversation:setup:public']);
        await checkpointer.setup();
        if (connectionError) throw connectionError;
        await pool.query(`CREATE TABLE IF NOT EXISTS public.conversation_sessions (
          id text PRIMARY KEY,
          username text NOT NULL,
          scope text,
          checkpoint_id text NOT NULL,
          revision bigint NOT NULL DEFAULT 1
        )`);
        if (connectionError) throw connectionError;
        const result = await client.query<{ unlocked: boolean }>(
          'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
          ['conversation:setup:public'],
        );
        if (!result.rows[0].unlocked) throw new Error('PostgreSQL setup lock was lost');
        unlocked = true;
      } finally {
        client.release(!unlocked || !!connectionError);
        client.removeListener('error', onError);
      }
    },
    async close() {
      await Promise.all([pool.end(), lockPool.end()]);
    },
    async withTurn(username, scope, id, work) {
      const conversationId = id ?? randomUUID();
      const client = await lockPool.connect();
      let locked = false;
      let usable = true;
      let active = true;
      let connectionError: Error | undefined;
      const onError = (error: Error) => {
        connectionError = error;
        usable = false;
      };
      client.on('error', onError);
      try {
        const find = () => client.query<{ checkpoint_id: string; revision: string }>(
          'SELECT checkpoint_id, revision FROM public.conversation_sessions WHERE id = $1 AND username = $2 AND scope IS NOT DISTINCT FROM $3',
          [conversationId, username, scope],
        );
        if (id !== undefined && (await find()).rowCount === 0) throw new ConversationError('not_found');
        const result = await client.query<{ locked: boolean }>(
          "SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked",
          [`conversation:${conversationId}`],
        );
        if (!result.rows[0].locked) throw new ConversationError('conflict');
        locked = true;
        const existing = id === undefined ? undefined : (await find()).rows[0];
        if (id !== undefined && !existing) throw new ConversationError('not_found');
        let committed = false;
        const session: ConversationSession = {
          id: conversationId,
          checkpointId: existing?.checkpoint_id,
          async commit(checkpointId) {
            if (!active || committed) throw new ConversationError('conflict');
            if (connectionError) throw connectionError;
            committed = true;
            const result = existing
              ? await client.query(
                'UPDATE public.conversation_sessions SET checkpoint_id = $1, revision = revision + 1 WHERE id = $2 AND username = $3 AND scope IS NOT DISTINCT FROM $4 AND revision = $5',
                [checkpointId, conversationId, username, scope, existing.revision],
              )
              : await client.query(
                'INSERT INTO public.conversation_sessions (id, username, scope, checkpoint_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
                [conversationId, username, scope, checkpointId],
              );
            if (result.rowCount !== 1) throw new ConversationError('conflict');
          },
        };
        try {
          const result = await work(session);
          if (connectionError) throw connectionError;
          return result;
        } finally {
          active = false;
          if (id === undefined && !committed && usable) {
            try {
              await checkpointer.deleteThread(conversationId);
            } catch (error) {
              console.error('Failed to clean up abandoned conversation checkpoints', error);
            }
          }
        }
      } finally {
        active = false;
        if (locked && usable) {
          try {
            const result = await client.query<{ unlocked: boolean }>(
              'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked',
              [`conversation:${conversationId}`],
            );
            if (!result.rows[0].unlocked) usable = false;
          } catch {
            usable = false;
          }
        }
        client.release(!usable);
        client.removeListener('error', onError);
      }
    },
  };
}
