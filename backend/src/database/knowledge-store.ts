import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { errorCodes, ftsMatch, words } from '../retrieval/keywords.ts';
import type { Section } from '../documents/markdown.ts';
import { schema } from './schema.ts';

type Role = 'reader' | 'admin';
type State = 'queued' | 'processing' | 'ready' | 'published' | 'superseded' | 'failed';
type Document = { id: string; key: string; title: string; library: string; withdrawn: number; currentVersionId: string | null };
type Version = { id: string; documentId: string; filename: string; storageName: string; state: State;
  format: 'md' | 'pdf'; baseVersionId: string | null; batchId: string | null; attempts: number;
  error: string | null; createdAt: number };
export type Source = Section & { id: string; library: string; title: string };
export type VectorScope = { library: string; version: string };
type Upload = { key: string; title: string; library: string; filename: string; format: 'md' | 'pdf'; bytes: Uint8Array; localPdf?: boolean };

const versionFields = `v.id, v.document_id documentId, v.filename, v.storage_name storageName, v.state,
  v.format, v.base_version_id baseVersionId, v.batch_id batchId, v.attempts, v.error, v.created_at createdAt`;
const documentFields = 'd.id,d.key,d.title,d.library,d.withdrawn,d.current_version_id currentVersionId';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const sessionLifetime = 8 * 60 * 60 * 1000;
const inviteLifetime = 24 * 60 * 60 * 1000;

export const validUsername = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z0-9_-]{1,32}$/.test(value);
export const validPassword = (value: unknown): value is string =>
  typeof value === 'string' && value.length >= 12 && value.length <= 128;

export class Conflict extends Error {}

export class KnowledgeStore {
  private readonly db: DatabaseSync;
  private readonly originals: string;

