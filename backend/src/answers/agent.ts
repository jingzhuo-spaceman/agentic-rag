import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { codexAgentDecision, codexAnswer } from '../integrations/models.ts';
import type { Source } from '../database/knowledge-store.ts';
import type { retrieve } from '../retrieval/retrieve.ts';
import { errorCodes } from '../retrieval/keywords.ts';

type Retrieval = Awaited<ReturnType<typeof retrieve>>;
type Answer = Awaited<ReturnType<typeof codexAnswer>>;
type Route = 'decide' | 'search' | 'answered' | 'clarify' | 'insufficient' | 'unavailable';
const State = Annotation.Root({
  route: Annotation<Route>(),
  searches: Annotation<number>(),
});

function versions(text: string): string[] {
  const matches = text.normalize('NFKC').matchAll(/\bv\s*(\d+(?:\.\d+)*)(?![\w.])|版本\s*(\d+(?:\.\d+)*)|第\s*(\d+(?:\.\d+)*)\s*版/gi);
  return [...new Set(Array.from(matches, (match) => match[1] ?? match[2] ?? match[3]))];
}

export function asEvidence(sources: readonly Source[]) {
  return sources.map((source, index) => ({ id: String(index + 1), text: `${source.section}\n${source.text}` }));
}

export async function runAgent(options: {
  question: string;
  search: (query: string, signal: AbortSignal) => Promise<Retrieval>;
  decide: typeof codexAgentDecision;
  authorize: (source: Source) => boolean;
  hasScope: () => boolean;
  signal: AbortSignal;
  timeoutMs?: number;
}) {
  const { question, authorize, hasScope } = options;
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 45_000)]);
  let query = question;
  let result: Retrieval | undefined;
  let answer: Answer | undefined;
  let modelCalls = 0;
  let searches = 0;
  const questionCodes = errorCodes(question);
  const questionVersions = versions(question);

  function currentSources() {
    return result?.sources.filter(authorize) ?? [];
  }

  const graph = new StateGraph(State)
    .addNode('search', async () => {
      signal.throwIfAborted();
      if (!hasScope()) return { route: 'insufficient' as const };
      searches++;
      const next = await options.search(query, signal);
      const previous = currentSources();
      const candidates = next.sources.filter(authorize);
      const merged = new Map<string, Source>();
      for (let i = 0; i < Math.max(candidates.length, previous.length); i++) {
        if (candidates[i]) merged.set(candidates[i].id, candidates[i]);
        if (previous[i]) merged.set(previous[i].id, previous[i]);
      }
      result = { ...next, sources: [...merged.values()].slice(0, 5) };
      return { searches, route: 'decide' as const };
    })
    .addNode('decide', async (state) => {
      signal.throwIfAborted();
      if (!hasScope()) return { route: 'insufficient' as const };
      const sources = currentSources();
      modelCalls++;
      const decision = await options.decide({ question, evidence: asEvidence(sources), canRewrite: state.searches === 1 }, signal);
      signal.throwIfAborted();
      if (decision.action === 'clarify') return { route: 'clarify' as const };
      if (decision.action === 'answer') {
        const evidenceVersions = new Set(sources.flatMap((s) => versions(`${s.title}\n${s.section}\n${s.text}`)));
        if (sources.length && sources.length === result?.sources.length &&
            decision.citations.length && sources.every(authorize) &&
            (questionVersions.length < 2 || questionVersions.every((version) => evidenceVersions.has(version)))) {
          answer = { answer: decision.answer, citations: decision.citations };
          return { route: 'answered' as const };
        }
      }
      const candidate = decision.action === 'rewrite' ? decision.query.trim() : '';
      if (state.searches === 1 && candidate.length > 0 && candidate.length <= 500 &&
          candidate.normalize('NFKC').toLowerCase() !== question.trim().normalize('NFKC').toLowerCase() &&
          questionCodes.every((code) => errorCodes(candidate).includes(code)) &&
          questionVersions.every((version) => versions(candidate).includes(version))) {
        query = candidate;
        return { route: 'search' as const };
      }
      return { route: 'insufficient' as const };
    })
    .addEdge(START, 'search')
    .addConditionalEdges('search', (state) => state.route === 'decide' ? 'decide' : END, ['decide', END])
    .addConditionalEdges('decide', (state) => state.route === 'search' ? 'search' : END, ['search', END])
    .compile();

  let action: Route;
  try {
    ({ route: action } = await graph.invoke({ searches: 0, route: 'search' }, { recursionLimit: 8 }));
  } catch (error) {
    if (options.signal.aborted) throw error;
    action = 'unavailable';
  }
  return { action, sources: result?.sources ?? [], retrieval: result?.retrieval, answer, searches, modelCalls };
}
