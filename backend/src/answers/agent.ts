import { randomUUID } from 'node:crypto';
import { Annotation, END, START, StateGraph } from '@langchain/langgraph';
import type { BaseCheckpointSaver } from '@langchain/langgraph';
import type { ClarificationField, SearchRequest, TurnPlan, codexAgentDecision, codexAnswer, codexPlanTurn } from '../integrations/models.ts';
import type { Source } from '../database/knowledge-store.ts';
import { classifyIntent, type RetrievalIntent } from '../retrieval/intent.ts';
import type { retrieve } from '../retrieval/retrieve.ts';
import { errorCodes, versions } from '../retrieval/keywords.ts';
import { describes, maxTasks, matchesTask, remember, requiredTasks, resolveQuestion } from './agent-tasks.ts';
import type { ConversationMemory, Task } from './agent-tasks.ts';
import { enhancementHints, mergeRewrite, normalizeQuery, optionalLookup } from './query-enhancement.ts';
import type { Rewrite } from './query-enhancement.ts';
import { OperationalError } from '../runtime/observability.ts';

type Retrieval = Awaited<ReturnType<typeof retrieve>>;
type Answer = Awaited<ReturnType<typeof codexAnswer>>;
type Decision = Awaited<ReturnType<typeof codexAgentDecision>>;
type Route = 'decide' | 'search' | 'verify' | 'answered' | 'respond' | 'clarify' | 'insufficient' | 'unavailable';
export type PlanOutcome = TurnPlan['action'] | 'fallback';
export type AnswerProgress = { stage: 'searching' | 'deciding' | 'requerying' | 'generating'; attempt: number };
const maxLookups = 5;
const maxModelCalls = 3;
const defaultPlanTimeoutMs = 20_000;

type AgentOptions = {
  question: string;
  search: (query: string, signal: AbortSignal, intent?: RetrievalIntent, vectorInput?: string) => Promise<Retrieval>;
  decide: typeof codexAgentDecision;
  plan?: typeof codexPlanTurn;
  planTimeoutMs?: number;
  authorize: (source: Source) => boolean | Promise<boolean>;
  hasScope: () => boolean | Promise<boolean>;
  signal: AbortSignal;
  timeoutMs?: number;
  intentRouting?: boolean;
  captureFirstSearch?: boolean;
  queryEnhancement?: boolean;
  conversation?: { id: string; checkpointId?: string };
  onProgress?: (stage: 'searching' | 'deciding' | 'requerying', attempt: number) => void;
  onAnswerDelta?: (text: string, sources: readonly Source[], signal: AbortSignal) => Promise<boolean>;
  onFailure?: (error: unknown, signal: AbortSignal) => void;
};

type Pending = { requests: readonly SearchRequest[]; rewrite?: Rewrite };
type Turn = {
  options: AgentOptions; signal: AbortSignal; question: string; pending: Pending;
  attempted: Set<string>; lookups: number; searches: number; modelCalls: number; searchFailed: boolean;
  matchedSources: Map<string, Set<string>>;
  result?: Retrieval; firstSearch?: Retrieval; draft?: Extract<Decision, { action: 'answer' }>;
  answer?: Answer; field?: ClarificationField; clarification?: string;
  memory?: ConversationMemory; plan?: PlanOutcome; directReply?: string;
  answerDeltaOpen: boolean; answerDeltaQueue: Promise<void>; answerDeltaEmitted: boolean;
};

const State = Annotation.Root({
  turnId: Annotation<string>(), memory: Annotation<ConversationMemory | undefined>(),
  route: Annotation<Route>(), tasks: Annotation<Task[]>(), intent: Annotation<RetrievalIntent | undefined>(),
});
const Context = Annotation.Root({ turn: Annotation<Turn>() });

function* answerChunks(answer: string) {
  const characters = Array.from(answer);
  // Bound the number of events and never split a Unicode code point.
  const width = Math.max(80, Math.ceil(characters.length / 32));
  for (let start = 0; start < characters.length; start += width) {
    yield { type: 'answer_delta' as const, text: characters.slice(start, start + width).join('') };
  }
}

