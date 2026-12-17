import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApp } from '../tools/diagnostics/app.ts';
import { ENGINEERING, openStore, sampleSources } from '../tools/diagnostics/store.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-p0-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openStore(dir);
  store.replaceSample(sampleSources());
  return { dir, store };
}

function ask(app: ReturnType<typeof createApp>, question: string) {
  return app.request('/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }),
  });
}

test('FTS5 searches Chinese and error codes, limits results to the library, and survives reopen', (t) => {
  const { store, dir } = fixture(t);
  store.replaceSample(sampleSources());
  store.close();
  const reopened = openStore(dir);
  try {
    assert.equal(reopened.search('索引重建', ENGINEERING)[0]?.section, 'E102 故障恢复');
    assert.deepEqual(reopened.search('请问Ｅ１０２怎么恢复', ENGINEERING).map(({ id }) => id), ['e102-1']);
    assert.deepEqual(reopened.search('E999 索引重建', ENGINEERING), []);
    assert.deepEqual(reopened.search('E102', 'general'), []);
    assert.equal(reopened.read('e102-1', 'general'), undefined);
  } finally {
    reopened.close();
  }
});

test('answers link to the original section and skip generation for an unknown code', async (t) => {
  const { store } = fixture(t);
  t.after(() => store.close());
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
  const { store } = fixture(t);
  t.after(() => store.close());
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
