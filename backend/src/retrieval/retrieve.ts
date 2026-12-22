import { addAbortListener } from 'node:events';
import type { KnowledgeStore, Source, VectorScope } from '../database/knowledge-store.ts';
import type { Reranker } from '../integrations/reranker.ts';
import { failureReason, type FailureReason } from '../runtime/observability.ts';
import { retrievalProfiles, type RetrievalIntent } from './intent.ts';
import { errorCodes } from './keywords.ts';

export type RetrievalMode = 'keyword' | 'vector' | 'hybrid';
export type VectorSearch = {
  query: (question: string, scope: readonly VectorScope[], signal?: AbortSignal, limit?: number) => Promise<string[]>;
};

const defaultProfile = retrievalProfiles.balanced;
const resultLimit = 5;
const candidateLimit = 20;
export type RerankStatus = 'applied' | 'fallback' | 'skipped';

type SearchStore = Pick<KnowledgeStore, 'search' | 'vectorScope' | 'sources'>;
type SearchRequest = {
  username: string; query: string; library: string | null; mode: RetrievalMode;
  signal?: AbortSignal; intent?: RetrievalIntent; vectorInput?: string;
  onDegraded?: (error: unknown) => void;
  onRerank?: (status: RerankStatus, reason?: FailureReason) => void;
};

export function fusedRanks(lists: readonly { ids: readonly string[]; weight: number }[]) {
  const scores = new Map<string, number>();
  for (const { ids, weight } of lists) {
    for (const [rank, id] of [...new Set(ids)].entries()) {
      scores.set(id, (scores.get(id) ?? 0) + weight / (61 + rank));
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

async function retrieveCandidates(
  store: SearchStore, request: SearchRequest, vectors: VectorSearch | undefined, limit: number,
): Promise<{ sources: Source[]; retrieval: { mode: RetrievalMode; degraded: boolean } }> {
  const { username, query, library, mode, signal, intent, vectorInput } = request;
  signal?.throwIfAborted();
  const profile = mode === 'hybrid' && intent ? retrievalProfiles[intent] : defaultProfile;
  const keyword = (limit: number = defaultProfile.keywordLimit) => store.search(username, query, library, limit);
  if (mode === 'keyword') return { sources: (await keyword()).slice(0, resultLimit), retrieval: { mode, degraded: false } };

  const scope = await store.vectorScope(username, library);
  if (!scope.length) return { sources: [], retrieval: { mode, degraded: !vectors } };
  try {
    if (!vectors) throw new Error('Vector backend is unavailable');
    const candidates = await vectors.query(vectorInput ?? query, scope, signal, profile.vectorLimit);
    signal?.throwIfAborted();
    // Error-code queries only admit vectors corroborated by the scoped keyword search.
    const isCode = errorCodes(query).length > 0;
    const keywordIds = mode === 'hybrid' || isCode ? (await keyword(profile.keywordLimit)).map(({ id }) => id) : [];
    const vectorIds = isCode ? candidates.filter((id) => keywordIds.includes(id)) : candidates;
    const ranked = mode === 'hybrid' ? fusedRanks([
      { ids: keywordIds, weight: profile.keywordWeight }, { ids: vectorIds, weight: profile.vectorWeight },
    ]) : [...new Set(vectorIds)];
    const sources = (await store.sources(username, ranked)).filter((source) => library === null || source.library === library).slice(0, limit);
    return { sources, retrieval: { mode, degraded: false } };
  } catch (error) {
    signal?.throwIfAborted();
    request.onDegraded?.(error);
    if (mode === 'vector') return { sources: [], retrieval: { mode, degraded: true } };
    return { sources: (await keyword()).slice(0, resultLimit), retrieval: { mode: 'keyword', degraded: true } };
  }
}

async function rankCandidates(
  result: Awaited<ReturnType<typeof retrieveCandidates>>, query: string, signal?: AbortSignal, reranker?: Reranker,
): Promise<{ sources: Source[]; status: RerankStatus; reason?: FailureReason }> {
  signal?.throwIfAborted();
  const { sources, retrieval } = result;
  const baseline = sources.slice(0, resultLimit);
  if (!reranker || retrieval.mode !== 'hybrid' || retrieval.degraded || sources.length < 2) {
    return { sources: baseline, status: 'skipped' };
  }
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new DOMException('Rerank deadline exceeded', 'TimeoutError')), 3_000);
  const rerankSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const { promise, reject } = Promise.withResolvers<never>();
  const listener = addAbortListener(rerankSignal, () => reject(rerankSignal.reason));
  try {
    const ranks = await Promise.race([promise, Promise.resolve().then(() => {
      rerankSignal.throwIfAborted();
      return reranker(query, sources, rerankSignal);
    })]);
    rerankSignal.throwIfAborted();
    if (ranks.length === sources.length && new Set(ranks).size === sources.length &&
        [...ranks].every((index) => Number.isInteger(index) && index >= 0 && index < sources.length)) {
      return { sources: ranks.slice(0, resultLimit).map((index) => sources[index]), status: 'applied' };
    }
    return { sources: baseline, status: 'fallback', reason: 'invalid_output' };
  } catch (error) {
    signal?.throwIfAborted();
    return { sources: baseline, status: 'fallback', reason: failureReason(error, rerankSignal) };
  } finally {
    clearTimeout(timer);
    listener[Symbol.dispose]();
  }
}

export async function retrieve(store: SearchStore, request: SearchRequest, vectors?: VectorSearch, reranker?: Reranker) {
  const result = await retrieveCandidates(store, request, vectors, reranker && request.mode === 'hybrid' ? candidateLimit : resultLimit);
  if (!reranker || request.mode !== 'hybrid') return result;
  const ranked = await rankCandidates(result, request.query, request.signal, reranker);
  request.onRerank?.(ranked.status, ranked.reason);
  return { sources: ranked.sources, retrieval: result.retrieval };
}

export async function compareReranking(
  store: SearchStore, request: SearchRequest & { intent: RetrievalIntent }, vectors: VectorSearch | undefined, reranker: Reranker,
) {
  // Both arms share one first-stage request; treatment adds only the rerank work.
  const started = performance.now();
  const result = await retrieveCandidates(store, request, vectors, candidateLimit);
  const baseline = result.sources.slice(0, resultLimit);
  const baselineMs = performance.now() - started;
  const { sources: treatment, status: rerankStatus, reason: rerankFailureReason } =
    await rankCandidates(result, request.query, request.signal, reranker);
  return { intent: request.intent, candidates: result.sources, retrieval: result.retrieval, baseline, treatment,
    rerankStatus, rerankFailureReason, baselineMs, treatmentMs: performance.now() - started };
}
