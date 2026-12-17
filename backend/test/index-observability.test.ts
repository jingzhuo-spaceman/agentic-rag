import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { ChromaClient } from 'chromadb';
import type { Collection } from 'chromadb';
import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createWorker } from '../src/documents/ingestion-worker.ts';
import { createVectorIndex } from '../src/retrieval/vector-index.ts';
import type { Observability } from '../src/runtime/observability.ts';
import { testDatabase } from './postgres-test.ts';

type Batch = Parameters<Observability['batch']>[1];

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-index-observability-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = await KnowledgeStore.open(dir, await testDatabase(t));
  t.after(() => store.close());
  const batches: Array<Batch & { worker: Parameters<Observability['batch']>[0] }> = [];
  const backlog = new Map<string, { pending: number; oldest?: number }>();
  let signalBacklog: (() => void) | undefined;
  const observability: Pick<Observability, 'batch' | 'backlog'> = {
    batch(worker, data) {
      assert.match(data.batchRunId, /^[0-9a-f-]{36}$/);
      assert.ok(Number.isFinite(data.durationSeconds) && data.durationSeconds >= 0);
      assert.ok(!batches.some((batch) => batch.batchRunId === data.batchRunId));
      batches.push({ worker, ...data });
    },
    backlog(worker, pending, oldest) {
      backlog.set(worker, { pending, oldest });
      signalBacklog?.();
      signalBacklog = undefined;
    },
  };
  const nextBacklog = () => new Promise<void>((resolve) => { signalBacklog = resolve; });
  const upload = async (key: string, format: 'md' | 'pdf' = 'pdf') => (await store.upload({
    key, format, title: key, filename: `${key}.${format}`, library: 'general', bytes: Buffer.from(key),
  })).id;
  async function publish(key: string, sections: number) {
    const id = await upload(key, 'md');
    assert.equal((await store.claim())?.id, id);
    assert.equal(await store.ready(id, Array.from({ length: sections }, (_, i) => ({ section: `Section ${i}`, text: key }))), true);
    await store.publish(id);
    return id;
  }
  return { store, batches, backlog, observability, upload, publish, nextBacklog };
}

const config = { apiKey: 'test-key', model: 'test-model', namespace: 'test-index' };

test('ingestion tracks delayed, failed and retried jobs without counting idle ticks', async (t) => {
  const { store, batches, backlog, observability, upload } = await fixture(t);
  const version = await upload('parser-job');
  const created = (await store.version(version))!.createdAt / 1000;
  let calls = 0;
  const worker = createWorker(store, 'test-token', async () => {
    if (++calls === 1) return { state: 'pending' };
    if (calls === 2) throw new Error('private provider error');
    return { state: 'complete', markdown: '# Guide\nSearchable body' };
  }, undefined, 'cloud', observability);

  assert.equal(await worker.tick(), true);
  assert.equal(await worker.tick(), false);
  assert.deepEqual(backlog.get('ingestion'), { pending: 1, oldest: created });
  await store.resumeJobs();
  assert.equal(await worker.tick(), true);
  assert.deepEqual(backlog.get('ingestion'), { pending: 0, oldest: undefined });
  await store.retry(version);
  assert.equal(await worker.tick(), true);
  assert.equal((await store.version(version))?.state, 'ready');
  assert.equal((await store.version(version))?.attempts, 2);
  assert.deepEqual(backlog.get('ingestion'), { pending: 0, oldest: undefined });
  assert.deepEqual(batches.map(({ worker, outcome, reason, items }) => [worker, outcome, reason, items]), [
    ['ingestion', 'pending', 'awaiting_parser', 1],
    ['ingestion', 'failed', 'parse_failed', 1],
    ['ingestion', 'succeeded', undefined, 1],
  ]);
});

