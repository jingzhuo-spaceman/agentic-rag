import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openRouterModel } from '../src/integrations/models.ts';

function streamResponse(chunks: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

test('OpenRouter adapter is provider-neutral and streams answer text while validating JSON', async (t) => {
  let body: Record<string, unknown> | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return streamResponse(['{"answer":"冷却模块', '未启动。[1]","citations":["1"]}']);
  });
  const chunks: string[] = [];
  const model = openRouterModel({ apiKey: 'test-key', model: 'nvidia/nemotron-3.5-super-vl:free' });
  const answer = await model.answer('E740 是什么？', [{ id: '1', text: 'E740 表示冷却模块未启动。' }], undefined, (text) => chunks.push(text));
  assert.deepEqual(answer, { answer: '冷却模块未启动。[1]', citations: ['1'] });
  assert.equal(chunks.join(''), '冷却模块未启动。[1]');
  assert.equal(body?.model, 'nvidia/nemotron-3.5-super-vl:free');
  assert.equal(body?.stream, true);
  assert.equal((body?.response_format as { type?: string }).type, 'json_schema');
  assert.match(String((body?.messages as Array<{ content: string }>)[0].content), /provided evidence/i);
});

test('OpenRouter adapter rejects a citation outside the evidence', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => streamResponse(['{"answer":"unsupported","citations":["9"]}']));
  const model = openRouterModel({ apiKey: 'test-key', model: 'test-model' });
  await assert.rejects(model.answer('question', [{ id: '1', text: 'evidence' }]), { reason: 'invalid_output' });
});

test('OpenRouter planner normalizes an omitted social reply subtype only for obvious social messages', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => streamResponse(['{"action":"respond","reply":"","field":"","question":"","query":""}']));
  const model = openRouterModel({ apiKey: 'test-key', model: 'test-model' });
  assert.deepEqual(await model.plan({ question: '你好' }), { action: 'respond', reply: 'greeting' });
  assert.deepEqual(await model.plan({ question: '谢谢' }), { action: 'respond', reply: 'thanks' });
  await assert.rejects(model.plan({ question: '报销金额是多少？' }), { reason: 'invalid_output' });
});
