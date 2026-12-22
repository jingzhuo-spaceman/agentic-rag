import type { Answer } from './shared.js';

const stages = ['searching', 'deciding', 'requerying', 'generating'] as const;
export type AnswerStage = typeof stages[number];
type AnswerInput = { question: string; library?: string; strategy?: 'baseline' | 'agent'; conversationId?: string };
type Progress = (stage: AnswerStage, attempt: number) => void;

export async function requestAnswer(input: AnswerInput, signal: AbortSignal, onProgress: Progress,
  onAnswerDelta?: (text: string) => void): Promise<Answer> {
  const response = await fetch('/api/answers/stream', {
    method: 'POST', credentials: 'same-origin', signal,
    headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null);
    signal.throwIfAborted();
    if (response.status === 404 && isObject(data) && data.error === '未找到页面或接口') {
      const fallback = await fetch('/api/answers', {
        method: 'POST', credentials: 'same-origin', signal,
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
      });
      const result: unknown = await fallback.json().catch(() => null);
      signal.throwIfAborted();
      if (!fallback.ok) throw new Error(isObject(result) && typeof result.error === 'string' ? result.error : `请求失败 (${fallback.status})`);
      if (!isObject(result) || !isAnswer(result)) throw invalidEvent();
      return result;
    }
    const message = isObject(data) && typeof data.error === 'string' ? data.error : `请求失败 (${response.status})`;
    throw new Error(message);
  }
  if (!response.body || response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'text/event-stream') {
    await response.body?.cancel().catch(() => undefined);
    throw new Error('服务器未返回问答进度流。');
  }

  let requestId: string | undefined;
  for await (const { event, data } of readEvents(response.body, signal)) {
    signal.throwIfAborted();
    if (event !== 'ready' && event !== 'progress' && event !== 'answer_delta' && event !== 'result' && event !== 'failed') continue;
    const payload = parseObject(data);
    if (event === 'answer_delta') {
      if (typeof payload.text !== 'string' || !payload.text) throw invalidEvent();
      onAnswerDelta?.(payload.text);
      continue;
    }
    if (event === 'result') {
      if (!isAnswer(payload)) throw invalidEvent();
      return payload;
    }
    if (event === 'progress') {
      const stage = stages.find((value) => value === payload.stage);
      if (!stage || typeof payload.attempt !== 'number' || !Number.isInteger(payload.attempt)) throw invalidEvent();
      onProgress(stage, payload.attempt);
      continue;
    }
    if (typeof payload.requestId !== 'string' || !payload.requestId) throw invalidEvent();
    requestId = payload.requestId;
    if (event === 'failed') {
      if (typeof payload.code !== 'string' || !payload.code) throw invalidEvent();
      throw new Error(`问答请求失败（${payload.code}，请求编号：${requestId}）。`);
    }
  }
  throw new Error(`问答连接在返回结果前已中断${requestId ? `（请求编号：${requestId}）` : ''}。`);
}

async function* readEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let line = '';
  let previousCR = false;
  let event = '';
  let data: string[] = [];
  let cancellation: Promise<void> | undefined;
  const cancel = () => cancellation ??= reader.cancel().catch(() => undefined);
  const abort = () => { void cancel(); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) return; // An event without its terminating blank line is incomplete.
      const chunk = decoder.decode(value, { stream: true });
      if (!chunk) continue;
      // A CRLF pair can be split across reads; the CR already ended its line.
      let offset = previousCR && chunk.startsWith('\n') ? 1 : 0;
      previousCR = chunk.endsWith('\r');
      for (const ending of chunk.matchAll(/\r\n?|\n/g)) {
        if (ending.index < offset) continue;
        line += chunk.slice(offset, ending.index);
        offset = ending.index + ending[0].length;
        if (!line) {
          if (data.length) yield { event, data: data.join('\n') };
          event = '';
          data = [];
        } else if (!line.startsWith(':')) {
          const colon = line.indexOf(':');
          const field = colon < 0 ? line : line.slice(0, colon);
          const text = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
          if (field === 'event') event = text;
          if (field === 'data') data.push(text);
        }
        line = '';
      }
      line += chunk.slice(offset);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    await cancel();
    reader.releaseLock();
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isAnswer(value: Record<string, unknown>): value is Answer {
  return (value.conversationId === undefined || (typeof value.conversationId === 'string' && value.conversationId.length > 0)) &&
    Array.isArray(value.sources) && (value.status === 'answered' || value.status === 'insufficient' ||
    value.status === 'generation_unavailable' || value.status === 'clarification_required' || value.status === 'direct_reply');
}

function invalidEvent() { return new Error('问答进度响应格式无效。'); }

function parseObject(data: string): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(data); } catch { throw invalidEvent(); }
  if (!isObject(value)) throw invalidEvent();
  return value;
}
