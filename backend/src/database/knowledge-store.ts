import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { keywordQuery, words } from '../retrieval/keywords.ts';
import { bm25Ranking } from '../retrieval/bm25.ts';
import type { Section } from '../documents/markdown.ts';
import type { DocumentFormat } from '../documents/formats.ts';
import { createPool, transaction } from './postgres.ts';
import { schema } from './schema.ts';

type Backlog = { pending: number; oldestTimestampMs: number | null };
type Role = 'reader' | 'admin';
type State = 'queued' | 'processing' | 'ready' | 'published' | 'superseded' | 'failed';
type Document = { id: string; key: string; title: string; library: string; withdrawn: number; currentVersionId: string | null };
type Version = { id: string; documentId: string; filename: string; storageName: string; state: State;
  format: DocumentFormat; baseVersionId: string | null; batchId: string | null; attempts: number;
  error: string | null; createdAt: number };
export type Source = Section & { id: string; library: string; title: string };
export type VectorScope = { library: string; version: string };
type Upload = { key: string; title: string; library: string; filename: string; format: DocumentFormat; bytes: Uint8Array; localPdf?: boolean };
type ManagedVersion = Pick<Version, 'id' | 'state' | 'filename' | 'attempts' | 'error' | 'createdAt'>;

const versionFields = `v.id, v.document_id "documentId", v.filename, v.storage_name "storageName", v.state,
  v.format, v.base_version_id "baseVersionId", v.batch_id "batchId", v.attempts, v.error, v.created_at::float8 "createdAt"`;
const documentFields = 'd.id,d.key,d.title,d.library,d.withdrawn,d.current_version_id "currentVersionId"';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const sessionLifetime = 8 * 60 * 60 * 1000;
const inviteLifetime = 24 * 60 * 60 * 1000;

export const validUsername = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value);
export const validPassword = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 12 && value.length <= 128;

export class Conflict extends Error {}

export class KnowledgeStore {
  private readonly db: Pool;
  private readonly originals: string;

  private constructor(db: Pool, originals: string) {
    this.db = db;
    this.originals = originals;
  }