  constructor(dataDir: string) {
    this.originals = resolve(dataDir, 'originals');
    mkdirSync(this.originals, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(resolve(dataDir, 'p1.sqlite'));
    this.db.exec(schema);
  }

  close() { this.db.close(); }

  private transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = run();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  createUser(username: string, password: string, roles: Partial<Record<'general' | 'engineering', Role>>) {
    if (!validUsername(username) || !validPassword(password)) {
      throw new Error('Use a lowercase username and a password of 12 to 128 characters');
    }
    return this.transaction(() => this.insertUser(username, password, roles));
  }

  private insertUser(username: string, password: string, roles: Partial<Record<'general' | 'engineering', Role>>) {
    if (this.db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return false;
    const salt = randomBytes(16).toString('hex');
    const hash = scryptSync(password, salt, 64).toString('hex');
    this.db.prepare('INSERT INTO users VALUES (?,?,?)').run(username, salt, hash);
    const grant = this.db.prepare('INSERT INTO access VALUES (?,?,?)');
    for (const [library, role] of Object.entries(roles)) grant.run(username, library, role);
    return true;
  }

  invite(username: string) {
    return this.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) throw new Conflict('该用户名已注册');
      const code = randomBytes(24).toString('base64url');
      const expiresAt = Date.now() + inviteLifetime;
      this.db.prepare(`DELETE FROM registration_invites WHERE expires_at<=?`).run(Date.now());
      this.db.prepare(`INSERT INTO registration_invites VALUES (?,?,?)
        ON CONFLICT(username) DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at`)
        .run(username, digest(code), expiresAt);
      return { code, expiresAt };
    });
  }

  register(code: string, password: string) {
    return this.transaction(() => {
      const key = digest(code);
      const invite = this.db.prepare('SELECT username FROM registration_invites WHERE digest=? AND expires_at>?')
        .get(key, Date.now());
      if (typeof invite?.username !== 'string' || !this.insertUser(invite.username, password, { general: 'reader' })) return;
      this.db.prepare('DELETE FROM registration_invites WHERE digest=?').run(key);
      return invite.username;
    });
  }

  login(username: string, password: string) {
    const user = this.db.prepare('SELECT salt,password_hash hash FROM users WHERE username=?').get(username) as
      { salt: string; hash: string } | undefined;
    const actual = scryptSync(password, user?.salt ?? 'missing-local-user', 64);
    if (!timingSafeEqual(actual, Buffer.from(user?.hash ?? '0'.repeat(128), 'hex')) || !user) return;
    const token = randomBytes(32).toString('hex');
    this.db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now());
    this.db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(digest(token), username, Date.now() + sessionLifetime);
    return token;
  }

  user(token: string | undefined) {
    if (!token || !/^[a-f0-9]{64}$/.test(token)) return;
    return this.db.prepare('SELECT username FROM sessions WHERE digest=? AND expires_at>?')
      .get(digest(token), Date.now())?.username as string | undefined;
  }

  logout(token: string | undefined) {
    if (token) this.db.prepare('DELETE FROM sessions WHERE digest=?').run(digest(token));
  }

  libraries(username: string) {
    return this.db.prepare(`SELECT l.id,l.name,a.role FROM access a JOIN libraries l ON l.id=a.library
      WHERE a.username=? ORDER BY l.id DESC`).all(username);
  }

  isAdmin(username: string, library: string) {
    return Boolean(this.db.prepare("SELECT 1 FROM access WHERE username=? AND library=? AND role='admin'")
      .get(username, library));
  }

  setReader(username: string, library: string, enabled: boolean) {
    if (!this.db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) return false;
    if (enabled) this.db.prepare("INSERT OR IGNORE INTO access VALUES (?,?,'reader')").run(username, library);
    else this.db.prepare("DELETE FROM access WHERE username=? AND library=? AND role='reader'").run(username, library);
    return true;
  }

  document(id: string) {
    return this.db.prepare(`SELECT ${documentFields} FROM documents d WHERE id=?`).get(id) as Document | undefined;
  }

  version(id: string) {
    return this.db.prepare(`SELECT ${versionFields} FROM versions v WHERE id=?`).get(id) as Version | undefined;
  }

  managed(username: string) {
    const rows = this.db.prepare(`SELECT ${documentFields} FROM documents d JOIN access a ON a.library=d.library
      WHERE a.username=? AND a.role='admin' ORDER BY d.library,d.key`).all(username) as Document[];
    const versions = this.db.prepare(`SELECT id,state,filename,attempts,error,created_at createdAt FROM versions
      WHERE document_id=? ORDER BY created_at DESC, rowid DESC`);
    return rows.map((row) => ({ ...row, withdrawn: Boolean(row.withdrawn), versions: versions.all(row.id) }));
  }

  upload(input: Upload) {
    let createdFile: string | undefined;
    try {
      return this.transaction(() => {
        const existing = this.db.prepare(`SELECT ${documentFields} FROM documents d WHERE library=? AND key=?`)
          .get(input.library, input.key) as Document | undefined;
        if (existing?.withdrawn) throw new Conflict('文档已下架');
        const documentId = existing?.id ?? randomUUID();
        const hash = digest(input.bytes);
        const duplicate = this.db.prepare('SELECT id,state FROM versions WHERE document_id=? AND digest=? AND format=?')
          .get(documentId, hash, input.format) as { id: string; state: State } | undefined;
        if (duplicate) return { ...duplicate, duplicate: true };

        if (!existing) this.db.prepare('INSERT INTO documents (id,library,key,title) VALUES (?,?,?,?)')
          .run(documentId, input.library, input.key, input.title);
        const id = randomUUID();
        const storageName = `${id}.${input.format}`;
        const path = resolve(this.originals, storageName);
        writeFileSync(path, input.bytes, { flag: 'wx', mode: 0o600 });
        createdFile = path;
        this.db.prepare(`INSERT INTO versions
          (id,document_id,digest,filename,storage_name,format,state,base_version_id,created_at) VALUES (?,?,?,?,?,?,'queued',?,?)`)
          .run(id, documentId, hash, input.filename, storageName, input.format, existing?.currentVersionId ?? null, Date.now());
        if (input.localPdf) this.db.prepare('INSERT INTO local_pdfs VALUES (?)').run(id);
        return { id, state: 'queued' as const, duplicate: false };
      });
    } catch (error) {
      if (createdFile) rmSync(createdFile, { force: true });
      throw error;
    }
  }

  resumeJobs() {
    this.db.prepare("UPDATE versions SET next_run=0 WHERE state='processing'").run();
  }

  claim() {
    return this.transaction(() => {
      const job = this.db.prepare(`SELECT ${versionFields} FROM versions v JOIN documents d ON d.id=v.document_id
        WHERE d.withdrawn=0 AND v.state IN ('queued','processing') AND v.next_run<=?
        ORDER BY v.created_at,v.rowid LIMIT 1`).get(Date.now()) as Version | undefined;
      if (!job) return;
      if (job.state === 'queued') this.db.prepare("UPDATE versions SET state='processing',attempts=attempts+1 WHERE id=?").run(job.id);
      return job;
    });
  }

  filePath(job: Version) { return resolve(this.originals, job.storageName); }

  localPdf(id: string) { return Boolean(this.db.prepare('SELECT 1 FROM local_pdfs WHERE version_id=?').get(id)); }

  saveBatch(id: string, batchId: string | null) {
    this.db.prepare("UPDATE versions SET batch_id=? WHERE id=? AND state='processing'").run(batchId, id);
  }

  delay(id: string) {
    this.db.prepare("UPDATE versions SET next_run=? WHERE id=? AND state='processing'").run(Date.now() + 3000, id);
  }

  fail(id: string, error: string) {
    this.db.prepare("UPDATE versions SET state='failed',error=? WHERE id=? AND state='processing'").run(error, id);
  }

  retry(id: string) {
    const result = this.db.prepare(`UPDATE versions SET state='queued',error=NULL,next_run=0,batch_id=NULL
      WHERE id=? AND state='failed' AND document_id IN (SELECT id FROM documents WHERE withdrawn=0)`).run(id);
    if (!result.changes) throw new Conflict('仅可重试有效文档的失败任务');
  }

  ready(id: string, sections: readonly Section[]) {
    this.transaction(() => {
      const updated = this.db.prepare(`UPDATE versions SET state='ready',error=NULL
        WHERE id=? AND state='processing' AND document_id IN (SELECT id FROM documents WHERE withdrawn=0)`).run(id);
      if (!updated.changes) return;
      const chunk = this.db.prepare('INSERT INTO chunks VALUES (?,?,?,?,?)');
      const fts = this.db.prepare('INSERT INTO p1_fts VALUES (?,?)');
      for (const [position, section] of sections.entries()) {
        const chunkId = `${id}-${position + 1}`;
        chunk.run(chunkId, id, position, section.section, section.text);
        fts.run(chunkId, words(`${section.section}\n${section.text}`).join(' '));
      }
    });
  }

  publish(id: string) {
    this.transaction(() => {
      const version = this.version(id);
      const document = version && this.document(version.documentId);
      if (!document || document.withdrawn) throw new Conflict('文档已下架');
      if (document.currentVersionId === id) return;
      if (version.state !== 'ready') throw new Conflict('该版本尚未就绪');
      if (version.baseVersionId !== document.currentVersionId) throw new Conflict('现行版本已变更，请基于新版提交修改');
      if (document.currentVersionId) this.db.prepare("UPDATE versions SET state='superseded' WHERE id=?")
        .run(document.currentVersionId);
      this.db.prepare("UPDATE versions SET state='published' WHERE id=?").run(id);
      this.db.prepare('UPDATE documents SET current_version_id=? WHERE id=?').run(id, document.id);
    });
  }

  withdraw(id: string) {
    this.transaction(() => {
      this.db.prepare('UPDATE documents SET withdrawn=1,current_version_id=NULL WHERE id=?').run(id);
      this.db.prepare(`UPDATE versions SET state='superseded' WHERE document_id=? AND state='published'`).run(id);
      this.db.prepare(`UPDATE versions SET state='failed',error='文档已下架' WHERE document_id=?
        AND state IN ('queued','processing','ready')`).run(id);
      this.db.prepare(`DELETE FROM p1_fts WHERE id IN (SELECT c.id FROM chunks c JOIN versions v
        ON v.id=c.version_id WHERE v.document_id=?)`).run(id);
      this.db.prepare('DELETE FROM chunks WHERE version_id IN (SELECT id FROM versions WHERE document_id=?)').run(id);
    });
  }

  preview(id: string) {
    return this.db.prepare(`SELECT c.id,c.section,c.text,d.title,d.library FROM chunks c
      JOIN versions v ON v.id=c.version_id JOIN documents d ON d.id=v.document_id
      WHERE v.id=? AND d.withdrawn=0 ORDER BY c.position`).all(id) as Source[];
  }

  search(username: string, query: string, library: string | null, limit = 5) {
    const match = ftsMatch(query, false);
    if (!match) return [];
    const codes = errorCodes(query);
    const codeClause = codes.length ? `AND d.current_version_id IN (
      SELECT code_chunk.version_id FROM p1_fts JOIN chunks code_chunk ON code_chunk.id=p1_fts.id
      WHERE p1_fts MATCH ?
    )` : '';
    const codeMatch = codes.length ? [ftsMatch(query)] : [];
    return this.db.prepare(`SELECT c.id,c.section,c.text,d.title,d.library FROM p1_fts
      JOIN chunks c ON c.id=p1_fts.id JOIN documents d ON d.current_version_id=c.version_id
      JOIN access a ON a.library=d.library AND a.username=?
      WHERE d.withdrawn=0 AND p1_fts MATCH ? AND (? IS NULL OR d.library=?) ${codeClause}
      ORDER BY bm25(p1_fts),c.id LIMIT ?`).all(username, match, library, library, ...codeMatch, limit) as Source[];
  }

  source(username: string, id: string) {
    return this.db.prepare(`SELECT c.id,c.section,c.text,d.title,d.library FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id JOIN access a ON a.library=d.library
      WHERE a.username=? AND c.id=? AND d.withdrawn=0`).get(username, id) as Source | undefined;
  }

  vectorScope(username: string, library: string | null) {
    return this.db.prepare(`SELECT d.library,d.current_version_id version FROM documents d
      JOIN access a ON a.library=d.library AND a.username=?
      WHERE d.withdrawn=0 AND d.current_version_id IS NOT NULL AND (? IS NULL OR d.library=?)`)
      .all(username, library, library) as VectorScope[];
  }

  vectorBatch(indexId: string) {
    return this.db.prepare(`SELECT c.id,c.version_id version,c.section,c.text,d.title,d.library FROM chunks c
      JOIN documents d ON d.current_version_id=c.version_id
      LEFT JOIN vector_progress p ON p.index_id=? AND p.chunk_id=c.id
      WHERE d.withdrawn=0 AND p.chunk_id IS NULL ORDER BY c.version_id,c.position LIMIT 8`)
      .all(indexId) as (Source & { version: string })[];
  }

  markVectors(indexId: string, ids: readonly string[]) {
    this.transaction(() => {
      const statement = this.db.prepare(`INSERT OR IGNORE INTO vector_progress
        SELECT ?,id FROM chunks WHERE id=?`);
      for (const id of ids) statement.run(indexId, id);
    });
  }

  vectorsPending(indexId: string, scope: readonly VectorScope[]) {
    const versions = JSON.stringify(scope.map(({ version }) => version));
    return Boolean(this.db.prepare(`SELECT 1 FROM chunks c
      LEFT JOIN vector_progress p ON p.index_id=? AND p.chunk_id=c.id
      WHERE c.version_id IN (SELECT value FROM json_each(?)) AND p.chunk_id IS NULL LIMIT 1`)
      .get(indexId, versions));
  }

  recordAnswer(username: string) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO answer_runs (id,username,created_at) VALUES (?,?,?)').run(id, username, Date.now());
    return id;
  }

  feedback(username: string, id: string, rating: 'helpful' | 'incorrect' | 'missing_evidence') {
    return Boolean(this.db.prepare('UPDATE answer_runs SET feedback=? WHERE id=? AND username=?')
      .run(rating, id, username).changes);
  }
}
