import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorizedScrape, Observability, OperationalError } from '../src/runtime/observability.ts';

test('first progress and completion are counted once without request IDs in metrics', async () => {
  const entries: Record<string, unknown>[] = [];
  const observability = new Observability((entry) => entries.push(entry));
  const trace = observability.startAnswer('request-id-for-logs', 'sse', 'agent');
  assert.match(observability.render(), /rag_answer_in_flight\{transport="sse"\} 1/);
  trace.progress();
  trace.progress();
  const signal = new AbortController().signal;
  await assert.rejects(trace.measure('model_decide', 1, signal, async () => {
    throw new OperationalError('timeout', 'private provider response');
  }));
  trace.retrieval('hybrid', 'keyword', 'unavailable');
  trace.finish('generation_unavailable', 'timeout');
  trace.finish('failed');

  const text = observability.render();
  assert.match(text, /rag_answer_in_flight\{transport="sse"\} 0/);
  assert.match(text, /rag_answer_first_progress_seconds_count\{strategy="agent"\} 1/);
  assert.match(text, /rag_answer_requests_total\{transport="sse",strategy="agent",outcome="generation_unavailable"\} 1/);
  assert.match(text, /rag_answer_stage_errors_total\{stage="model_decide",reason="timeout"\} 1/);
  assert.match(text, /rag_retrieval_total\{mode="hybrid",outcome="degraded"\} 1/);
  assert.ok(!text.includes('request-id-for-logs'));
  assert.ok(entries.every((entry) => entry.requestId === 'request-id-for-logs'));
  assert.ok(!JSON.stringify(entries).includes('private provider response'));
  assert.equal(entries.filter((entry) => entry.event === 'answer.complete').length, 1);
});

test('cancelled requests and failed batches do not advance successful index work', () => {
  const observability = new Observability(() => { throw new Error('unavailable log transport'); });
  observability.startAnswer('test', 'json', 'baseline').finish('cancelled', 'cancelled');
  observability.index('vector', true);
  observability.backlog('vector', 10, 1200);
  observability.batch('vector', { batchRunId: 'first', outcome: 'failed', durationSeconds: 2, items: 8 });
  assert.doesNotMatch(observability.render(), /rag_index_last_success_timestamp_seconds/);
  observability.batch('vector', { batchRunId: 'private-batch-id', outcome: 'succeeded', durationSeconds: 1, items: 8 });
  const text = observability.render();
  assert.match(text, /rag_answer_requests_total\{transport="json",strategy="baseline",outcome="cancelled"\} 1/);
  assert.match(text, /rag_index_backlog\{worker="vector"\} 10/);
  assert.match(text, /rag_index_oldest_pending_timestamp_seconds\{worker="vector"\} 1200/);
  assert.match(text, /rag_index_items_total\{worker="vector"\} 8/);
  assert.match(text, /rag_index_batch_duration_seconds_bucket\{worker="vector",outcome="failed",le="\+Inf"\} 1/);
  assert.doesNotMatch(text, /private-batch-id/);
});

test('scrape authentication rejects missing, wrong and non-Bearer credentials', () => {
  assert.equal(authorizedScrape('opaque', 'Bearer opaque'), true);
  for (const header of [undefined, 'Bearer', 'Bearer nope', 'Bearer opaqua', 'Basic opaque']) {
    assert.equal(authorizedScrape('opaque', header), false);
  }
});

test('rerank metrics count successful, skipped and classified fallback outcomes separately', () => {
  const observability = new Observability();
  observability.rerank('applied');
  observability.rerank('skipped');
  observability.rerank('fallback', 'timeout');
  observability.rerank('fallback', 'invalid_output');
  const text = observability.render();
  assert.match(text, /rag_rerank_total\{outcome="applied"\} 1/);
  assert.match(text, /rag_rerank_total\{outcome="skipped"\} 1/);
  assert.match(text, /rag_rerank_total\{outcome="fallback"\} 2/);
  assert.match(text, /rag_rerank_failures_total\{reason="timeout"\} 1/);
  assert.match(text, /rag_rerank_failures_total\{reason="invalid_output"\} 1/);
});
