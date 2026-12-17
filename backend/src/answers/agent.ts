import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { codexAgentPlan, codexAnswer } from '../integrations/models.ts';
import type { Source } from '../database/knowledge-store.ts';
import type { retrieve } from '../retrieval/retrieve.ts';
import { errorCodes } from '../retrieval/keywords.ts';

type Retrieval = Awaited<ReturnType<typeof retrieve>>;
type Answer = Awaited<ReturnType<typeof codexAnswer>>;
type Route = 'assess' | 'search' | 'generate' | 'answered' | 'clarify' | 'insufficient' | 'unavailable';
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
  assess: typeof codexAgentPlan;
  answer: typeof codexAnswer;
  authorize: (source: Source) => boolean | Promise<boolean>;
  hasScope: () => boolean | Promise<boolean>;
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

  async function authorizedSources(sources: Source[]) {
    const allowed = await Promise.all(sources.map(authorize));
    return sources.filter((_, index) => allowed[index]);
  }

  async function currentSources() {
    return authorizedSources(result?.sources ?? []);
  }

  const graph = new StateGraph(State)
    .addNode('search', async () => {
      signal.throwIfAborted();
      if (!await hasScope()) return { route: 'insufficient' as const };
      searches++;
      const next = await options.search(query, signal);
      const previous = await currentSources();
      const candidates = await authorizedSources(next.sources);
      const merged = new Map<string, Source>();
      for (let i = 0; i < Math.max(candidates.length, previous.length); i++) {
        if (candidates[i]) merged.set(candidates[i].id, candidates[i]);
        if (previous[i]) merged.set(previous[i].id, previous[i]);
      }
      result = { ...next, sources: [...merged.values()].slice(0, 5) };
      return { searches, route: 'assess' as const };
    })
    .addNode('assess', async (state) => {
      signal.throwIfAborted();
      if (!await hasScope()) return { route: 'insufficient' as const };
      const sources = await currentSources();
      modelCalls++;
      const plan = await options.assess({ question, evidence: asEvidence(sources), canRewrite: state.searches === 1 }, signal);
      if (plan.action === 'clarify') return { route: 'clarify' as const };
      if (plan.action === 'answer' && sources.length) {
        const evidenceVersions = new Set(sources.flatMap((s) => versions(`${s.title}\n${s.section}\n${s.text}`)));
        if (questionVersions.length < 2 || questionVersions.every((version) => evidenceVersions.has(version))) {
          return { route: 'generate' as const };
        }
      }
      const candidate = plan.query.trim();
      if (plan.action === 'rewrite' && state.searches === 1 && candidate.length > 0 && candidate.length <= 500 &&
          candidate.normalize('NFKC').toLowerCase() !== question.trim().normalize('NFKC').toLowerCase() &&
          questionCodes.every((code) => errorCodes(candidate).includes(code)) &&
          questionVersions.every((version) => versions(candidate).includes(version))) {
        query = candidate;
        return { route: 'search' as const };
      }
      return { route: 'insufficient' as const };
    })
    .addNode('generate', async () => {
      signal.throwIfAborted();
      const sources = await currentSources();
      if (!sources.length || sources.length !== result?.sources.length) return { route: 'insufficient' as const };
      modelCalls++;
      answer = await options.answer(question, asEvidence(sources), signal);
      return { route: answer.citations.length ? 'answered' as const : 'insufficient' as const };
    })
    .addEdge(START, 'search')
    .addConditionalEdges('search', (state) => state.route === 'assess' ? 'assess' : END, ['assess', END])
    .addConditionalEdges('assess', (state) => {
      if (state.route === 'search' || state.route === 'generate') return state.route;
      return END;
    }, ['search', 'generate', END])
    .addEdge('generate', END)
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
