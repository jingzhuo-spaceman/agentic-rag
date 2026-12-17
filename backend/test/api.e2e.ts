import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApplication } from '../src/application.ts';
import type { RuntimeOptions } from '../src/runtime/runtime.module.ts';
import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createWorker } from '../src/documents/ingestion-worker.ts';
import { documentFormats } from '../src/documents/formats.ts';
import { testDatabase } from './postgres-test.ts';

const password = 'test-password-123';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-p1-test-'));
  const database = await testDatabase(t);
  let store = await KnowledgeStore.open(dir, database);
  await store.createUser('admin', password, { general: 'admin', engineering: 'admin' });
  await store.createUser('reader', password, { general: 'reader' });
  await store.createUser('engineer', password, { general: 'reader', engineering: 'reader' });
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });
  return {
    get store() { return store; },
    async reopen() { await store.close(); store = await KnowledgeStore.open(dir, database); return store; },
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
  const { store } = await fixture(t);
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
  assert.equal((await store.managed('admin'))[0].versions.length, 1);
  assert.equal((await store.managed('admin'))[0].versions[0].filename, '工程手册.md');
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
  const documentId = (await store.version(v3.id))!.documentId;
  const claimed = await store.claim();
  assert.equal(claimed?.id, v3.id);
  assert.equal((await request(app, admin, `/api/manage/documents/${documentId}/withdraw`, { method: 'POST' })).status, 204);
  await store.ready(v3.id, [{ section: 'late', text: 'E104 pending' }]);
  assert.equal((await store.version(v3.id))?.state, 'failed');
  assert.equal(await store.claim(), undefined);
  assert.deepEqual(await search(app, admin, 'E103'), []);
  assert.equal((await request(app, admin, current[0].url)).status, 404);
  assert.equal((await request(app, admin, `/api/manage/versions/${v3.id}/publish`, { method: 'POST' })).status, 409);
  assert.equal((await request(app, admin, `/api/manage/versions/${v3.id}/retry`, { method: 'POST' })).status, 409);
  assert.equal((await upload(app, admin, '# Guide\nE105 new')).status, 409);
});

test('failed update and retry preserve the active version', async (t) => {
  const { store } = await fixture(t);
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
  assert.equal((await store.version(v2.id))?.state, 'failed');
  assert.equal((await request(app, admin, `/api/manage/versions/${v2.id}/publish`, { method: 'POST' })).status, 409);
  assert.equal((await request(app, engineer, original.url)).status, 200);
  assert.equal((await search(app, engineer, 'E102')).length, 1);
  assert.equal((await request(app, admin, `/api/manage/versions/${v2.id}/retry`, { method: 'POST' })).status, 204);
  await worker.tick();
  assert.equal((await store.version(v2.id))?.state, 'ready');
  assert.equal((await store.version(v2.id))?.attempts, 2);
  assert.equal((await request(app, engineer, original.url)).status, 200);
  assert.deepEqual(await search(app, engineer, 'E103'), []);
});

