import type { KnowledgeStore, Source, VectorScope } from '../database/knowledge-store.ts';
import { errorCodes } from './keywords.ts';

export type RetrievalMode = 'keyword' | 'vector' | 'hybrid';
export type VectorSearch = {
  query: (question: string, scope: readonly VectorScope[], signal?: AbortSignal) => Promise<string[]>;
};

function fusedRanks(lists: readonly (readonly string[])[]) {
  const scores = new Map<string, number>();
  for (const list of lists) {
    for (const [rank, id] of [...new Set(list)].entries()) {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + rank));
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export async function retrieve(
  store: KnowledgeStore,
  request: { username: string; query: string; library: string | null; mode: RetrievalMode; signal?: AbortSignal },
  vectors?: VectorSearch,
): Promise<{ sources: Source[]; retrieval: { mode: RetrievalMode; degraded: boolean } }> {
  const { username, query, library, mode, signal } = request;
  const keyword = () => store.search(username, query, library, 15);
  if (mode === 'keyword') return { sources: keyword().slice(0, 5), retrieval: { mode, degraded: false } };

  const scope = store.vectorScope(username, library);
  if (!scope.length) return { sources: [], retrieval: { mode, degraded: !vectors } };
  try {
    if (!vectors) throw new Error('Vector backend is unavailable');
    const candidates = await vectors.query(query, scope, signal);
    // Error-code queries only admit vectors corroborated by the scoped keyword search.
    const isCode = errorCodes(query).length > 0;
    const keywordIds = mode === 'hybrid' || isCode ? keyword().map(({ id }) => id) : [];
    const vectorIds = isCode ? candidates.filter((id) => keywordIds.includes(id)) : candidates;
    const ranked = mode === 'hybrid' ? fusedRanks([keywordIds, vectorIds]) : [...new Set(vectorIds)];
    const sources = ranked.flatMap((id) => {
      const source = store.source(username, id);
      return source && (library === null || source.library === library) ? [source] : [];
    }).slice(0, 5);
    return { sources, retrieval: { mode, degraded: false } };
  } catch {
    signal?.throwIfAborted();
    if (mode === 'vector') return { sources: [], retrieval: { mode, degraded: true } };
    return { sources: keyword().slice(0, 5), retrieval: { mode: 'keyword', degraded: true } };
  }
}