function isAnswerDelta(value: unknown): value is { type: 'answer_delta'; text: string } {
  return typeof value === 'object' && value !== null && 'type' in value && value.type === 'answer_delta' &&
    'text' in value && typeof value.text === 'string';
}

function activeTurn(context?: typeof Context.State) {
  if (!context?.turn) throw new Error('Agent turn context is missing');
  return context.turn;
}

export function asEvidence(sources: readonly Source[]) {
  return sources.map((source, index) => ({ id: String(index + 1), text: `${source.section}\n${source.text}` }));
}

export async function authorizedSources(sources: readonly Source[], authorize: AgentOptions['authorize']) {
  const allowed = await Promise.all(sources.map(authorize));
  return sources.filter((_, i) => allowed[i]);
}

const permitted = (turn: Turn, sources: readonly Source[]) => authorizedSources(sources, turn.options.authorize);

function deduplicate(sources: Source[]) {
  return [...new Map(sources.map((source) => [source.id, source])).values()];
}

function taskEvidence(tasks: readonly Task[], sources: readonly Source[], turn: Turn) {
  const codes = errorCodes(turn.question);
  const questionVersions = versions(turn.question);
  return tasks.map((task) => {
    const matches = turn.matchedSources.get(task.id);
    return { id: task.id, target: task.target, evidenceIds: sources.flatMap((source, i) => {
      const text = describes(source);
      if (codes.length === 1 && !errorCodes(text).includes(codes[0])) return [];
      if (questionVersions.length === 1 && !versions(text).includes(questionVersions[0])) return [];
      return (matchesTask(task, text) || (task.kind === 'subtask' && matches?.has(source.id))) ? [String(i + 1)] : [];
    }) };
  });
}

function planSearch(requests: readonly SearchRequest[], tasks: readonly Task[], turn: Turn) {
  const available = new Map(tasks.map((task) => [task.id, task]));
  const unique = new Set(turn.attempted);
  const validated: SearchRequest[] = [];
  const questionCodes = errorCodes(turn.question);
  const questionVersions = versions(turn.question);
  const observed = (turn.result?.sources ?? []).map(describes).join('\n');
  const observedCodes = new Set(questionCodes.length ? questionCodes : errorCodes(observed));
  const observedVersions = new Set(questionVersions.length ? questionVersions : versions(observed));
  if (!requests.length || requests.length > maxLookups - turn.lookups) return;
  for (const { taskId, query: rawQuery, target } of requests) {
    if (!/^[\w-]{1,32}$/.test(taskId) || typeof rawQuery !== 'string') return;
    const query = rawQuery.trim();
    const key = normalizeQuery(query);
    if (!key || query.length > 500 || unique.has(key)) return;
    let task = available.get(taskId);
    if (!task) {
      const label = typeof target === 'string' ? target.trim() : '';
      if (available.size >= maxTasks || label.length < 2 || label.length > 80 ||
          !normalizeQuery(turn.question).includes(normalizeQuery(label)) ||
          [...available.values()].some(({ target: known }) => normalizeQuery(known) === normalizeQuery(label))) return;
      task = { id: taskId, target: label, kind: 'subtask' };
      available.set(taskId, task);
    }
    if (!matchesTask(task, query)) return;
    const codes = errorCodes(query);
    const queryVersions = versions(query);
    if (codes.some((code) => !observedCodes.has(code)) || queryVersions.some((version) => !observedVersions.has(version)) ||
        (questionCodes.length === 1 && !codes.includes(questionCodes[0])) ||
        (questionVersions.length === 1 && !queryVersions.includes(questionVersions[0]))) return;
    unique.add(key);
    validated.push({ taskId, query });
  }
  return { requests: validated, tasks: [...available.values()] };
}

const clarifications: Record<ClarificationField, string> = {
  product: '请补充要查询的产品名称。', version: '请补充要查询的版本号。', category: '请补充要查询的具体类别。',
  referent: '请补充要查询的具体对象，例如假期类型、产品名称或版本号。',
};

