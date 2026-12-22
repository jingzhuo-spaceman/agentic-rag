import { randomUUID } from 'node:crypto';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import { PostgresSaver } from '@langchain/langgraph-checkpoint-postgres';
import { createPool } from '../database/postgres.ts';
import { isContextDependentQuestion } from './agent-tasks.ts';

export type ConversationSession = {
  id: string;
  checkpointId?: string;
  commit(checkpointId: string): Promise<void>;
  commitTurn(checkpointId: string | undefined, turn: NewConversationTurn, signal?: AbortSignal): Promise<number>;
};

export type NewConversationTurn = { question: string; status: 'answered' | 'insufficient' | 'clarification_required' | 'direct_reply'; answer?: string; sources: string[]; citations?: { number: string; sourceId: string }[]; retrieval?: { mode: string; degraded: boolean } };
export type StoredConversationTurn = NewConversationTurn & { sequence: number; createdAt: string };
export type ConversationSummary = { id: string; library: string | null; title: string; updatedAt: string; titlePending?: boolean };

export interface ConversationStore {
  checkpointer: BaseCheckpointSaver;
  setup(): Promise<void>;
  close(): Promise<void>;
  list(username: string, libraries: readonly string[], cursor?: string): Promise<{ conversations: ConversationSummary[]; nextCursor: string | null }>;
  detail(username: string, libraries: readonly string[], id: string, before?: number): Promise<{ conversation: ConversationSummary; turns: StoredConversationTurn[]; nextBefore: number | null } | undefined>;
  claimTitle(username: string, id: string): Promise<{ attempt: number; questions: string[] } | undefined>;
  completeTitle(username: string, id: string, attempt: number, title?: string): Promise<void>;
  withTurn<T>(username: string, scope: string | null, id: string | undefined, work: (session: ConversationSession) => Promise<T>): Promise<T>;
}

export class ConversationError extends Error {
  readonly code: 'not_found' | 'conflict' | 'invalid_cursor';
  constructor(code: 'not_found' | 'conflict' | 'invalid_cursor') {
    super(code);
    this.code = code;
    this.name = 'ConversationError';
  }
}