  static async open(dataDir: string, options: { connectionString?: string; schema?: string } = {}) {
    const db = createPool(options.connectionString, options.schema);
    try {
      const originals = resolve(dataDir, 'originals');
      await mkdir(originals, { recursive: true, mode: 0o700 });
      await transaction(db, async (client) => {
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':knowledge_schema', 0))");
        await client.query(schema);
      });
      return new KnowledgeStore(db, originals);
    } catch (error) {
      await db.end();
      throw error;
    }
  }

  close() { return this.db.end(); }

  async createUser(username: string, password: string, roles: Partial<Record<'general' | 'engineering', Role>>) {
    if (!validUsername(username) || !validPassword(password)) {
      throw new Error('Use a lowercase username and a password of 12 to 128 characters');
    }
    return transaction(this.db, (db) => this.insertUser(db, username, password, roles));
  }

  private async insertUser(db: PoolClient, username: string, password: string, roles: Partial<Record<'general' | 'engineering', Role>>) {
    const salt = randomBytes(16).toString('hex');
    const hash = scryptSync(password, salt, 64).toString('hex');
    const inserted = await db.query('INSERT INTO users VALUES ($1,$2,$3) ON CONFLICT (username) DO NOTHING', [username, salt, hash]);
    if (!inserted.rowCount) return false;
    for (const [library, role] of Object.entries(roles)) await db.query('INSERT INTO access VALUES ($1,$2,$3)', [username, library, role]);
    return true;
  }

  invite(username: string) {
    return transaction(this.db, async (db) => {
      if ((await db.query('SELECT 1 FROM users WHERE username=$1', [username])).rowCount) throw new Conflict('该用户名已注册');
      const code = randomBytes(24).toString('base64url');
      const expiresAt = Date.now() + inviteLifetime;
      await db.query('DELETE FROM registration_invites WHERE expires_at<=$1', [Date.now()]);
      await db.query(`INSERT INTO registration_invites VALUES ($1,$2,$3)
        ON CONFLICT(username) DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at`, [username, digest(code), expiresAt]);
      return { code, expiresAt };
    });
  }

  register(code: string, password: string) {
    return transaction(this.db, async (db) => {
      const key = digest(code);
      const { rows: [invite] } = await db.query<{ username: string }>(
        'SELECT username FROM registration_invites WHERE digest=$1 AND expires_at>$2 FOR UPDATE', [key, Date.now()]);
      if (!invite || !await this.insertUser(db, invite.username, password, { general: 'reader' })) return;
      await db.query('DELETE FROM registration_invites WHERE digest=$1', [key]);
      return invite.username;
    });
  }

  async login(username: string, password: string) {
    const { rows: [user] } = await this.db.query<{ salt: string; hash: string }>(
      'SELECT salt,password_hash hash FROM users WHERE username=$1', [username]);
    const actual = scryptSync(password, user?.salt ?? 'missing-local-user', 64);
    if (!timingSafeEqual(actual, Buffer.from(user?.hash ?? '0'.repeat(128), 'hex')) || !user) return;
    const token = randomBytes(32).toString('hex');
    await this.db.query('DELETE FROM sessions WHERE expires_at<=$1', [Date.now()]);
    await this.db.query('INSERT INTO sessions VALUES ($1,$2,$3)', [digest(token), username, Date.now() + sessionLifetime]);
    return token;
  }

  async user(token: string | undefined) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return;
    const { rows: [user] } = await this.db.query<{ username: string }>(
      'SELECT username FROM sessions WHERE digest=$1 AND expires_at>$2', [digest(token), Date.now()]);
    return user?.username;
  }

  async logout(token: string | undefined) {
    if (token) await this.db.query('DELETE FROM sessions WHERE digest=$1', [digest(token)]);
  }

  async libraries(username: string) {
    return (await this.db.query<{ id: string; name: string; role: Role }>(`SELECT l.id,l.name,a.role FROM access a
      JOIN libraries l ON l.id=a.library WHERE a.username=$1 ORDER BY l.id DESC`, [username])).rows;
  }

  async isAdmin(username: string, library: string) {
    return Boolean((await this.db.query("SELECT 1 FROM access WHERE username=$1 AND library=$2 AND role='admin'",
      [username, library])).rowCount);
  }

  async setReader(username: string, library: string, enabled: boolean) {
    if (!(await this.db.query('SELECT 1 FROM users WHERE username=$1', [username])).rowCount) return false;
    if (enabled) await this.db.query("INSERT INTO access VALUES ($1,$2,'reader') ON CONFLICT DO NOTHING", [username, library]);
    else await this.db.query("DELETE FROM access WHERE username=$1 AND library=$2 AND role='reader'", [username, library]);
    return true;
  }

  async document(id: string) {
    return (await this.db.query<Document>(`SELECT ${documentFields} FROM documents d WHERE id=$1`, [id])).rows[0] as Document | undefined;
  }

  async version(id: string) {
    return (await this.db.query<Version>(`SELECT ${versionFields} FROM versions v WHERE id=$1`, [id])).rows[0] as Version | undefined;
  }

  async managed(username: string) {
    const { rows } = await this.db.query<Document & { versions: ManagedVersion[] }>(`SELECT ${documentFields},
      COALESCE((SELECT json_agg(json_build_object('id',v.id,'state',v.state,'filename',v.filename,
        'attempts',v.attempts,'error',v.error,'createdAt',v.created_at) ORDER BY v.created_at DESC,v.sequence DESC)
        FROM versions v WHERE v.document_id=d.id), '[]'::json) versions
      FROM documents d JOIN access a ON a.library=d.library
      WHERE a.username=$1 AND a.role='admin' ORDER BY d.library,d.key`, [username]);
    return rows.map((row) => ({ ...row, withdrawn: Boolean(row.withdrawn) }));
  }

  async upload(input: Upload) {
    let createdFile: string | undefined;
    try {
      return await transaction(this.db, async (db) => {
        // Serialize an upload even when its document row does not exist yet.
        await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([input.library, input.key])]);
        const { rows: [existing] } = await db.query<Document>(
          `SELECT ${documentFields} FROM documents d WHERE library=$1 AND key=$2 FOR UPDATE`, [input.library, input.key]);
        if (existing?.withdrawn) throw new Conflict('文档已下架');
        const documentId = existing?.id ?? randomUUID();
        const hash = digest(input.bytes);
        const { rows: [duplicate] } = await db.query<{ id: string; state: State }>(
          'SELECT id,state FROM versions WHERE document_id=$1 AND digest=$2 AND format=$3', [documentId, hash, input.format]);
        if (duplicate) return { ...duplicate, duplicate: true };

        if (!existing) await db.query('INSERT INTO documents (id,library,key,title) VALUES ($1,$2,$3,$4)',
          [documentId, input.library, input.key, input.title]);
        const id = randomUUID();
        const storageName = `${id}.${input.format}`;
        const path = resolve(this.originals, storageName);
        await writeFile(path, input.bytes, { flag: 'wx', mode: 0o600 });
        createdFile = path;
        await db.query(`INSERT INTO versions
          (id,document_id,digest,filename,storage_name,format,state,base_version_id,created_at) VALUES ($1,$2,$3,$4,$5,$6,'queued',$7,$8)`,
        [id, documentId, hash, input.filename, storageName, input.format, existing?.currentVersionId ?? null, Date.now()]);
        if (input.localPdf) await db.query('INSERT INTO local_pdfs VALUES ($1)', [id]);
        return { id, state: 'queued' as const, duplicate: false };
      });
    } catch (error) {
      if (createdFile) await rm(createdFile, { force: true });
      throw error;
    }
  }

  async resumeJobs() {
    await this.db.query("UPDATE versions SET next_run=0 WHERE state='processing'");
  }

  claim() {
    return transaction(this.db, async (db) => {
      const { rows: [job] } = await db.query<Version>(`SELECT ${versionFields} FROM versions v JOIN documents d ON d.id=v.document_id
        WHERE d.withdrawn=0 AND v.state IN ('queued','processing') AND v.next_run<=$1
        ORDER BY v.created_at,v.sequence LIMIT 1 FOR UPDATE OF v SKIP LOCKED`, [Date.now()]);
      if (!job) return;
      if (job.state === 'queued') await db.query("UPDATE versions SET state='processing',attempts=attempts+1 WHERE id=$1", [job.id]);
      return job;
    });
  }

  async ingestionBacklog() {
    return (await this.db.query<Backlog>(`SELECT count(*)::float8 pending, min(v.created_at)::float8 "oldestTimestampMs"
      FROM versions v JOIN documents d ON d.id=v.document_id
      WHERE d.withdrawn=0 AND v.state IN ('queued','processing')`)).rows[0];
  }

  filePath(job: Version) { return resolve(this.originals, job.storageName); }

  async localPdf(id: string) {
    return Boolean((await this.db.query('SELECT 1 FROM local_pdfs WHERE version_id=$1', [id])).rowCount);
  }

  async saveBatch(id: string, batchId: string | null) {
    await this.db.query("UPDATE versions SET batch_id=$1 WHERE id=$2 AND state='processing'", [batchId, id]);
  }

  async delay(id: string) {
    return Boolean((await this.db.query("UPDATE versions SET next_run=$1 WHERE id=$2 AND state='processing'",
      [Date.now() + 3000, id])).rowCount);
  }

  async fail(id: string, error: string) {
    return Boolean((await this.db.query("UPDATE versions SET state='failed',error=$1 WHERE id=$2 AND state='processing'",
      [error, id])).rowCount);
  }

  async retry(id: string) {
    const result = await this.db.query(`UPDATE versions SET state='queued',error=NULL,next_run=0,batch_id=NULL
      WHERE id=$1 AND state='failed' AND document_id IN (SELECT id FROM documents WHERE withdrawn=0)`, [id]);
    if (!result.rowCount) throw new Conflict('仅可重试有效文档的失败任务');
  }

  ready(id: string, sections: readonly Section[]) {
    return transaction(this.db, async (db) => {
      const document = await db.query(`SELECT 1 FROM documents d JOIN versions v ON v.document_id=d.id
        WHERE v.id=$1 AND d.withdrawn=0 FOR UPDATE OF d`, [id]);
      if (!document.rowCount) return false;
      const updated = await db.query("UPDATE versions SET state='ready',error=NULL WHERE id=$1 AND state='processing'", [id]);
      if (!updated.rowCount) return false;
      const chunks = sections.map(({ section, text }, position) => ({ id: `${id}-${position + 1}`, position, section, text,
        terms: words(`${section}\n${text}`).join(' ') }));
      await db.query(`INSERT INTO chunks (id,version_id,position,section,text,search)
        SELECT c.id,$1,c.position,c.section,c.text,to_tsvector('simple',c.terms)
        FROM jsonb_to_recordset($2::jsonb) AS c(id text,position integer,section text,text text,terms text)`,
      [id, JSON.stringify(chunks)]);
      return true;
    });
  }

  publish(id: string) {
    return transaction(this.db, async (db) => {
      const { rows: [document] } = await db.query<Document>(`SELECT ${documentFields} FROM documents d
        JOIN versions v ON v.document_id=d.id WHERE v.id=$1 FOR UPDATE OF d`, [id]);
      if (!document || document.withdrawn) throw new Conflict('文档已下架');
      if (document.currentVersionId === id) return;
      const { rows: [version] } = await db.query<Version>(`SELECT ${versionFields} FROM versions v WHERE id=$1`, [id]);
      if (version?.state !== 'ready') throw new Conflict('该版本尚未就绪');
      if (version.baseVersionId !== document.currentVersionId) throw new Conflict('现行版本已变更，请基于新版提交修改');
      if (document.currentVersionId) await db.query("UPDATE versions SET state='superseded' WHERE id=$1", [document.currentVersionId]);
      await db.query("UPDATE versions SET state='published' WHERE id=$1", [id]);
      await db.query('UPDATE documents SET current_version_id=$1 WHERE id=$2', [id, document.id]);
    });
  }

  withdraw(id: string) {
    return transaction(this.db, async (db) => {
      await db.query('UPDATE documents SET withdrawn=1,current_version_id=NULL WHERE id=$1', [id]);
      await db.query("UPDATE versions SET state='superseded' WHERE document_id=$1 AND state='published'", [id]);
      await db.query(`UPDATE versions SET state='failed',error='文档已下架' WHERE document_id=$1
        AND state IN ('queued','processing','ready')`, [id]);
      await db.query('DELETE FROM chunks WHERE version_id IN (SELECT id FROM versions WHERE document_id=$1)', [id]);
    });
  }

  async preview(id: string) {
    return (await this.db.query<Source>(`SELECT c.id,c.section,c.text,d.title,d.library FROM chunks c
      JOIN versions v ON v.id=c.version_id JOIN documents d ON d.id=v.document_id
      WHERE v.id=$1 AND d.withdrawn=0 ORDER BY c.position`, [id])).rows;
  }

  async countableDocuments(username: string, target: string, library: string | null) {
    return (await this.db.query<{ id: string; title: string; library: string; versionId: string }>(`SELECT d.id,d.title,d.library,v.id "versionId"
      FROM documents d JOIN versions v ON v.id=d.current_version_id JOIN access a ON a.library=d.library
      WHERE a.username=$1 AND d.withdrawn=0 AND ($3::text IS NULL OR d.library=$3)
        AND (d.title ILIKE '%' || $2 || '%' OR d.key ILIKE '%' || $2 || '%')
      ORDER BY d.title,d.id`, [username, target, library])).rows;
  }

  async currentDocumentChunks(username: string, documentId: string) {
    return (await this.db.query<Source>(`SELECT c.id,c.section,c.text,d.title,d.library FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id JOIN access a ON a.library=d.library
      WHERE a.username=$1 AND d.id=$2 AND d.withdrawn=0 ORDER BY c.position`, [username, documentId])).rows;
  }

  async search(username: string, query: string, library: string | null, limit = 5) {
    const { match, terms, codes } = keywordQuery(query);
    if (!match) return [];
    return (await this.db.query<Source>(`WITH corpus AS NOT MATERIALIZED (
      SELECT c.id,c.version_id,c.section,c.text,c.search,d.title,d.library FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id
      JOIN access a ON a.library=d.library AND a.username=$1
      WHERE d.withdrawn=0 AND ($3::text IS NULL OR d.library=$3)
    ), matches AS (
      SELECT id,search FROM corpus WHERE search @@ to_tsquery('simple', $2)
    ), query_terms AS (
      SELECT tsvector_to_array(to_tsvector('simple', $6)) AS lexemes
    ), ${bm25Ranking}
    SELECT c.id,c.section,c.text,c.title,c.library FROM bm25_scores s JOIN corpus c ON c.id=s.id
    WHERE ($5::text IS NULL OR EXISTS (SELECT 1 FROM chunks code_chunk
      WHERE code_chunk.version_id=c.version_id AND code_chunk.search @@ to_tsquery('simple', $5)))
    ORDER BY s.score DESC NULLS LAST,c.id LIMIT $4`, [username, match, library, limit, codes, terms])).rows;
  }

  async source(username: string, id: string) {
    return (await this.sources(username, [id]))[0] as Source | undefined;
  }

  async sources(username: string, ids: readonly string[]) {
    if (ids.length === 0) return [];
    return (await this.db.query<Source>(`SELECT c.id,c.section,c.text,d.title,d.library FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id JOIN access a ON a.library=d.library
      JOIN unnest($2::text[]) WITH ORDINALITY AS requested(id,position) ON requested.id=c.id
      WHERE a.username=$1 AND d.withdrawn=0 ORDER BY requested.position`, [username, ids])).rows;
  }

  async vectorScope(username: string, library: string | null) {
    return (await this.db.query<VectorScope>(`SELECT d.library,d.current_version_id version FROM documents d
      JOIN access a ON a.library=d.library AND a.username=$1
      WHERE d.withdrawn=0 AND d.current_version_id IS NOT NULL AND ($2::text IS NULL OR d.library=$2)`, [username, library])).rows;
  }

  async vectorBatch(indexId: string) {
    return (await this.db.query<Source & { version: string }>(`SELECT c.id,c.version_id version,c.section,c.text,d.title,d.library FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id
      LEFT JOIN vector_progress p ON p.index_id=$1 AND p.chunk_id=c.id
      WHERE d.withdrawn=0 AND p.chunk_id IS NULL ORDER BY c.version_id,c.position LIMIT 8`, [indexId])).rows;
  }

  async vectorBacklog(indexId?: string) {
    // Without an index identity, only count chunks with no progress in any index.
    return (await this.db.query<Backlog>(`SELECT count(*)::float8 pending, min(v.created_at)::float8 "oldestTimestampMs" FROM documents d
      JOIN versions v ON v.id=d.current_version_id JOIN chunks c ON c.version_id=v.id
      WHERE d.withdrawn=0 AND NOT EXISTS (SELECT 1 FROM vector_progress p WHERE p.chunk_id=c.id
        AND ($1::text IS NULL OR p.index_id=$1))`, [indexId ?? null])).rows[0];
  }

  async currentVectorItemCount(ids: readonly string[]) {
    const { rows: [{ items }] } = await this.db.query<{ items: number }>(`SELECT count(*)::float8 items FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id
      WHERE d.withdrawn=0 AND c.id=ANY($1::text[])`, [ids]);
    return items;
  }

  async markVectors(indexId: string, ids: readonly string[]) {
    await this.db.query(`INSERT INTO vector_progress SELECT $1,id FROM chunks WHERE id=ANY($2::text[])
      ON CONFLICT DO NOTHING`, [indexId, ids]);
  }

  async vectorsPending(indexId: string, scope: readonly VectorScope[]) {
    return Boolean((await this.db.query(`SELECT 1 FROM chunks c
      LEFT JOIN vector_progress p ON p.index_id=$1 AND p.chunk_id=c.id
      WHERE c.version_id=ANY($2::text[]) AND p.chunk_id IS NULL LIMIT 1`,
    [indexId, scope.map(({ version }) => version)])).rowCount);
  }

  async recordAnswer(username: string) {
    const id = randomUUID();
    await this.db.query('INSERT INTO answer_runs (id,username,created_at) VALUES ($1,$2,$3)', [id, username, Date.now()]);
    return id;
  }

  async feedback(username: string, id: string, rating: 'helpful' | 'incorrect' | 'missing_evidence') {
    return Boolean((await this.db.query('UPDATE answer_runs SET feedback=$1 WHERE id=$2 AND username=$3', [rating, id, username])).rowCount);
  }
}
