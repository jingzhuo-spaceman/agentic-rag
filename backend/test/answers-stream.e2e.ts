import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createApplication } from '../src/application.ts';
import { KnowledgeStore } from '../src/database/knowledge-store.ts';
import { createWorker } from '../src/documents/ingestion-worker.ts';
import { Observability, OperationalError } from '../src/runtime/observability.ts';
import type { RuntimeOptions } from '../src/runtime/runtime.module.ts';
import { testDatabase } from './postgres-test.ts';

const password = 'stream-test-password';
const question = 'E102';
const privateText = 'confidential calibration instructions';
const modelAnswer = { answer: 'Model saw confidential calibration instructions.', citations: ['1'] };
const deadline = { timeout: 10_000 };

async function fixture(t: TestContext, options: RuntimeOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rag-stream-test-'));
  const store = await KnowledgeStore.open(dir, await testDatabase(t));
  const cleanup = new AbortController();
  let app: Awaited<ReturnType<typeof createApplication>> | undefined;
  t.after(async () => {
    cleanup.abort();
    try { await app?.close(); }
    finally { await store.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  await store.createUser('admin', password, { general: 'admin', engineering: 'admin' });
  await store.createUser('engineer', password, { general: 'reader', engineering: 'reader' });
  app = await createApplication({ ...options, store });
  await app.listen(0, '127.0.0.1');
  const base = await app.getUrl();

  function request(path: string, cookie?: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const signal = AbortSignal.any([cleanup.signal, t.signal, ...(init.signal ? [init.signal] : [])]);
    return fetch(`${base}${path}`, { ...init, headers, signal });
  }
  function post(path: string, input: unknown, cookie?: string, signal?: AbortSignal) {
    return request(path, cookie, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input), signal,
    });
  }
  async function login(username: string) {
    const response = await post('/api/session', { username, password });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie');
    assert.ok(cookie);
    await response.json();
    return cookie.split(';')[0];
  }
  async function publish(cookie: string) {
    const body = new FormData();
    body.set('library', 'engineering');
    body.set('key', 'guide');
    body.set('title', 'Engineering guide');
    body.set('file', new File([`# Guide\n${question} ${privateText}`], 'guide.md'));
    const upload = await request('/api/manage/documents', cookie, { method: 'POST', body });
    assert.equal(upload.status, 202);
    const { id } = await upload.json();
    assert.equal(await createWorker(store).tick(), true);
    assert.equal((await request(`/api/manage/versions/${id}/publish`, cookie, { method: 'POST' })).status, 204);
    const version = await store.version(id);
    assert.ok(version);
    return version.documentId;
  }

  return { login, post, publish, request };
}

async function* readFrames(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) {
        assert.equal(buffer + decoder.decode(), '', 'incomplete SSE frame at EOF');
        return;
      }
      buffer += decoder.decode(chunk.value, { stream: true });
      for (let boundary; (boundary = /\r?\n\r?\n/.exec(buffer));) {
        const lines = buffer.slice(0, boundary.index).split(/\r?\n/);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = lines.filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, ''));
        if (data.length === 0) continue; // Heartbeats are SSE comments.
        const event = lines.find((line) => line.startsWith('event:'))?.slice(6).trim();
        assert.ok(event, 'SSE data must have an event name');
        const payload: unknown = JSON.parse(data.join('\n'));
        assert.ok(payload && typeof payload === 'object' && !Array.isArray(payload));
        yield { event, data: payload as Record<string, unknown> };
      }
    }
  } finally {
    reader.releaseLock();
  }
}

async function openStream(response: Response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^text\/event-stream(?:;|$)/i);
  const requestId = response.headers.get('x-request-id');
  assert.ok(requestId);
  assert.ok(response.body);
  const frames = readFrames(response.body);
  const next = async (event: string) => {
    const frame = await frames.next();
    assert.equal(frame.done, false, `expected ${event} before EOF`);
    assert.equal(frame.value.event, event);
    return frame.value.data;
  };
  assert.deepEqual(await next('ready'), { requestId });
  return { requestId, next, frames };
}