const pageSize = 20;
type SessionRow = { id: string; scope: string | null; title: string | null; updated_at: Date; title_attempts: number; title_claimed_at: Date | null; title_last_revision: string | null; revision: string; title_generated: boolean; title_ready: boolean };
function summary(row: SessionRow): ConversationSummary {
  const activeClaim = row.title_claimed_at !== null && Date.now() - row.title_claimed_at.getTime() < 300_000;
  return { id: row.id, library: row.scope, title: row.title || '新会话', updatedAt: row.updated_at.toISOString(), titlePending: !row.title_generated && (activeClaim || (row.title_ready && row.title_attempts < 2 && (row.title_claimed_at !== null || Number(row.revision) > Number(row.title_last_revision ?? 0)))) };
}
function meaningful(question: string): boolean {
  const text = question.trim();
  if (isContextDependentQuestion(text)) return false;
  if (/^(你好|您好|嗨|hello|hi|hey|在吗|帮我|我有问题|谢谢|请用.{0,12}(格式|回答|回复)|用.{0,12}(格式|回答|回复)|简短回答|详细回答)[！!。？?\s]*$/i.test(text)) return false;
  return /[\u3400-\u9fff]/.test(text) ? text.length >= 3 : text.length >= 5;
}
function abortIfNeeded(signal?: AbortSignal) { signal?.throwIfAborted(); }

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
        await pool.query(`ALTER TABLE public.conversation_sessions
          ALTER COLUMN checkpoint_id DROP NOT NULL,
          ADD COLUMN IF NOT EXISTS title text,
          ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now(),
          ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now(),
          ADD COLUMN IF NOT EXISTS title_attempts integer NOT NULL DEFAULT 0,
          ADD COLUMN IF NOT EXISTS title_claimed_at timestamptz,
          ADD COLUMN IF NOT EXISTS title_last_revision bigint,
          ADD COLUMN IF NOT EXISTS title_generated boolean NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS title_ready boolean NOT NULL DEFAULT false`);
        await pool.query(`CREATE TABLE IF NOT EXISTS public.conversation_turns (
          conversation_id text NOT NULL REFERENCES public.conversation_sessions(id) ON DELETE CASCADE,
          sequence integer NOT NULL, question text NOT NULL, status text NOT NULL,
          answer text, sources jsonb NOT NULL, citations jsonb, retrieval jsonb,
          created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (conversation_id, sequence)
        )`);
        await pool.query('CREATE INDEX IF NOT EXISTS conversation_sessions_history_idx ON public.conversation_sessions (username, updated_at DESC, id DESC)');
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
    async list(username, libraries, cursor) {
      let position: [string, string] | undefined;
      if (cursor !== undefined) {
        try {
          const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
          if (!Array.isArray(value) || value.length !== 2 || typeof value[0] !== 'string' || typeof value[1] !== 'string' || !value[1] || !Number.isFinite(Date.parse(value[0])) || new Date(value[0]).toISOString() !== value[0] || Buffer.from(JSON.stringify(value)).toString('base64url') !== cursor) throw new Error();
          position = [value[0], value[1]];
        } catch { throw new ConversationError('invalid_cursor'); }
      }
      if (!libraries.length) return { conversations: [], nextCursor: null };
      const result = await pool.query<SessionRow>(`SELECT * FROM public.conversation_sessions
        WHERE username = $1 AND (scope IS NULL OR scope = ANY($2::text[]))
        AND ($3::timestamptz IS NULL OR (date_trunc('milliseconds', updated_at), id) < ($3::timestamptz, $4::text))
        ORDER BY date_trunc('milliseconds', updated_at) DESC, id DESC LIMIT $5`, [username, libraries, position?.[0] ?? null, position?.[1] ?? null, pageSize + 1]);
      const rows = result.rows.slice(0, pageSize);
      const last = rows.at(-1);
      return { conversations: rows.map(summary), nextCursor: result.rows.length > pageSize && last ? Buffer.from(JSON.stringify([last.updated_at.toISOString(), last.id])).toString('base64url') : null };
    },
    async detail(username, libraries, id, before) {
      if (!libraries.length) return undefined;
      if (before !== undefined && (!Number.isSafeInteger(before) || before < 1 || before > 2147483647)) throw new ConversationError('invalid_cursor');
      const found = await pool.query<SessionRow>('SELECT * FROM public.conversation_sessions WHERE id = $1 AND username = $2 AND (scope IS NULL OR scope = ANY($3::text[]))', [id, username, libraries]);
      if (!found.rows[0]) return undefined;
      const result = await pool.query<{ sequence: number; question: string; status: NewConversationTurn['status']; answer: string | null; sources: string[]; citations: NewConversationTurn['citations'] | null; retrieval: NewConversationTurn['retrieval'] | null; created_at: Date }>('SELECT * FROM public.conversation_turns WHERE conversation_id = $1 AND ($2::integer IS NULL OR sequence < $2) ORDER BY sequence DESC LIMIT $3', [id, before ?? null, pageSize + 1]);
      const rows = result.rows.slice(0, pageSize);
      return { conversation: summary(found.rows[0]), turns: rows.reverse().map((row) => ({ sequence: row.sequence, question: row.question, status: row.status, ...(row.answer === null ? {} : { answer: row.answer }), sources: row.sources, ...(row.citations === null ? {} : { citations: row.citations }), ...(row.retrieval === null ? {} : { retrieval: row.retrieval }), createdAt: row.created_at.toISOString() })), nextBefore: result.rows.length > pageSize ? rows[0].sequence : null };
    },
    async claimTitle(username, id) {
      const client = await pool.connect();
      let usable = true;
      try {
        await client.query('BEGIN');
        const locked = await client.query(`SELECT id FROM public.conversation_sessions WHERE id = $1 AND username = $2 AND NOT title_generated AND title_attempts < 2
          AND (title_claimed_at IS NULL AND revision > COALESCE(title_last_revision, 0) OR title_claimed_at < now() - interval '5 minutes') FOR UPDATE`, [id, username]);
        if (!locked.rowCount) { await client.query('COMMIT'); return undefined; }
        const questions = (await client.query<{ question: string }>("SELECT t.question FROM public.conversation_turns t JOIN public.conversation_sessions s ON s.id = t.conversation_id WHERE s.id = $1 AND s.username = $2 AND t.status <> 'direct_reply' ORDER BY t.sequence DESC LIMIT 3", [id, username])).rows.map((row) => row.question).reverse();
        if (!questions.some(meaningful)) { await client.query('COMMIT'); return undefined; }
        const result = await client.query<{ title_attempts: number }>('UPDATE public.conversation_sessions SET title_attempts = title_attempts + 1, title_claimed_at = now(), title_last_revision = revision WHERE id = $1 AND username = $2 RETURNING title_attempts', [id, username]);
        await client.query('COMMIT');
        return { attempt: result.rows[0].title_attempts, questions };
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch { usable = false; }
        throw error;
      } finally {
        client.release(!usable);
      }
    },
    async completeTitle(username, id, attempt, title) {
      const trimmed = title?.trim().slice(0, 30);
      await pool.query('UPDATE public.conversation_sessions SET title = COALESCE($4, title), title_generated = ($4::text IS NOT NULL), title_claimed_at = NULL WHERE id = $1 AND username = $2 AND title_attempts = $3 AND title_claimed_at IS NOT NULL', [id, username, attempt, trimmed || null]);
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
        const find = () => client.query<{ checkpoint_id: string | null; revision: string }>(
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
        if (existing && existing.checkpoint_id === null) await checkpointer.deleteThread(conversationId);
        let committed = false;
        let attempted = false;
        let collision = false;
        const session: ConversationSession = {
          id: conversationId,
          checkpointId: existing?.checkpoint_id ?? undefined,
          async commit(checkpointId) {
            if (!active || attempted) throw new ConversationError('conflict');
            if (connectionError) throw connectionError;
            attempted = true;
            const result = existing
              ? await client.query(
                'UPDATE public.conversation_sessions SET checkpoint_id = $1, revision = revision + 1 WHERE id = $2 AND username = $3 AND scope IS NOT DISTINCT FROM $4 AND revision = $5',
                [checkpointId, conversationId, username, scope, existing.revision],
              )
              : await client.query(
                'INSERT INTO public.conversation_sessions (id, username, scope, checkpoint_id) VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING',
                [conversationId, username, scope, checkpointId],
              );
            if (result.rowCount !== 1) { collision = !existing; throw new ConversationError('conflict'); }
            committed = true;
          },
          async commitTurn(checkpointId, turn, signal) {
            if (!active || attempted) throw new ConversationError('conflict');
            if (connectionError) throw connectionError;
            attempted = true;
            abortIfNeeded(signal);
            await client.query('BEGIN');
            try {
              const titleReady = turn.status !== 'direct_reply' && meaningful(turn.question);
              const title = turn.status === 'direct_reply' ? '新会话' : turn.question.trim().slice(0, 30) || '新会话';
              const result = existing
                ? await client.query(`UPDATE public.conversation_sessions SET checkpoint_id = COALESCE($1, checkpoint_id), revision = revision + 1, updated_at = now(), title = CASE WHEN NOT title_generated AND NOT title_ready AND ($6::boolean OR title IS NULL) THEN $7 ELSE title END, title_ready = title_ready OR $6, title_last_revision = CASE WHEN $8::boolean AND title_last_revision = revision THEN revision + 1 ELSE title_last_revision END WHERE id = $2 AND username = $3 AND scope IS NOT DISTINCT FROM $4 AND revision = $5 RETURNING revision`, [checkpointId ?? null, conversationId, username, scope, existing.revision, titleReady, title, turn.status === 'direct_reply'])
                : await client.query('INSERT INTO public.conversation_sessions (id, username, scope, checkpoint_id, title, title_ready) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING RETURNING revision', [conversationId, username, scope, checkpointId ?? null, title, titleReady]);
              if (result.rowCount !== 1) { collision = !existing; throw new ConversationError('conflict'); }
              const inserted = await client.query<{ sequence: number }>(`INSERT INTO public.conversation_turns (conversation_id, sequence, question, status, answer, sources, citations, retrieval)
                VALUES ($1, (SELECT COALESCE(MAX(sequence), 0) + 1 FROM public.conversation_turns WHERE conversation_id = $1), $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb) RETURNING sequence`, [conversationId, turn.question, turn.status, turn.answer ?? null, JSON.stringify(turn.sources), turn.citations ? JSON.stringify(turn.citations) : null, turn.retrieval ? JSON.stringify(turn.retrieval) : null]);
              abortIfNeeded(signal);
              if (connectionError) throw connectionError;
              await client.query('COMMIT');
              committed = true;
              return inserted.rows[0].sequence;
            } catch (error) {
              try { await client.query('ROLLBACK'); } catch { usable = false; }
              throw error;
            }
          },
        };
        try {
          const result = await work(session);
          if (connectionError) throw connectionError;
          return result;
        } finally {
          active = false;
          if (id === undefined && !committed && !collision && usable) {
            try {
              const owner = await client.query('SELECT 1 FROM public.conversation_sessions WHERE id = $1', [conversationId]);
              if (!owner.rowCount) await checkpointer.deleteThread(conversationId);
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
