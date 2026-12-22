import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Source } from '../src/database/knowledge-store.ts';
import { openRouterReranker } from '../src/integrations/reranker.ts';

const candidates: Source[] = [
  { id: 'private-id-1', library: 'private-library', title: 'First', section: 'Overview', text: 'First text' },
  { id: 'private-id-2', library: 'private-library', title: 'Second', section: '', text: 'Second text' },
];

test('sends source content and returns the provider ranking', async () => {
  const controller = new AbortController();
  const fetcher: typeof fetch = async (url, options) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/rerank');
    assert.equal(options?.method, 'POST');
    assert.deepEqual(options?.headers, { Authorization: 'Bearer secret', 'Content-Type': 'application/json' });
    assert.equal(options?.signal, controller.signal);
    assert.deepEqual(JSON.parse(options?.body as string), {
      model: 'model', query: 'question', documents: ['First\nOverview\nFirst text', 'Second\nSecond text'], top_n: 2,
    });
    return Response.json({ results: [{ index: 1, relevance_score: 0.5 }, { index: 0, relevance_score: 0.5 }] });
  };
  assert.deepEqual(await openRouterReranker({ apiKey: 'secret', model: 'model' }, fetcher)('question', candidates, controller.signal), [1, 0]);
});

test('rejects HTTP, transport and malformed responses without exposing details', async () => {
  const responses: unknown[] = [
    {}, { results: [] }, { results: [{ index: 0, relevance_score: 1 }, { index: 0, relevance_score: 0 }] },
    { results: [{ index: 0, relevance_score: 1 }, { index: 2, relevance_score: 0 }] },
    { results: [{ index: 0.5, relevance_score: 1 }, { index: 1, relevance_score: 0 }] },
    { results: [{ index: 0, relevance_score: 'secret' }, { index: 1, relevance_score: 0 }] },
    { results: [{ index: 0, relevance_score: null }, { index: 1, relevance_score: 0 }] },
  ];
  const fetchers: [typeof fetch, string][] = [
    ...responses.map((body): [typeof fetch, string] => [async () => Response.json(body), 'invalid_output']),
    [async () => new Response('secret response body', { status: 403 }), 'unavailable'],
    [async () => new Response('secret invalid JSON'), 'invalid_output'],
    [async () => { throw new Error('secret transport error'); }, 'unavailable'],
    [async () => ({ ok: true, json: async () => ({ results: [{ index: 0, relevance_score: Infinity }, { index: 1, relevance_score: 0 }] }) }) as Response,
      'invalid_output'],
  ];
  for (const [fetcher, reason] of fetchers) {
    await assert.rejects(openRouterReranker({ apiKey: 'secret', model: 'model' }, fetcher)('query', candidates, new AbortController().signal),
      { message: 'OpenRouter reranking failed', reason });
  }
});

test('handles empty candidates and cancellation', async () => {
  const controller = new AbortController();
  const fetcher: typeof fetch = async (_url, options) => new Promise((_resolve, reject) => {
    options?.signal?.addEventListener('abort', () => reject(new Error('private abort reason')));
  });
  const rerank = openRouterReranker({ apiKey: 'secret', model: 'model' }, fetcher);
  assert.deepEqual(await rerank('query', [], controller.signal), []);
  const pending = rerank('query', candidates, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError', message: 'Reranking aborted' });
  await assert.rejects(rerank('query', [], controller.signal), { name: 'AbortError', message: 'Reranking aborted' });
});
