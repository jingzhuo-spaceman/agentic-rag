import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { requestAnswer } from '../frontend/src/answer-stream.ts';

const input = { question: '测试问题', library: 'docs' };
const answer = { status: 'answered', answer: '处理方法见原文。[1]', sources: [], citations: [{ number: '1', url: '/api/sources/a' }] };
const directReply = { status: 'direct_reply', answer: '你好！', sources: [], citations: [] };
const encoder = new TextEncoder();
const frame = (event, data, newline = '\n') => `event: ${event}${newline}data: ${JSON.stringify(data)}${newline}${newline}`;
const ready = frame('ready', { requestId: 'req-1' });
const sse = (body) => new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
const load = (signal = new AbortController().signal) => requestAnswer(input, signal, () => {});

test('sends one POST and parses split UTF-8, CRLF, comments and multiline data', async (t) => {
  const bytes = encoder.encode('\uFEFF: heartbeat\r\n\r\n' + frame('ready', { requestId: 'req-1' }, '\r\n') +
    frame('progress', { stage: 'searching', attempt: 1 }, '\r') +
    frame('progress', { stage: 'deciding', attempt: 1 }) +
    'event: extra\ndata: not JSON\n\n' +
    frame('progress', { stage: 'requerying', attempt: 2 }, '\r\n') +
    frame('progress', { stage: 'generating', attempt: 2 }) +
    `event: result\r\n${JSON.stringify(answer, null, 2).split('\n').map((line) => `data: ${line}\r\n`).join('')}\r\n`);
  let canceled = false;
  const body = new ReadableStream({
    start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); },
    cancel() { canceled = true; },
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => sse(body));
  const signal = new AbortController().signal;
  const progress = [];
  assert.deepEqual(await requestAnswer(input, signal, (...event) => progress.push(event)), answer);
  assert.deepEqual(progress, [['searching', 1], ['deciding', 1], ['requerying', 2], ['generating', 2]]);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, options] = fetch.mock.calls[0].arguments;
  assert.equal(url, '/api/answers/stream');
  assert.equal(options.method, 'POST');
  assert.equal(options.credentials, 'same-origin');
  assert.equal(options.signal, signal);
  assert.deepEqual(options.headers, { Accept: 'text/event-stream', 'Content-Type': 'application/json' });
  assert.deepEqual(JSON.parse(options.body), input);
  assert.equal(canceled, true);
  assert.equal(body.locked, false);
});

test('emits progress without waiting for an answer and aborts a pending read', async (t) => {
  let canceled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(ready + frame('progress', { stage: 'searching', attempt: 1 }))); },
    cancel() { canceled = true; },
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => sse(body));
  const controller = new AbortController();
  const progress = Promise.withResolvers();
  const pending = requestAnswer(input, controller.signal, progress.resolve);
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  assert.equal(await progress.promise, 'searching');
  assert.equal(body.locked, true);
  controller.abort();
  await rejected;
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(canceled, true);
  assert.equal(body.locked, false);
});

test('accepts a direct reply after deciding progress', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => sse(ready + frame('progress', { stage: 'deciding', attempt: 1 }) + frame('result', directReply)));
  const progress = [];
  assert.deepEqual(await requestAnswer(input, new AbortController().signal, (...event) => progress.push(event)), directReply);
  assert.deepEqual(progress, [['deciding', 1]]);
});

test('delivers answer text while the result frame is still pending', async (t) => {
  let stream;
  const body = new ReadableStream({ start(controller) { stream = controller; } });
  t.mock.method(globalThis, 'fetch', async () => sse(body));
  const first = Promise.withResolvers();
  let preview = '';
  const result = requestAnswer(input, new AbortController().signal, () => {}, (delta) => {
    preview += delta;
    first.resolve();
  });
  stream.enqueue(encoder.encode(ready + frame('answer_delta', { text: '处理方法' })));
  await first.promise;
  assert.equal(preview, '处理方法');
  stream.enqueue(encoder.encode(frame('answer_delta', { text: '见原文。[1]' }) + frame('result', answer)));
  stream.close();
  assert.deepEqual(await result, answer);
  assert.equal(preview, answer.answer);
});

test('accepts a direct reply from the JSON fallback', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (url) => url === '/api/answers/stream'
    ? Response.json({ error: '未找到页面或接口' }, { status: 404 })
    : Response.json(directReply));
  assert.deepEqual(await load(), directReply);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), ['/api/answers/stream', '/api/answers']);
});

test('treats failed as terminal, surfaces its code and request ID, and cancels the reader', async (t) => {
  let canceled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode(ready + frame('failed', { code: 'service_unavailable', requestId: 'req-1' }))); },
    cancel() { canceled = true; },
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => sse(body));
  await assert.rejects(load(), /service_unavailable.*req-1/);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(canceled, true);
  assert.equal(body.locked, false);
});

test('reports premature EOF even if all result data except the event delimiter arrived', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => sse(ready + frame('result', answer).slice(0, -1)));
  await assert.rejects(load(), /中断.*req-1/);
  assert.equal(fetch.mock.callCount(), 1);
});

test('surfaces a pre-stream HTTP error without retrying', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ error: '请先登录' }, { status: 401 }));
  await assert.rejects(load(), { message: '请先登录' });
  assert.equal(fetch.mock.callCount(), 1);
});

test('rejects a non-stream success response or a malformed result', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(answer));
  await assert.rejects(load(), /未返回问答进度流/);
  fetch.mock.mockImplementation(async () => sse(ready + frame('result', { status: 'answered' })));
  await assert.rejects(load(), /响应格式无效/);
});
