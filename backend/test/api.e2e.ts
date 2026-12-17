import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApplication } from '../src/application.ts';
import type { RuntimeOptions } from '../src/runtime/runtime.module.ts';
import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createWorker } from '../src/documents/ingestion-worker.ts';

const password = 'test-password-123';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-p1-test-'));
  let store = new KnowledgeStore(dir);
  store.createUser('admin', password, { general: 'admin', engineering: 'admin' });
  store.createUser('reader', password, { general: 'reader' });
  store.createUser('engineer', password, { general: 'reader', engineering: 'reader' });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get store() { return store; },
    reopen() { store.close(); store = new KnowledgeStore(dir); return store; },
  };
}

async function startApp(t: TestContext, store: KnowledgeStore, options: RuntimeOptions = {}) {
  const app = await createApplication({ store, pdfMode: 'cloud', ...options });
  t.after(() => app.close());
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();
  return { request: (path: string, options?: RequestInit) => fetch(`${base}${path}`, options) };
}

type App = Awaited<ReturnType<typeof startApp>>;

async function login(app: App, username: string) {
  const response = await app.request('/api/session', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get('set-cookie');
  assert.ok(cookie);
  return cookie.split(';')[0];
}

function request(app: App, cookie: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('cookie', cookie);
  return app.request(path, { ...init, headers });
}

async function upload(app: App, cookie: string, contents: string, filename = 'guide.md') {
  const form = new FormData();
  form.set('library', 'engineering');
  form.set('key', 'guide');
  form.set('title', 'Engineering guide');
  form.set('file', new File([contents], filename));
  if (filename.endsWith('.pdf')) form.set('allowExternal', 'true');
  return request(app, cookie, '/api/manage/documents', { method: 'POST', body: form });
}

async function search(app: App, cookie: string, query: string) {
  const response = await request(app, cookie, `/api/search?q=${encodeURIComponent(query)}`);
  assert.equal(response.status, 200);
  return (await response.json()).sources as { id: string; url: string; text: string }[];
}

test('upload deduplication, preview, publication, revocation and withdrawal', async (t) => {
  const { store } = fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const reader = await login(app, 'reader');
  const engineer = await login(app, 'engineer');
  assert.equal((await upload(app, reader, '# Guide\nE102 original')).status, 403);

  const first = await upload(app, admin, '# Guide\nE102 original', '工程手册.md');
  assert.equal(first.status, 202);
  const v1 = await first.json();
  assert.equal(v1.duplicate, false);
  for (let index = 0; index < 2; index++) {
    const repeated = await upload(app, admin, '# Guide\nE102 original');
    assert.equal(repeated.status, 200);
    assert.equal((await repeated.json()).id, v1.id);
  }
  assert.equal(store.managed('admin')[0].versions.length, 1);
  assert.equal(store.managed('admin')[0].versions[0].filename, '工程手册.md');
  assert.equal(await createWorker(store).tick(), true);
  const preview = await request(app, admin, `/api/manage/versions/${v1.id}/preview`);
  assert.equal(preview.status, 200);
  const previewSources = (await preview.json()).sources;
  assert.equal(previewSources.length, 1);
  assert.equal((await request(app, reader, `/api/manage/versions/${v1.id}/preview`)).status, 404);
  assert.deepEqual(await search(app, engineer, 'E102'), []);
  assert.equal((await request(app, engineer, previewSources[0].url)).status, 404);
  assert.equal((await request(app, admin, `/api/manage/versions/${v1.id}/publish`, { method: 'POST' })).status, 204);
  assert.deepEqual(await search(app, reader, 'E102'), []);
  const oldSources = await search(app, engineer, 'E102');
  assert.equal(oldSources.length, 1);
  assert.equal((await request(app, engineer, oldSources[0].url)).status, 200);

  const second = await upload(app, admin, '# Guide\nE103 revised');
  assert.equal(second.status, 202);
  const v2 = await second.json();
  await createWorker(store).tick();
  assert.deepEqual(await search(app, engineer, 'E103'), []);
  assert.equal((await request(app, admin, `/api/manage/versions/${v2.id}/publish`, { method: 'POST' })).status, 204);
  assert.equal((await request(app, engineer, oldSources[0].url)).status, 404);
  const current = await search(app, engineer, 'E103');
  assert.equal(current.length, 1);

  const access = await request(app, admin, '/api/manage/libraries/engineering/access', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'engineer', enabled: false }),
  });
  assert.equal(access.status, 204);
  assert.equal((await request(app, engineer, '/api/me')).status, 200);
  assert.deepEqual(await search(app, engineer, 'E103'), []);
  assert.equal((await request(app, engineer, current[0].url)).status, 404);

  const queued = await upload(app, admin, '# Guide\nE104 pending');
  const v3 = await queued.json();
  const documentId = store.version(v3.id)!.documentId;
  const claimed = store.claim();
  assert.equal(claimed?.id, v3.id);
  assert.equal((await request(app, admin, `/api/manage/documents/${documentId}/withdraw`, { method: 'POST' })).status, 204);
  store.ready(v3.id, [{ section: 'late', text: 'E104 pending' }]);
  assert.equal(store.version(v3.id)?.state, 'failed');
  assert.equal(store.claim(), undefined);
  assert.deepEqual(await search(app, admin, 'E103'), []);
  assert.equal((await request(app, admin, current[0].url)).status, 404);
  assert.equal((await request(app, admin, `/api/manage/versions/${v3.id}/publish`, { method: 'POST' })).status, 409);
  assert.equal((await request(app, admin, `/api/manage/versions/${v3.id}/retry`, { method: 'POST' })).status, 409);
  assert.equal((await upload(app, admin, '# Guide\nE105 new')).status, 409);
});