test('direct uploads use local parsing even when PDF uses the cloud', async (t) => {
  const { store } = await fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');
  assert.equal((await upload(app, admin, '<svg/>', 'diagram.svg')).status, 400);

  const routed: string[] = [];
  const worker = createWorker(store, 'test-token', async () => {
    routed.push('cloud-pdf');
    return { state: 'complete', markdown: '# Cloud\nCloud PDF contents' };
  }, async (path, format) => {
    assert.ok(path.endsWith(`.${format}`));
    routed.push(format);
    if (format === 'pptx') return '## Title-only slide E202\n## Second slide E203';
    return '# Guide\n## Import\nNative import code E201';
  }, 'cloud');
  const nativeFormats = documentFormats.filter((format) => format !== 'md' && format !== 'pdf');
  let importedId = '';
  for (const format of nativeFormats) {
    const file = `原文件.${format.toUpperCase()}`;
    const response = await upload(app, admin, 'same fixture bytes', file);
    assert.equal(response.status, 202, file);
    const { id } = await response.json();
    assert.equal((await store.version(id))?.filename, file);
    assert.equal((await store.version(id))?.format, format);
    assert.equal(await worker.tick(), true);
    assert.equal((await store.version(id))?.state, 'ready');
    if (format === 'pptx') {
      assert.deepEqual((await store.preview(id)).map(({ text }) => text), ['Title-only slide E202', 'Second slide E203']);
    }
    importedId = id;
  }
  const preview = await request(app, admin, `/api/manage/versions/${importedId}/preview`);
  assert.equal(preview.status, 200);
  assert.equal((await preview.json()).sources[0].section, 'Guide / Import');
  assert.equal((await request(app, admin, `/api/manage/versions/${importedId}/publish`, { method: 'POST' })).status, 204);
  assert.match((await search(app, engineer, 'E201'))[0].text, /Native import code E201/);

  assert.equal((await upload(app, admin, '%PDF-synthetic', 'update.pdf')).status, 202);
  assert.equal(await worker.tick(), true);
  assert.deepEqual(routed, [...nativeFormats, 'cloud-pdf']);
});

test('image upload fills missing metadata and reports specific validation errors', async (t) => {
  const { store } = await fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const filename = '现场截图.png';

  function submit({ key, title, contents = 'image fixture' }: { key?: string; title?: string; contents?: string } = {}) {
    const form = new FormData();
    form.set('library', 'engineering');
    if (key !== undefined) form.set('key', key);
    if (title !== undefined) form.set('title', title);
    form.set('file', new File([contents], filename));
    return request(app, admin, '/api/manage/documents', { method: 'POST', body: form });
  }

  const response = await submit({ key: '', title: '   ' });
  assert.equal(response.status, 202);
  const { id } = await response.json();
  const document = await store.document((await store.version(id))!.documentId);
  assert.equal(document?.title, '现场截图');
  assert.match(document?.key ?? '', /^[a-z0-9][a-z0-9_-]{0,63}$/);
  const repeated = await submit({ key: document?.key });
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).id, id);
  assert.equal((await submit()).status, 202);

  for (const [fields, message] of [
    [{ key: '中文标识' }, /文档标识须以/],
    [{ title: 'x'.repeat(121) }, /文档标题最多/],
    [{ contents: '' }, /请选择非空文件/],
  ] as const) {
    const rejected = await submit(fields);
    assert.equal(rejected.status, 400);
    assert.match((await rejected.json()).error, message);
  }
});

test('a claimed job resumes after the store is reopened', async (t) => {
  const state = await fixture(t);
  const app = await startApp(t, state.store);
  const admin = await login(app, 'admin');
  const version = await (await upload(app, admin, '# Guide\nE102 recovered')).json();
  assert.equal((await state.store.claim())?.id, version.id);
  await state.store.delay(version.id);
  const reopened = await state.reopen();
  await reopened.resumeJobs();
  assert.equal(await createWorker(reopened).tick(), true);
  assert.equal((await reopened.version(version.id))?.state, 'ready');
  assert.equal((await reopened.version(version.id))?.attempts, 1);
  assert.match((await reopened.preview(version.id))[0].text, /recovered/);
});

