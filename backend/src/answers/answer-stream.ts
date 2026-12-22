import type { Response } from 'express';
import { once } from 'node:events';
import type { AnswerProgress } from './agent.ts';

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function openAnswerStream(response: Response, requestId: string, signal: AbortSignal) {
  // A response can close without the request abort signal firing immediately
  // (for example when a proxy drops a slow connection). Use a delivery-local
  // signal so a pending backpressure wait is cancelled with the socket.
  const delivery = new AbortController();
  const open = () => !signal.aborted && !response.destroyed && !response.writableEnded;
  const write = (text: string) => {
    if (!open()) return false;
    response.write(text);
    return true;
  };

  response.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();
  write(frame('ready', { requestId }));

  // The graph emits only a bounded number of stages. Never queue periodic writes behind a slow client.
  const heartbeat = setInterval(() => {
    if (!response.writableNeedDrain) write(': heartbeat\n\n');
  }, 10_000);
  heartbeat.unref();
  const dispose = () => {
    clearInterval(heartbeat);
    delivery.abort();
    response.off('close', dispose);
    response.off('finish', dispose);
  };
  response.once('close', dispose);
  response.once('finish', dispose);

  const end = (event: 'result' | 'failed', data: unknown) => {
    dispose();
    if (open()) response.end(frame(event, data));
  };
  return {
    progress: (event: AnswerProgress) => write(frame('progress', event)),
    delta: async (text: string, deliverySignal: AbortSignal) => {
      deliverySignal.throwIfAborted();
      if (!open()) return false;
      if (!response.write(frame('answer_delta', { text }))) {
        const drainSignal = AbortSignal.any([deliverySignal, delivery.signal]);
        await once(response, 'drain', { signal: drainSignal });
      }
      return open();
    },
    result: (answer: unknown) => end('result', answer),
    fail: (code: 'session_expired' | 'answer_failed') => end('failed', { code, requestId }),
    dispose,
  };
}