test('failed update and retry preserve the active version', async (t) => {
  const { store } = fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');
  const v1 = await (await upload(app, admin, '# Guide\nE102 original')).json();
  await createWorker(store).tick();
  assert.equal((await request(app, admin, `/api/manage/versions/${v1.id}/publish`, { method: 'POST' })).status, 204);
  const original = (await search(app, engineer, 'E102'))[0];
  const response = await upload(app, admin, '%PDF-synthetic', 'update.pdf');
  assert.equal(response.status, 202);
  const v2 = await response.json();
  let calls = 0;
  const worker = createWorker(store, 'test-token', async () => {
    if (++calls === 1) throw new Error('synthetic failure');
    return { state: 'complete', markdown: '# Guide\nE103 repaired' };
  });
  await worker.tick();
  assert.equal(store.version(v2.id)?.state, 'failed');
  assert.equal((await request(app, admin, `/api/manage/versions/${v2.id}/publish`, { method: 'POST' })).status, 409);
  assert.equal((await request(app, engineer, original.url)).status, 200);
  assert.equal((await search(app, engineer, 'E102')).length, 1);
  assert.equal((await request(app, admin, `/api/manage/versions/${v2.id}/retry`, { method: 'POST' })).status, 204);
  await worker.tick();
  assert.equal(store.version(v2.id)?.state, 'ready');
  assert.equal(store.version(v2.id)?.attempts, 2);
  assert.equal((await request(app, engineer, original.url)).status, 200);
  assert.deepEqual(await search(app, engineer, 'E103'), []);
});

test('a claimed job resumes after the store is reopened', async (t) => {
  const state = fixture(t);
  const app = await startApp(t, state.store);
  const admin = await login(app, 'admin');
  const version = await (await upload(app, admin, '# Guide\nE102 recovered')).json();
  assert.equal(state.store.claim()?.id, version.id);
  state.store.delay(version.id);
  const reopened = state.reopen();
  reopened.resumeJobs();
  assert.equal(await createWorker(reopened).tick(), true);
  assert.equal(reopened.version(version.id)?.state, 'ready');
  assert.equal(reopened.version(version.id)?.attempts, 1);
  assert.match(reopened.preview(version.id)[0].text, /recovered/);
});