test('withdrawing an in-flight ingestion poll is cancellation, not pending or failure', async (t) => {
  const { store, batches, backlog, observability, upload, nextBacklog } = await fixture(t);
  const version = await upload('withdraw-during-parse');
  const unblock = Promise.withResolvers<void>();
  const parsing = Promise.withResolvers<void>();
  const worker = createWorker(store, 'test-token', async () => {
    parsing.resolve();
    await unblock.promise;
    return { state: 'pending' };
  }, undefined, 'cloud', observability);

  const running = worker.tick();
  await parsing.promise;
  const beforeWithdrawal = nextBacklog();
  assert.equal(worker.tick(), running);
  await beforeWithdrawal;
  assert.equal(backlog.get('ingestion')?.pending, 1);
  await store.withdraw((await store.version(version))!.documentId);
  const afterWithdrawal = nextBacklog();
  assert.equal(worker.tick(), running);
  await afterWithdrawal;
  assert.deepEqual(backlog.get('ingestion'), { pending: 0, oldest: undefined });
  unblock.resolve();
  assert.equal(await running, true);
  assert.equal(await worker.tick(), false);
  assert.deepEqual(batches.map(({ outcome, reason }) => [outcome, reason]), [['cancelled', 'job_no_longer_processing']]);
});

test('vector backlog counts published chunks and follows Chroma availability and retries', async (t) => {
  const { store, batches, backlog, observability, upload, publish } = await fixture(t);
  const version = await publish('published', 10);
  const created = (await store.version(version))!.createdAt / 1000;
  const draft = await upload('ready-but-unpublished', 'md');
  assert.equal((await store.claim())?.id, draft);
  await store.ready(draft, [{ section: 'Draft', text: 'Ready but not indexed' }]);
  await store.markVectors('other-index', [`${version}-10`]);

  let available = false;
  let upsertFails = true;
  const upserts: string[][] = [];
  const collection = { id: 'active-index', async upsert({ ids }: { ids: string[] }) {
    upserts.push(ids);
    if (upsertFails) throw new Error('private Chroma upsert error');
  } } as unknown as Collection;
  t.mock.method(ChromaClient.prototype, 'getOrCreateCollection', async () => {
    if (!available) throw new Error('private Chroma open error');
    return collection;
  });
  const index = createVectorIndex(store, config, async (texts) => texts.map(() => [1]), observability);

  await assert.rejects(index.sync(), /open error/);
  assert.deepEqual(backlog.get('vector'), { pending: 9, oldest: created });
  available = true;
  await assert.rejects(index.sync(), /upsert error/);
  assert.deepEqual(backlog.get('vector'), { pending: 10, oldest: created });
  upsertFails = false;
  await index.sync();
  assert.deepEqual(upserts[0], upserts[1]);
  assert.deepEqual(backlog.get('vector'), { pending: 2, oldest: created });
  available = false;
  await assert.rejects(index.sync(), /open error/);
  assert.deepEqual(backlog.get('vector'), { pending: 2, oldest: created });
  available = true;
  await index.sync();
  await index.sync();
  available = false;
  await assert.rejects(index.sync(), /open error/);
  assert.deepEqual(backlog.get('vector'), { pending: 0, oldest: undefined });
  assert.deepEqual(batches.map(({ worker, outcome, reason, items }) => [worker, outcome, reason, items]), [
    ['vector', 'failed', 'collection_unavailable', 0],
    ['vector', 'failed', 'upsert_failed', 8],
    ['vector', 'succeeded', undefined, 8],
    ['vector', 'failed', 'collection_unavailable', 0],
    ['vector', 'succeeded', undefined, 2],
  ]);
});

test('vector success counts only still-current chunks and fully withdrawn batches are cancelled', async (t) => {
  const { store, batches, backlog, observability, publish } = await fixture(t);
  const version = await publish('withdraw-one-of-two', 1);
  await publish('keep-other', 1);
  const collection = { id: 'active-index', async upsert() {} } as unknown as Collection;
  t.mock.method(ChromaClient.prototype, 'getOrCreateCollection', async () => collection);
  const withdrawn = [version];
  const index = createVectorIndex(store, config, async (texts) => {
    await store.withdraw((await store.version(withdrawn.shift()!))!.documentId);
    return texts.map(() => [1]);
  }, observability);

  await index.sync();
  withdrawn.push(await publish('withdraw-only', 1));
  await index.sync();
  assert.deepEqual(backlog.get('vector'), { pending: 0, oldest: undefined });
  assert.deepEqual(batches.map(({ outcome, reason, items }) => [outcome, reason, items]), [
    ['succeeded', undefined, 1], ['cancelled', 'batch_no_longer_current', 1],
  ]);
});