test('SSE sends agent progress before the model finishes and preserves JSON answers and feedback', deadline, async (t) => {
  const entered = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  const logs: Record<string, unknown>[] = [];
  const longAnswer = `${modelAnswer.answer}\n${'请按原文操作。'.repeat(20)}`;
  const metricsToken = 'test-metrics-token';
  const app = await fixture(t, {
    metricsToken,
    observability: new Observability((entry) => logs.push(entry)),
    agentDecision: async ({ evidence }) => {
      entered.resolve(evidence.map(({ text }) => text).join('\n'));
      await release.promise;
      return { action: 'answer', ...modelAnswer, answer: longAnswer };
    },
  });
  const admin = await app.login('admin');
  await app.publish(admin);
  const input = { question: `${question} stream-query-marker`, strategy: 'agent' };
  let stream: Awaited<ReturnType<typeof openStream>>;
  try {
    stream = await openStream(await app.post('/api/answers/stream', input, admin));
    assert.deepEqual(await stream.next('progress'), { stage: 'searching', attempt: 1 });
    assert.deepEqual(await stream.next('progress'), { stage: 'deciding', attempt: 1 });
    assert.ok((await entered.promise).includes(privateText));
  } finally {
    release.resolve();
  }
  const chunks = [];
  let item = await stream.frames.next();
  while (!item.done && item.value.event === 'answer_delta') {
    assert.equal(typeof item.value.data.text, 'string');
    chunks.push(item.value.data.text);
    item = await stream.frames.next();
  }
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), longAnswer);
  assert.ok(!item.done);
  assert.equal(item.value.event, 'result');
  const { answerId, ...answer } = item.value.data;
  assert.equal((await stream.frames.next()).done, true, 'result must be the last event');
  assert.equal(answer.status, 'answered');
  assert.equal(answer.answer, longAnswer);
  assert.ok(typeof answerId === 'string' && answerId);
  const sources = answer.sources as { url: string }[];
  assert.equal(sources.length, 1);
  assert.deepEqual(answer.citations, [{ number: '1', url: sources[0].url }]);
  assert.equal((await app.request(sources[0].url, admin)).status, 200);
  assert.equal((await app.post(`/api/answers/${answerId}/feedback`, { rating: 'helpful' }, admin)).status, 204);

  assert.equal((await app.request('/metrics')).status, 401);
  const metrics = await app.request('/metrics', undefined, { headers: { authorization: `Bearer ${metricsToken}` } });
  assert.equal(metrics.status, 200);
  const samples = (await metrics.text()).split(/\r?\n/);
  assert.ok(samples.includes('rag_answer_requests_total{transport="sse",strategy="agent",outcome="answered"} 1'));
  assert.ok(samples.includes('rag_answer_first_progress_seconds_count{strategy="agent"} 1'));
  assert.ok(logs.every((entry) => entry && typeof entry === 'object' && !Array.isArray(entry)));
  assert.ok(logs.some((entry) => entry.requestId === stream.requestId), 'expected logs correlated to X-Request-Id');
  assert.doesNotMatch(JSON.stringify(logs), /stream-query-marker|confidential calibration|test-metrics-token/);

  const json = await app.post('/api/answers', input, admin);
  assert.equal(json.status, 200);
  assert.match(json.headers.get('content-type') ?? '', /^application\/json(?:;|$)/i);
  const { answerId: jsonId, ...jsonAnswer } = await json.json();
  assert.ok(typeof jsonId === 'string' && jsonId);
  assert.notEqual(jsonId, answerId);
  assert.deepEqual(jsonAnswer, answer);
});

test('SSE validates authorization, input and agent availability before opening the stream', deadline, async (t) => {
  const app = await fixture(t);
  const admin = await app.login('admin');
  for (const [input, cookie, status] of [
    [{ question }, undefined, 401],
    [{ question: ' ' }, admin, 400],
    [{ question, strategy: 'agent' }, admin, 503],
  ] as const) {
    const response = await app.post('/api/answers/stream', input, cookie);
    assert.equal(response.status, status);
    assert.match(response.headers.get('content-type') ?? '', /^application\/json(?:;|$)/i);
    const { error } = await response.json();
    assert.ok(typeof error === 'string' && error);
  }
  assert.equal((await app.request('/metrics')).status, 404);
});

