import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Conflict, KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createPool } from '../src/database/postgres.ts';
import { testDatabase } from './postgres-test.ts';

test('deduplicates concurrent uploads and enforces a single current version', async (t) => {
  const options = await testDatabase(t);
  const dataDir = await mkdtemp(join(tmpdir(), 'rag-postgres-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const store = await KnowledgeStore.open(dataDir, options);
  t.after(() => store.close());
  const upload = (content: string) => store.upload({ library: 'engineering', key: 'pump', title: 'Pump',
    filename: 'pump.md', format: 'md', bytes: Buffer.from(content) });

  const first = await Promise.all([upload('E102 泵故障'), upload('E102 泵故障')]);
  assert.equal(first[0].id, first[1].id);
  assert.equal(first.filter(({ duplicate }) => !duplicate).length, 1);
  assert.equal((await readdir(join(dataDir, 'originals'))).length, 1);
  const second = await upload('E103 泵故障');

  for (const [id, code] of [[first[0].id, 'E102'], [second.id, 'E103']]) {
    assert.equal((await store.claim())?.id, id);
    assert.equal(await store.ready(id, [{ section: code, text: '泵故障处理手册' }]), true);
  }
  const published = await Promise.allSettled([store.publish(first[0].id), store.publish(second.id)]);
  assert.equal(published.filter(({ status }) => status === 'fulfilled').length, 1);
  assert.ok(published.some((result) => result.status === 'rejected' && result.reason instanceof Conflict));

  await store.createUser('reader', 'reader-password', { engineering: 'reader' });
  const [current] = await store.vectorScope('reader', 'engineering');
  const code = current.version === first[0].id ? 'E102' : 'E103';
  const [source] = await store.search('reader', `${code} 泵故障`, null);
  assert.equal(source.section, code);
  assert.deepEqual(await store.search('reader', 'E102 和 E103 如何处理', null), []);
  assert.deepEqual(await store.search('reader', code, 'general'), []);
  assert.equal(await store.vectorsPending('index', [current]), true);
  await store.markVectors('index', [source.id]);
  assert.equal(await store.vectorsPending('index', [current]), false);
  const version = await store.version(current.version);
  assert.ok(version);
  await store.withdraw(version.documentId);
  assert.deepEqual(await store.sources('reader', [source.id]), []);
});

test('opening an existing PostgreSQL database expands its document format check without losing versions', async (t) => {
  const options = await testDatabase(t);
  const dataDir = await mkdtemp(join(tmpdir(), 'rag-postgres-formats-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const pool = createPool(options.connectionString, options.schema);
  t.after(() => pool.end());
  let store = await KnowledgeStore.open(dataDir, options);
  t.after(() => store.close());
  await pool.query(`ALTER TABLE versions DROP CONSTRAINT versions_format_check,
    ADD CONSTRAINT versions_format_check CHECK (format IN ('md', 'pdf'))`);
  const markdown = await store.upload({ library: 'general', key: 'manual', title: 'Manual',
    filename: 'manual.md', format: 'md', bytes: Buffer.from('Existing content') });
  await store.close();

  store = await KnowledgeStore.open(dataDir, options);
  assert.equal((await store.version(markdown.id))?.format, 'md');
  const office = await store.upload({ library: 'general', key: 'manual', title: 'Manual',
    filename: 'manual.docx', format: 'docx', bytes: Buffer.from('Synthetic office bytes') });
  await store.close();

  store = await KnowledgeStore.open(dataDir, options);
  assert.equal((await store.version(office.id))?.format, 'docx');
});