test('answers default to the configured agent and allow an explicit baseline', async (t) => {
  const { store } = await fixture(t);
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

test('agent query enhancement retrieves scoped auxiliary evidence through HTTP', async (t) => {
  const { store } = await fixture(t);
  const original = 'originalneedle';
  const rewritten = 'rewrittenneedle';
  const stepBack = 'stepbackneedle';
  const hyde = 'hydeneedle';
  const vectorQueries: string[] = [];
  const decisions: { evidence: readonly { id: string; text: string }[]; canRewrite: boolean }[] = [];
  let auxiliaryId = '';
  let wrongLibraryId = '';
  let restrictedId = '';
  const app = await startApp(t, store, {
    queryEnhancement: true,
    vectors: { query: async (query, scope) => {
      vectorQueries.push(query);
      assert.ok(scope.every(({ library }) => library === 'general'));
      return [wrongLibraryId, restrictedId, ...(query === hyde ? [auxiliaryId] : [])];
    } },
    agentDecision: async ({ evidence, canRewrite }) => {
      decisions.push({ evidence, canRewrite });
      if (canRewrite) return { action: 'rewrite', query: rewritten, stepBackQuery: stepBack, hydeDocument: hyde };
      const auxiliary = evidence.find(({ text }) => text.includes('vectoronlyevidence'));
      return { action: 'answer', answer: 'Auxiliary evidence found.', citations: auxiliary ? [auxiliary.id] : [] };
    },
  });
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');

  async function addDocument(library: string, key: string, contents: string, publish: boolean) {
    const form = new FormData();
    form.set('library', library);
    form.set('key', key);
    form.set('title', key);
    form.set('file', new File([contents], `${key}.md`));
    const response = await request(app, admin, '/api/manage/documents', { method: 'POST', body: form });
    assert.equal(response.status, 202);
    const { id } = await response.json();
    assert.equal(await createWorker(store).tick(), true);
    const sources = await store.preview(id);
    if (publish) assert.equal((await request(app, admin, `/api/manage/versions/${id}/publish`, { method: 'POST' })).status, 204);
    return sources;
  }

  const sources = await addDocument('general', 'enhancement', [
    '# Guide', '## Original', original, '## Rewrite', rewritten, '## Step back', stepBack,
    '## Vector evidence', 'vectoronlyevidence', '## HyDE keyword only', hyde,
  ].join('\n\n'), true);
  auxiliaryId = sources.find(({ text }) => text.includes('vectoronlyevidence'))!.id;
  wrongLibraryId = (await addDocument('engineering', 'other-library', '# Other\nwronglibraryevidence', true))[0].id;
  restrictedId = (await addDocument('general', 'unpublished', '# Private\nrestrictedevidence', false))[0].id;

  const response = await request(app, engineer, '/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: original, library: 'general' }),
  });
  assert.equal(response.status, 200);
  const answer = await response.json();
  assert.equal(answer.status, 'answered');
  assert.equal(answer.answer, 'Auxiliary evidence found.');
  assert.equal(answer.agent.searches, 2);
  assert.equal(answer.agent.modelCalls, 2);
  assert.deepEqual(decisions.map(({ canRewrite }) => canRewrite), [true, false]);
  assert.ok(decisions[0].evidence.some(({ text }) => text.includes(original)));
  for (const text of [rewritten, stepBack, 'vectoronlyevidence']) {
    assert.ok(decisions[1].evidence.some((source) => source.text.includes(text)), text);
  }
  for (const query of [original, rewritten, stepBack, hyde]) assert.ok(vectorQueries.includes(query), query);
  assert.equal(answer.retrieval.mode, 'hybrid');
  assert.equal(answer.retrieval.degraded, false);
  assert.ok(answer.sources.some(({ id }: { id: string }) => id === auxiliaryId));
  assert.deepEqual(answer.citations, [{
    number: decisions[1].evidence.find(({ text }) => text.includes('vectoronlyevidence'))!.id,
    url: `/api/sources/${auxiliaryId}`,
  }]);
  assert.equal((await request(app, engineer, answer.citations[0].url)).status, 200);
  assert.doesNotMatch(JSON.stringify({ sources: answer.sources, decisions }), /wronglibraryevidence|restrictedevidence|hydeneedle/);
});

test('intent routing is agent-only and its eval metadata respects document withdrawal', async (t) => {
  const { store } = await fixture(t);
  const fetchLimits: (number | undefined)[] = [];
  let chunkId = '';
  let documentId = '';
  let withdrawDuringDecision = false;
  const app = await startApp(t, store, {
    agentIntentRouting: true,
    agentRetrievalEval: true,
    vectors: { async query(_question, _scope, _signal, limit) { fetchLimits.push(limit); return [chunkId]; } },
    agentDecision: async () => {
      if (withdrawDuringDecision) await store.withdraw(documentId);
      return { action: 'answer', answer: 'Read the index guide.', citations: ['1'] };
    },
  });
  const admin = await login(app, 'admin');
  const reader = await login(app, 'reader');
  const uploaded = await upload(app, admin, '# Index\nThe index is unavailable during maintenance.');
  assert.equal(uploaded.status, 202);
  const { id } = await uploaded.json();
  documentId = (await store.version(id))!.documentId;
  assert.equal(await createWorker(store).tick(), true);
  chunkId = (await store.preview(id))[0].id;
  assert.equal((await request(app, admin, `/api/manage/versions/${id}/publish`, { method: 'POST' })).status, 204);

  const question = 'Why is the index unavailable?';
  const ask = (cookie: string, strategy: 'agent' | 'baseline') => request(app, cookie, '/api/answers', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question, strategy, library: 'engineering', intent: 'exact' }),
  });
  const routed = await (await ask(admin, 'agent')).json();
  assert.equal(routed.status, 'answered');
  assert.equal(routed.agent.intent, 'semantic');
  assert.equal(routed.agent.modelCalls, 1);
  assert.deepEqual(routed.agent.firstSearch, { retrieval: { mode: 'hybrid', degraded: false },
    sources: [{ title: routed.sources[0].title, section: routed.sources[0].section, library: 'engineering' }] });

  const forbidden = await (await ask(reader, 'agent')).json();
  assert.equal(forbidden.status, 'insufficient');
  assert.equal(forbidden.agent.searches, 0);
  assert.equal(forbidden.agent.firstSearch, undefined);
  assert.deepEqual(forbidden.sources, []);

  assert.equal((await (await ask(admin, 'baseline')).json()).agent, undefined);
  assert.equal((await request(app, admin, `/api/search?mode=hybrid&q=${encodeURIComponent(question)}`)).status, 200);
  assert.deepEqual(fetchLimits, [20, 15, 15]);

  withdrawDuringDecision = true;
  const withdrawn = await (await ask(admin, 'agent')).json();
  assert.equal(withdrawn.status, 'insufficient');
  assert.deepEqual(withdrawn.sources, []);
  assert.deepEqual(withdrawn.agent.firstSearch.sources, []);
  assert.doesNotMatch(JSON.stringify(withdrawn), /Engineering guide/);
});

