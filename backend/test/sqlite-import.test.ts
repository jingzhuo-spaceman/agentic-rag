import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createPool } from '../src/database/postgres.ts';
import { importSqlite } from '../scripts/sqlite-import.ts';
import { testDatabase } from './postgres-test.ts';

function source(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-sqlite-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, 'p1.sqlite'));
  db.exec(`
    PRAGMA foreign_keys=ON;
    CREATE TABLE users (username TEXT PRIMARY KEY, salt TEXT, password_hash TEXT);
    CREATE TABLE sessions (digest TEXT PRIMARY KEY, username TEXT REFERENCES users(username), expires_at INTEGER);
    CREATE TABLE registration_invites (username TEXT PRIMARY KEY, digest TEXT, expires_at INTEGER);
    CREATE TABLE libraries (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE access (username TEXT REFERENCES users(username), library TEXT REFERENCES libraries(id), role TEXT);
    CREATE TABLE documents (id TEXT PRIMARY KEY, library TEXT REFERENCES libraries(id), key TEXT, title TEXT,
      current_version_id TEXT REFERENCES versions(id), withdrawn INTEGER);
    CREATE TABLE versions (id TEXT PRIMARY KEY, document_id TEXT REFERENCES documents(id), digest TEXT, filename TEXT,
      storage_name TEXT, format TEXT, state TEXT, base_version_id TEXT REFERENCES versions(id), attempts INTEGER,
      created_at INTEGER, next_run INTEGER, error TEXT, batch_id TEXT);
    CREATE TABLE chunks (id TEXT PRIMARY KEY, version_id TEXT REFERENCES versions(id), position INTEGER, section TEXT, text TEXT);
    CREATE TABLE vector_progress (index_id TEXT, chunk_id TEXT REFERENCES chunks(id));
    CREATE TABLE answer_runs (id TEXT PRIMARY KEY, username TEXT REFERENCES users(username), created_at INTEGER, feedback TEXT);
    CREATE TABLE local_pdfs (version_id TEXT REFERENCES versions(id));
    CREATE VIRTUAL TABLE p1_fts USING fts5(id UNINDEXED, words);
    INSERT INTO users VALUES ('alice','salt','hash');
    INSERT INTO sessions VALUES ('session','alice',123456789);
    INSERT INTO registration_invites VALUES ('bob','invite',123456789);
    INSERT INTO libraries VALUES ('general','全员库'),('engineering','工程库'),('extra','Extra');
    INSERT INTO access VALUES ('alice','extra','admin');
    INSERT INTO documents VALUES ('doc','extra','key','Title',NULL,0);
    INSERT INTO versions VALUES ('first','doc','digest1','original.pdf','stored.pdf','pdf','published',NULL,2,10,0,NULL,NULL);
    INSERT INTO versions VALUES ('second','doc','digest2','second.md','stored.md','md','queued','first',3,10,42,'retry','batch');
    UPDATE documents SET current_version_id='first';
    INSERT INTO chunks VALUES ('chunk','first',0,'Section','needle body');
    INSERT INTO p1_fts VALUES ('chunk','incorrect');
    INSERT INTO vector_progress VALUES ('index','chunk');
    INSERT INTO answer_runs VALUES ('run','alice',10,'helpful');
    INSERT INTO local_pdfs VALUES ('first');
  `);
  mkdirSync(join(dir, 'originals'));
  writeFileSync(join(dir, 'originals', 'stored.pdf'), 'original bytes');
  db.close();
  return dir;
}

async function destination(t: TestContext, dir: string) {
  const options = await testDatabase(t);
  const store = await KnowledgeStore.open(dir, options);
  await store.close();
  const pool = createPool(options.connectionString, options.schema);
  t.after(async () => { await pool.end(); });
  return { options, pool };
}

test('imports records and references, rebuilds search, and refuses a second import', async (t) => {
  const dir = source(t);
  const before = readFileSync(join(dir, 'p1.sqlite'));
  const { options, pool } = await destination(t, dir);
  await importSqlite(dir, options);
  assert.deepEqual(readFileSync(join(dir, 'p1.sqlite')), before);
  assert.equal(readFileSync(join(dir, 'originals', 'stored.pdf'), 'utf8'), 'original bytes');
  assert.deepEqual((await pool.query('SELECT username,salt,password_hash FROM users')).rows[0],
    { username: 'alice', salt: 'salt', password_hash: 'hash' });
  assert.equal((await pool.query('SELECT digest FROM sessions')).rows[0].digest, 'session');
  assert.equal((await pool.query('SELECT digest FROM registration_invites')).rows[0].digest, 'invite');
  assert.equal((await pool.query('SELECT current_version_id FROM documents')).rows[0].current_version_id, 'first');
  assert.deepEqual((await pool.query('SELECT id,base_version_id FROM versions ORDER BY sequence')).rows,
    [{ id: 'first', base_version_id: null }, { id: 'second', base_version_id: 'first' }]);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM chunks WHERE search @@ to_tsquery('simple', 'needle')")).rows[0].n, 1);
  assert.equal((await pool.query('SELECT chunk_id FROM vector_progress')).rows[0].chunk_id, 'chunk');
  assert.equal((await pool.query('SELECT version_id FROM local_pdfs')).rows[0].version_id, 'first');
  assert.equal((await pool.query('SELECT id FROM answer_runs')).rows[0].id, 'run');
  await assert.rejects(importSqlite(dir, options), /not empty/);
});

test('rejects invalid SQLite references without writing to PostgreSQL', async (t) => {
  const dir = source(t);
  const sqlite = new DatabaseSync(join(dir, 'p1.sqlite'));
  sqlite.exec("PRAGMA foreign_keys=OFF; INSERT INTO local_pdfs VALUES ('missing')");
  sqlite.close();
  const { options, pool } = await destination(t, dir);
  await assert.rejects(importSqlite(dir, options), /foreign key validation/);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM libraries')).rows[0].n, 2);
});

test('rolls back earlier inserts when a destination constraint fails', async (t) => {
  const dir = source(t);
  const sqlite = new DatabaseSync(join(dir, 'p1.sqlite'));
  sqlite.exec("UPDATE access SET role='invalid'");
  sqlite.close();
  const { options, pool } = await destination(t, dir);
  await assert.rejects(importSqlite(dir, options));
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM libraries')).rows[0].n, 2);
});