const directReplies: Record<Extract<TurnPlan, { action: 'respond' }>['reply'], [string, string]> = {
  greeting: ['你好！有什么想查的资料？', 'Hello! What would you like to look up?'],
  thanks: ['不客气！', "You're welcome!"],
  out_of_scope: ['这个问题不在当前知识库的问答范围内。', 'This question is outside the scope of this knowledge base.'],
  personal_record: ['我无法查看个人业务记录。要确认实际金额或状态，请到办理该事项的业务系统查看对应单据。',
    'I cannot access personal records. To confirm the amount or status, open the record in the system where you submitted it.'],
};

function prepareSearch(turn: Turn, question: string, requestedTasks = requiredTasks(question)) {
  turn.question = question;
  if (requestedTasks.length > maxTasks) {
    turn.field = 'referent';
    turn.clarification = '一次请比较不超过三项，可指定更小的范围。';
    return { route: 'clarify' as const, tasks: [], intent: undefined };
  }
  turn.pending = { requests: [{ taskId: '', query: question }] };
  return { route: 'search' as const, tasks: requestedTasks, intent: turn.options.intentRouting ? classifyIntent(question) : undefined };
}

function preservesConstraints(query: string, original: string, memory: ConversationMemory | undefined, tasks: Task[]) {
  const knownText = [original, memory?.topic, memory?.priorTopic].filter(Boolean).join('\n');
  return [errorCodes, versions].every((extract) => {
    const supplied = extract(query);
    const known = extract(knownText);
    return extract(original).every((value) => supplied.includes(value)) && supplied.every((value) => known.includes(value));
  }) && tasks.every((task) => matchesTask(task, query));
}

