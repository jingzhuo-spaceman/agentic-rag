import type { Source } from '../database/knowledge-store.ts';
import { OperationalError } from '../runtime/observability.ts';

export type Reranker = (query: string, candidates: readonly Source[], signal: AbortSignal) => Promise<readonly number[]>;

const invalidOutput = () => new OperationalError('invalid_output', 'OpenRouter reranking failed');

export function openRouterReranker(
  { apiKey, model }: { apiKey: string; model: string },
  fetcher: typeof fetch = fetch,
): Reranker {
  return async (query, candidates, signal) => {
    try {
      if (signal.aborted) throw new DOMException('Reranking aborted', 'AbortError');
      if (candidates.length === 0) return [];
      const response = await fetcher('https://openrouter.ai/api/v1/rerank', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, query,
          documents: candidates.map(({ title, section, text }) => [title, section, text].filter(Boolean).join('\n')),
          top_n: candidates.length,
        }),
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new OperationalError('unavailable', 'OpenRouter reranking failed');
      }
      const body: unknown = await response.json().catch(() => { throw invalidOutput(); });
      if (typeof body !== 'object' || body === null || !('results' in body) ||
          !Array.isArray(body.results) || body.results.length !== candidates.length) throw invalidOutput();
      const indices: number[] = [];
      const seen = new Set<number>();
      for (const result of body.results) {
        if (typeof result !== 'object' || result === null) throw invalidOutput();
        const { index, relevance_score: score } = result as { index?: unknown; relevance_score?: unknown };
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= candidates.length ||
            seen.has(index) || typeof score !== 'number' || !Number.isFinite(score)) throw invalidOutput();
        seen.add(index);
        indices.push(index);
      }
      // Preserve provider ranking, including its ordering of equal scores.
      return indices;
    } catch (error) {
      if (signal.aborted) throw new DOMException('Reranking aborted', 'AbortError');
      if (error instanceof OperationalError) throw error;
      throw new OperationalError('unavailable', 'OpenRouter reranking failed');
    }
  };
}
