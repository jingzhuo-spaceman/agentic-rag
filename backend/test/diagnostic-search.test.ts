import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { testDatabase } from './postgres-test.ts';
import { createApp } from '../tools/diagnostics/app.ts';
import { ENGINEERING, openStore, sampleSources } from '../tools/diagnostics/store.ts';

async function fixture(t: TestContext) {
  const database = await testDatabase(t);
  const store = await openStore(database.connectionString, database.schema);
  t.after(() => store.close());
  await store.replaceSample(sampleSources());
  return { database, store };
}

function ask(app: ReturnType<typeof createApp>, question: string) {
  return app.request('/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }),
  });
}

test('PostgreSQL search handles Chinese and error codes, isolates libraries, and survives reopen', async (t) => {
  const { store, database } = await fixture(t);
  await store.replaceSample(sampleSources());
  const reopened = await openStore(database.connectionString, database.schema);
  try {
    assert.equal((await reopened.search('索引重建', ENGINEERING))[0]?.section, 'E102 故障恢复');
    assert.deepEqual((await reopened.search('请问Ｅ１０２怎么恢复', ENGINEERING)).map(({ id }) => id), ['e102-1']);
    assert.deepEqual(await reopened.search('E999 索引重建', ENGINEERING), []);
    assert.deepEqual(await reopened.search('E102', 'general'), []);
    assert.deepEqual(await reopened.search('!!!', ENGINEERING), []);
    assert.equal(await reopened.read('e102-1', 'general'), undefined);
    await assert.rejects(store.replaceSample([sampleSources()[0], sampleSources()[0]]));
    assert.equal((await reopened.read('e102-1', ENGINEERING))?.section, 'E102 故障恢复');
  } finally {
    await reopened.close();
  }
});

test('answers link to the original section and skip generation for an unknown code', async (t) => {
  const { store } = await fixture(t);
  let calls = 0;
  const app = createApp(store, async (_, evidence) => {
    calls++;
    assert.deepEqual(evidence.map(({ id }) => id), ['1']);
    assert.match(evidence[0].text, /索引重建/);
    return { answer: '先暂停导入队列，再执行索引重建。[1]', citations: ['1'] };
  });
  const result = await (await ask(app, 'E102 怎么处理？')).json();
  assert.equal(result.status, 'answered');
  const source = await (await app.request(result.citations[0].url)).json();
  assert.equal(source.section, 'E102 故障恢复');
  assert.match(source.text, /READY/);
  const missing = await (await ask(app, 'E999 怎么处理？')).json();
  assert.equal(missing.status, 'insufficient');
  assert.deepEqual(missing.citations, []);
  assert.equal(calls, 1);
});

test('unavailable generation or invalid citation preserves source search', async (t) => {
  const { store } = await fixture(t);
  for (const app of [
    createApp(store),
    createApp(store, async () => { throw new Error('offline'); }),
    createApp(store, async () => ({ answer: 'invalid', citations: ['9'] })),
  ]) {
    const result = await (await ask(app, 'E102')).json();
    assert.equal(result.status, 'generation_unavailable');
    assert.equal(result.sources[0].url, '/api/sources/e102-1');
  }
});