test('SSE retains keyword evidence on vector degradation and logs a model timeout separately', deadline, async (t) => {
  const logs: Record<string, unknown>[] = [];
  const token = 'fault-test-token';
  const app = await fixture(t, {
    metricsToken: token,
    observability: new Observability((entry) => logs.push(entry)),
    vectors: { query: async () => { throw new OperationalError('unavailable', 'private vector error'); } },
    answerer: async () => { throw new OperationalError('timeout', 'private model error'); },
  });
  const admin = await app.login('admin');
  await app.publish(admin);
  const stream = await openStream(await app.post('/api/answers/stream', { question, strategy: 'baseline' }, admin));
  await stream.next('progress');
  await stream.next('progress');
  const result = await stream.next('result');
  assert.equal(result.status, 'generation_unavailable');
  assert.deepEqual(result.retrieval, { mode: 'keyword', degraded: true });
  assert.equal((result.sources as unknown[]).length, 1);
  assert.equal((await stream.frames.next()).done, true);

  const trace = logs.filter(({ requestId }) => requestId === stream.requestId);
  assert.ok(trace.some(({ event, reason, outcome }) => event === 'answer.retrieval' && reason === 'unavailable' && outcome === 'degraded'));
  assert.ok(trace.some(({ event, stage, reason }) => event === 'answer.stage' && stage === 'model_generate' && reason === 'timeout'));
  assert.doesNotMatch(JSON.stringify(trace), /private vector error|private model error/);

  const metrics = await app.request('/metrics', undefined, { headers: { authorization: `Bearer ${token}` } });
  const samples = (await metrics.text()).split('\n');
  assert.ok(samples.includes('rag_answer_stage_errors_total{stage="model_generate",reason="timeout"} 1'));
  assert.ok(samples.includes('rag_retrieval_total{mode="hybrid",outcome="degraded"} 1'));
});

test('aborting an open SSE stream cancels in-flight generation', deadline, async (t) => {
  const entered = Promise.withResolvers<AbortSignal>();
  const cancelled = Promise.withResolvers<void>();
  const app = await fixture(t, {
    answerer: async (_question, _evidence, signal) => {
      assert.ok(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => { cancelled.resolve(); reject(signal.reason); }, { once: true });
        entered.resolve(signal);
      });
    },
  });
  const admin = await app.login('admin');
  await app.publish(admin);
  const controller = new AbortController();
  const stream = await openStream(await app.post('/api/answers/stream', { question, strategy: 'baseline' }, admin, controller.signal));
  assert.deepEqual(await stream.next('progress'), { stage: 'searching', attempt: 1 });
  assert.deepEqual(await stream.next('progress'), { stage: 'generating', attempt: 1 });
  const signal = await entered.promise;
  assert.equal(signal.aborted, false);
  const pending = stream.frames.next();
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cancelled.promise;
  assert.equal(signal.aborted, true);
});

for (const change of ['withdrawal', 'logout'] as const) {
  test(`SSE does not disclose evidence after ${change} during generation`, deadline, async (t) => {
    const entered = Promise.withResolvers<string>();
    const release = Promise.withResolvers<typeof modelAnswer>();
    const app = await fixture(t, {
      agentDecision: async ({ evidence }) => {
        entered.resolve(evidence.map(({ text }) => text).join('\n'));
        return { action: 'answer', ...await release.promise };
      },
    });
    const admin = await app.login('admin');
    const engineer = await app.login('engineer');
    const documentId = await app.publish(admin);
    let stream: Awaited<ReturnType<typeof openStream>>;
    try {
      stream = await openStream(await app.post('/api/answers/stream', { question, strategy: 'agent' }, engineer));
      assert.deepEqual(await stream.next('progress'), { stage: 'searching', attempt: 1 });
      assert.deepEqual(await stream.next('progress'), { stage: 'deciding', attempt: 1 });
      assert.ok((await entered.promise).includes(privateText));
      const changed = change === 'withdrawal'
        ? await app.request(`/api/manage/documents/${documentId}/withdraw`, admin, { method: 'POST' })
        : await app.request('/api/session', engineer, { method: 'DELETE' });
      assert.equal(changed.status, 204);
    } finally {
      release.resolve(modelAnswer);
    }
    if (change === 'withdrawal') {
      const result = await stream.next('result');
      assert.equal(result.status, 'insufficient');
      assert.deepEqual(result.sources, []);
      assert.deepEqual(result.citations, []);
      assert.doesNotMatch(JSON.stringify(result), /confidential calibration|\/api\/sources\//);
    } else {
      const failed = await stream.next('failed');
      assert.ok(typeof failed.code === 'string' && failed.code);
      assert.deepEqual(failed, { code: failed.code, requestId: stream.requestId });
    }
    assert.equal((await stream.frames.next()).done, true, 'expected exactly one terminal event');
  });
}
