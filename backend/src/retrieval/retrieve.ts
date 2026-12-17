import type { KnowledgeStore, Source, VectorScope } from '../database/knowledge-store.ts';
import { retrievalProfiles, type RetrievalIntent } from './intent.ts';
import { errorCodes } from './keywords.ts';

export type RetrievalMode = 'keyword' | 'vector' | 'hybrid';
export type VectorSearch = {
  query: (question: string, scope: readonly VectorScope[], signal?: AbortSignal, limit?: number) => Promise<string[]>;
};

const defaultProfile = retrievalProfiles.balanced;

export function fusedRanks(lists: readonly { ids: readonly string[]; weight: number }[]) {
  const scores = new Map<string, number>();
  for (const { ids, weight } of lists) {
    for (const [rank, id] of [...new Set(ids)].entries()) {
      scores.set(id, (scores.get(id) ?? 0) + weight / (61 + rank));
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id);
}

export async function retrieve(
  store: Pick<KnowledgeStore, 'search' | 'vectorScope' | 'sources'>,
  request: {
    username: string; query: string; library: string | null; mode: RetrievalMode;
    signal?: AbortSignal; intent?: RetrievalIntent; vectorInput?: string;
    onDegraded?: (error: unknown) => void;
  },
  vectors?: VectorSearch,
): Promise<{ sources: Source[]; retrieval: { mode: RetrievalMode; degraded: boolean } }> {
  const { username, query, library, mode, signal, intent, vectorInput } = request;
  signal?.throwIfAborted();
  const profile = mode === 'hybrid' && intent ? retrievalProfiles[intent] : defaultProfile;
  const keyword = (limit: number = defaultProfile.keywordLimit) => store.search(username, query, library, limit);
  if (mode === 'keyword') return { sources: (await keyword()).slice(0, 5), retrieval: { mode, degraded: false } };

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
    const sources = (await store.sources(username, ranked)).filter((source) => library === null || source.library === library).slice(0, 5);
    return { sources, retrieval: { mode, degraded: false } };
  } catch (error) {
    signal?.throwIfAborted();
    request.onDegraded?.(error);
    if (mode === 'vector') return { sources: [], retrieval: { mode, degraded: true } };
    return { sources: (await keyword()).slice(0, 5), retrieval: { mode: 'keyword', degraded: true } };
  }
}