test('answers default to the configured agent and allow an explicit baseline', async (t) => {
  const { store } = fixture(t);
  const app = await startApp(t, store, {
    agentDecision: async () => ({ action: 'answer', answer: 'Checked the guide.', citations: ['1'] }),
    answerer: async () => ({ answer: 'Baseline guide.', citations: ['1'] }),
  });
  const admin = await login(app, 'admin');
  const uploaded = await upload(app, admin, '# Guide\nE102 requires a coolant check');
  assert.equal(uploaded.status, 202);
  const { id } = await uploaded.json();
  assert.equal(await createWorker(store).tick(), true);
  assert.equal((await request(app, admin, `/api/manage/versions/${id}/publish`, { method: 'POST' })).status, 204);

  const answer = (body: unknown) => request(app, admin, '/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const defaultResponse = await answer({ question: 'E102' });
  assert.equal(defaultResponse.status, 200);
  const agent = await defaultResponse.json();
  assert.equal(agent.status, 'answered');
  assert.equal(agent.answer, 'Checked the guide.');
  assert.deepEqual(agent.agent, { action: 'answered', searches: 1, modelCalls: 1 });
  assert.deepEqual(agent.citations, [{ number: '1', url: agent.sources[0].url }]);

  const baselineResponse = await answer({ question: 'E102', strategy: 'baseline' });
  assert.equal(baselineResponse.status, 200);
  const baseline = await baselineResponse.json();
  assert.equal(baseline.status, 'answered');
  assert.equal(baseline.answer, 'Baseline guide.');
  assert.equal(baseline.agent, undefined);
});

test('an answer in flight does not reveal withdrawn evidence', async (t) => {
  const { store } = fixture(t);
  let resolveAnswer!: (value: { answer: string; citations: string[] }) => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const app = await startApp(t, store, { answerer: async () => {
    started();
    return new Promise((resolve) => { resolveAnswer = resolve; });
  } });
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');
  const version = await (await upload(app, admin, '# Guide\nE102 secret')).json();
  await createWorker(store).tick();
  await request(app, admin, `/api/manage/versions/${version.id}/publish`, { method: 'POST' });
  const pending = request(app, engineer, '/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: 'E102' }),
  });
  await entered;
  const documentId = store.version(version.id)!.documentId;
  assert.equal((await request(app, admin, `/api/manage/documents/${documentId}/withdraw`, { method: 'POST' })).status, 204);
  resolveAnswer({ answer: 'secret', citations: ['1'] });
  const answer = await (await pending).json();
  assert.equal(answer.status, 'insufficient');
  assert.deepEqual(answer.citations, []);
  assert.doesNotMatch(JSON.stringify(answer), /secret/);
});

test('an error code limits keyword results to the matching version while finding sibling sections', async (t) => {
  const { store } = fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');
  const body = '# Guide\n\n## E102\n恢复导入队列。\n\n## 恢复结果核对\n青柠查询应返回三条练习记录。';
  const { id } = await (await upload(app, admin, body)).json();
  await createWorker(store).tick();
  store.publish(id);
  const matching = await search(app, engineer, 'E102 恢复后青柠查询要有多少练习记录？');
  assert.match(matching[0].text, /三条/);
  assert.deepEqual(await search(app, engineer, 'E999 恢复后青柠查询要有多少练习记录？'), []);
});

test('invite registration consumes a current code and only grants general reader access', async (t) => {
  const { store } = fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');
  const postJson = (path: string, body: unknown, session = '') => request(app, session, path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const issue = (username: string, session: string) => postJson('/api/manage/invites', { username }, session);
  const register = (code: string, chosenPassword = password) => postJson('/api/register', { code, password: chosenPassword });

  assert.equal((await issue('new_member', '')).status, 401);
  assert.equal((await issue('new_member', engineer)).status, 403);
  const first = await issue('new_member', admin);
  assert.equal(first.status, 201);
  const old = (await first.json()).code;
  const second = await issue('new_member', admin);
  assert.equal(second.status, 201);
  const { code } = await second.json();
  assert.equal((await register(old)).status, 400);
  assert.equal((await register(code, 'short')).status, 400);
  const registered = await register(code);
  assert.equal(registered.status, 201);
  assert.deepEqual(await registered.json(), { username: 'new_member' });
  assert.equal((await register(code)).status, 400);
  assert.equal((await issue('new_member', admin)).status, 409);
  const member = await login(app, 'new_member');
  const profile = await (await request(app, member, '/api/me')).json();
  assert.deepEqual(profile.libraries, [{ id: 'general', name: '全员库', role: 'reader' }]);
});

test('closing the HTTP request cancels in-progress generation', { timeout: 5000 }, async (t) => {
  const { store } = fixture(t);
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const app = await startApp(t, store, { answerer: async (_question, _evidence, signal) => {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        cancelled.resolve();
        reject(signal.reason);
      }, { once: true });
      started.resolve();
    });
  } });
  const admin = await login(app, 'admin');
  const version = await (await upload(app, admin, '# Guide\nE102 original')).json();
  await createWorker(store).tick();
  store.publish(version.id);
  const controller = new AbortController();
  const response = request(app, admin, '/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'E102' }), signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  await assert.rejects(response, { name: 'AbortError' });
  await cancelled.promise;
});