export function createAgent(checkpointer?: BaseCheckpointSaver) {
  const graph = new StateGraph(State, Context)
    .addNode('prepare_turn', async (_state, runtime) => {
      const turn = activeTurn(runtime.context);
      const { options, signal, memory } = turn;
      signal.throwIfAborted();
      const original = options.question.trim();
      if (options.plan) {
        const planSignal = AbortSignal.any([signal, AbortSignal.timeout(options.planTimeoutMs ?? defaultPlanTimeoutMs)]);
        const tasks = requiredTasks(original);
        turn.modelCalls++;
        options.onProgress?.('deciding', turn.modelCalls);
        try {
          const plan = await options.plan({ question: original, memory }, planSignal);
          planSignal.throwIfAborted();
          if (plan.action === 'respond' && !tasks.length && !errorCodes(original).length && !versions(original).length &&
              Object.hasOwn(directReplies, plan.reply)) {
            turn.plan = plan.action;
            turn.directReply = directReplies[plan.reply][/\p{Script=Han}/u.test(original) ? 0 : 1];
            return { route: 'respond' as const, tasks: [], intent: undefined };
          }
          if (plan.action === 'clarify') {
            const question = plan.question.trim();
            if (question.length > 0 && question.length <= 160 && !/[\r\n]/.test(question) && /[？?]$/.test(question)) {
              turn.plan = plan.action;
              turn.field = plan.field;
              turn.clarification = question;
              return { route: 'clarify' as const, tasks: [], intent: undefined };
            }
          }
          if (plan.action === 'search_knowledge') {
            const query = plan.query.trim();
            if (query && query.length <= 500 && preservesConstraints(query, original, memory, tasks)) {
              turn.plan = plan.action;
              return prepareSearch(turn, query, tasks.length ? tasks : requiredTasks(query));
            }
          }
        } catch {
          signal.throwIfAborted();
        }
        turn.plan = 'fallback';
      }
      const question = resolveQuestion(original, memory);
      if (!question) {
        turn.field = 'referent';
        return { route: 'clarify' as const, tasks: [], intent: undefined };
      }
      return prepareSearch(turn, question);
    })
    .addNode('search_knowledge', async (state, runtime) => {
      const turn = activeTurn(runtime.context);
      const { signal, options } = turn;
      signal.throwIfAborted();
      if (!await options.hasScope()) return { route: 'insufficient' as const };
      const { requests, rewrite } = turn.pending;
      const intent = state.intent;
      turn.searches++;
      options.onProgress?.(turn.searches === 1 ? 'searching' : 'requerying', turn.searches);
      const lookup = (query: string, searchSignal: AbortSignal, vectorInput?: string) => {
        searchSignal.throwIfAborted();
        turn.lookups++;
        turn.attempted.add(normalizeQuery(vectorInput ?? query));
        return options.search(query, searchSignal, intent, vectorInput);
      };
      const previous = turn.result?.sources ?? [];
      const successes: Retrieval[] = [];
      for (let i = 0; i < requests.length; i += 2) {
        if (!await options.hasScope()) return { route: 'insufficient' as const };
        const found = await Promise.allSettled(requests.slice(i, i + 2).map(async ({ taskId, query }) => {
          const result = await lookup(query, signal);
          const sources = await permitted(turn, result.sources);
          if (taskId) {
            const matched = turn.matchedSources.get(taskId) ?? new Set<string>();
            for (const source of sources) matched.add(source.id);
            turn.matchedSources.set(taskId, matched);
          }
          return { ...result, sources };
        }));
        signal.throwIfAborted();
        for (const entry of found) {
          if (entry.status === 'fulfilled') successes.push(entry.value);
          else turn.searchFailed = true;
        }
      }
      if (!successes.length) return { route: 'unavailable' as const };
      const primary = successes[0].retrieval;
      const requestedVersions = versions(turn.question);
      const direct = successes.flatMap(({ sources }) => sources).filter((source) => {
        if (requestedVersions.length !== 1) return true;
        const labels = versions(describes(source));
        return !labels.length || labels.includes(requestedVersions[0]);
      });
      if (options.captureFirstSearch && turn.searches === 1) turn.firstSearch = { retrieval: primary, sources: direct };
      let sources: Source[];
      if (rewrite) {
        let extra: Source[][] = [];
        if (options.queryEnhancement && !errorCodes(turn.question).length && !versions(turn.question).length) {
          const hints = enhancementHints({ question: turn.question, rewrite, previousQueries: turn.attempted,
            allowHyde: turn.result?.retrieval.mode === 'hybrid' && !turn.result.retrieval.degraded });
          const run = [
            ...(hints.stepBack ? [{ query: hints.stepBack }] : []),
            ...(hints.hyde ? [{ query: turn.question, vectorInput: hints.hyde }] : []),
          ].slice(0, maxLookups - turn.lookups);
          if (!await options.hasScope()) return { route: 'insufficient' as const };
          const results = await Promise.all(run.map(({ query, vectorInput }: { query: string; vectorInput?: string }) =>
            optionalLookup(signal, (optionalSignal) => lookup(query, optionalSignal, vectorInput))));
          extra = await Promise.all(results.map((result) => permitted(turn, result?.sources ?? [])));
        }
        sources = mergeRewrite(direct, previous, extra);
      } else {
        sources = deduplicate([...previous, ...direct]).slice(0, 5 * maxLookups);
      }
      turn.result = { sources, retrieval: { ...primary, degraded: successes.some(({ retrieval }) => retrieval.degraded) } };
      return { route: 'decide' as const };
    })
    .addNode('decide', async (state, runtime) => {
      const turn = activeTurn(runtime.context);
      const { options, signal, question } = turn;
      signal.throwIfAborted();
      if (!await options.hasScope()) return { route: 'insufficient' as const };
      const sources = await permitted(turn, turn.result?.sources ?? []);
      if (sources.length !== (turn.result?.sources.length ?? 0)) return { route: 'insufficient' as const };
      const searchBudget = !turn.pending.rewrite && turn.modelCalls + 1 < maxModelCalls ? maxLookups - turn.lookups : 0;
      const canRewrite = turn.searches === 1 && searchBudget > 0;
      const retrieval = turn.result?.retrieval;
      const constrained = errorCodes(question).length || versions(question).length;
      const queryEnhancement = canRewrite && options.queryEnhancement && !constrained
        ? { hyde: retrieval?.mode === 'hybrid' && !retrieval.degraded } : undefined;
      turn.modelCalls++;
      options.onProgress?.('deciding', turn.modelCalls);
      const decision = await options.decide({ question, evidence: asEvidence(sources), canRewrite, searchBudget,
        ...(turn.plan === 'search_knowledge' && question !== options.question.trim() ? { originalQuestion: options.question.trim() } : {}),
        tasks: taskEvidence(state.tasks, sources, turn), queryEnhancement,
        ...(turn.options.onAnswerDelta ? { onText: (text: string) => {
          if (!turn.answerDeltaOpen) return;
          turn.answerDeltaEmitted = true;
          turn.answerDeltaQueue = turn.answerDeltaQueue.then(async () => {
            if (!turn.answerDeltaOpen) return;
            turn.answerDeltaOpen = await turn.options.onAnswerDelta!(text, sources, signal);
          });
        } } : {}),
      }, signal);
      await turn.answerDeltaQueue;
      signal.throwIfAborted();
      if (decision.action === 'clarify') {
        turn.field = decision.field ?? 'referent';
        return { route: 'clarify' as const };
      }
      if (decision.action === 'answer') {
        turn.draft = decision;
        return { route: 'verify' as const };
      }
      if (decision.action === 'search' && searchBudget) {
        const next = planSearch(decision.requests, state.tasks, turn);
        if (next) {
          turn.pending = next;
          return { route: 'search' as const, tasks: next.tasks };
        }
      }
      if (decision.action === 'rewrite' && canRewrite) {
        const query = decision.query.trim();
        if (query && query.length <= 500 && !turn.attempted.has(normalizeQuery(query)) &&
            errorCodes(question).every((code) => errorCodes(query).includes(code)) &&
            versions(question).every((version) => versions(query).includes(version))) {
          turn.pending = { requests: [{ taskId: '', query }], rewrite: { ...decision, query } };
          return { route: 'search' as const };
        }
      }
      return { route: turn.searchFailed ? 'unavailable' as const : 'insufficient' as const };
    })
    .addNode('verify_answer', async (state, runtime) => {
      const turn = activeTurn(runtime.context);
      turn.signal.throwIfAborted();
      const draft = turn.draft;
      const sources = turn.result?.sources ?? [];
      const cites = new Set(draft?.citations ?? []);
      const validIds = new Set(asEvidence(sources).map(({ id }) => id));
      const evidence = taskEvidence(state.tasks, sources, turn);
      const explicitVersions = versions(turn.question);
      const citedVersions = sources.flatMap((source, i) => cites.has(String(i + 1)) ? versions(describes(source)) : []);
      const hasVersions = explicitVersions.every((version) => citedVersions.includes(version));
      const coverage = new Map(draft?.coverage?.map((item) => [item.taskId, item.sourceIds]));
      const hasCoverage = evidence.every(({ id, evidenceIds }) => {
        const ids = coverage.get(id);
        return ids?.length && ids.every((sourceId) => cites.has(sourceId) && evidenceIds.includes(sourceId));
      });
      if (!draft?.answer.trim() || !cites.size || ![...cites].every((id) => validIds.has(id)) || !hasCoverage || !hasVersions ||
          !await turn.options.hasScope() || (await permitted(turn, sources)).length !== sources.length) {
        return { route: turn.searchFailed ? 'unavailable' as const : 'insufficient' as const };
      }
      turn.answer = { answer: draft.answer, citations: draft.citations };
      if (turn.options.onAnswerDelta && runtime.writer && !turn.answerDeltaEmitted) {
        for (const chunk of answerChunks(draft.answer)) runtime.writer(chunk);
      }
      return { route: 'answered' as const };
    })
    .addNode('complete', (state, runtime) => {
      const turn = activeTurn(runtime.context);
      turn.signal.throwIfAborted();
      const { options, plan, memory } = turn;
      const awaiting = state.route === 'clarify' ? turn.field : undefined;
      if (!plan || plan === 'fallback') return { memory: remember(turn.question, awaiting) };
      const next = remember(options.question, awaiting);
      if (memory?.topic !== next.topic) next.priorTopic = memory?.topic;
      else if (memory.priorTopic) next.priorTopic = memory.priorTopic;
      if (awaiting) next.clarification = turn.clarification ?? clarifications[awaiting];
      return { memory: next };
    })
    .addEdge(START, 'prepare_turn')
    .addConditionalEdges('prepare_turn', (state) => state.route === 'search' ? 'search_knowledge' : state.route === 'respond' ? END : 'complete',
      ['search_knowledge', 'complete', END])
    .addConditionalEdges('search_knowledge', (state) => state.route === 'decide' ? 'decide' : END, ['decide', END])
    .addConditionalEdges('decide', (state) => {
      if (state.route === 'search') return 'search_knowledge';
      if (state.route === 'verify') return 'verify_answer';
      if (state.route === 'clarify') return 'complete';
      return END;
    }, ['search_knowledge', 'verify_answer', 'complete', END])
    .addConditionalEdges('verify_answer', (state) => state.route === 'answered' ? 'complete' : END, ['complete', END])
    .addEdge('complete', END)
    .compile({ checkpointer });

  return async function run(options: AgentOptions) {
    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(options.timeoutMs ?? 45_000)]);
    const turn: Turn = { options, signal, question: options.question, pending: { requests: [] }, attempted: new Set(),
      lookups: 0, searches: 0, modelCalls: 0, searchFailed: false, matchedSources: new Map(),
      answerDeltaOpen: true, answerDeltaQueue: Promise.resolve(), answerDeltaEmitted: false };
    const thread = options.conversation;
    const turnId = randomUUID();
    const checkpoint = { configurable: thread ? { thread_id: thread.id, checkpoint_id: thread.checkpointId } : undefined };
    const config = { ...checkpoint, context: { turn }, recursionLimit: 14, signal, durability: 'sync' as const };
    let action: Route = 'unavailable';
    let intent: RetrievalIntent | undefined;
    let tasks: Task[] = [];
    let checkpointId: string | undefined;
    try {
      if (thread?.checkpointId) {
        const snapshot = await graph.getState(checkpoint);
        if (snapshot.config.configurable?.checkpoint_id !== thread.checkpointId || snapshot.next.length || !snapshot.values.memory) {
          throw new Error('Committed conversation checkpoint is unavailable');
        }
        turn.memory = snapshot.values.memory;
      }
      if (options.onAnswerDelta) {
        const stream = await graph.stream({ turnId }, { ...config, streamMode: ['custom', 'values'] });
        let deliveryOpen = true;
        for await (const [mode, value] of stream) {
          if (mode === 'values' && value.turnId === turnId && value.route) {
            ({ route: action, intent, tasks } = value);
          } else if (mode === 'custom' && deliveryOpen && isAnswerDelta(value)) {
            signal.throwIfAborted();
            deliveryOpen = await options.onAnswerDelta(value.text, turn.result?.sources ?? [], signal);
          }
        }
      } else {
        ({ route: action, intent, tasks } = await graph.invoke({ turnId }, config));
      }
      signal.throwIfAborted();
      if (action === 'unavailable') options.onFailure?.(new OperationalError('unavailable', 'Agent search unavailable'), signal);
      if (thread && (action === 'answered' || action === 'clarify')) {
        const snapshot = await graph.getState({ configurable: { thread_id: thread.id } });
        if (snapshot.values.turnId !== turnId || snapshot.next.length || snapshot.values.route !== action) {
          throw new Error('Conversation turn is not complete');
        }
        checkpointId = snapshot.config.configurable?.checkpoint_id;
        if (!checkpointId) throw new Error('Conversation checkpoint is unavailable');
      }
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      options.onFailure?.(error, signal);
      action = 'unavailable';
      intent ??= options.intentRouting ? classifyIntent(turn.question) : undefined;
      checkpointId = undefined;
    }
    const sources = turn.result?.sources ?? [];
    const coverage = new Map(turn.draft?.coverage?.map((item) => [item.taskId, item.sourceIds]));
    const missing = action === 'insufficient' ? taskEvidence(tasks, sources, turn)
      .filter(({ id, evidenceIds }) => !coverage.get(id)?.some((sourceId) => evidenceIds.includes(sourceId)))
      .map(({ target }) => target) : [];
    return { action, intent, firstSearch: turn.firstSearch, sources, retrieval: turn.result?.retrieval,
      answer: action === 'answered' ? turn.answer : undefined, searches: turn.searches, modelCalls: turn.modelCalls,
      checkpointId, missing, clarification: turn.clarification ?? (turn.field && clarifications[turn.field]),
      plan: turn.plan, directReply: action === 'respond' ? turn.directReply : undefined };
  };
}

export const runAgent = createAgent();
