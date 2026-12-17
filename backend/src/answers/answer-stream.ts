import type { Response } from 'express';
import type { AnswerProgress } from './agent.ts';

const frame = (event: string, data: unknown) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

export function openAnswerStream(response: Response, requestId: string, signal: AbortSignal) {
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
    response.off('close', dispose);
  };
  response.once('close', dispose);

  const end = (event: 'result' | 'failed', data: unknown) => {
    dispose();
    if (open()) response.end(frame(event, data));
  };
  return {
    progress: (event: AnswerProgress) => write(frame('progress', event)),
    result: (answer: unknown) => end('result', answer),
    fail: (code: 'session_expired' | 'answer_failed') => end('failed', { code, requestId }),
    dispose,
  };
}