test('an answer in flight does not reveal withdrawn evidence', async (t) => {
  const { store } = await fixture(t);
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
  const documentId = (await store.version(version.id))!.documentId;
  assert.equal((await request(app, admin, `/api/manage/documents/${documentId}/withdraw`, { method: 'POST' })).status, 204);
  resolveAnswer({ answer: 'secret', citations: ['1'] });
  const answer = await (await pending).json();
  assert.equal(answer.status, 'insufficient');
  assert.deepEqual(answer.citations, []);
  assert.doesNotMatch(JSON.stringify(answer), /secret/);
});

test('an error code limits keyword results to the matching version while finding sibling sections', async (t) => {
  const { store } = await fixture(t);
  const app = await startApp(t, store);
  const admin = await login(app, 'admin');
  const engineer = await login(app, 'engineer');
  const body = '# Guide\n\n## E102\n恢复导入队列。\n\n## 恢复结果核对\n青柠查询应返回三条练习记录。';
  const { id } = await (await upload(app, admin, body)).json();
  await createWorker(store).tick();
  await store.publish(id);
  const matching = await search(app, engineer, 'E102 恢复后青柠查询要有多少练习记录？');
  assert.match(matching[0].text, /三条/);
  assert.deepEqual(await search(app, engineer, 'E999 恢复后青柠查询要有多少练习记录？'), []);
});

test('invite registration consumes a current code and only grants general reader access', async (t) => {
  const { store } = await fixture(t);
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
  const { store } = await fixture(t);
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
  await store.publish(version.id);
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
