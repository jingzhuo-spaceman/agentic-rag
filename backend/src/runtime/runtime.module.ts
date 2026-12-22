import { Global, Inject, Injectable, Module, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, DynamicModule, ExecutionContext, OnApplicationShutdown, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Request } from 'express';
import { resolve } from 'node:path';
import { createAgent, runAgent } from '../answers/agent.ts';
import { postgresConversations, type ConversationStore } from '../answers/conversations.ts';
import { codexAgentDecision, codexAnswer, codexConversationTitle, codexPlanTurn } from '../integrations/models.ts';
import { createModelAdapter, type ModelAdapter } from '../integrations/model-adapter.ts';
import { openRouterReranker, type Reranker } from '../integrations/reranker.ts';
import { parseLocalMineru } from '../integrations/mineru-local.ts';
import { KnowledgeStore } from '../database/knowledge-store.ts';
import { createWorker } from '../documents/ingestion-worker.ts';
import { classifyIntent, type RetrievalIntent } from '../retrieval/intent.ts';
import { compareReranking, retrieve } from '../retrieval/retrieve.ts';
import type { RetrievalMode, VectorSearch } from '../retrieval/retrieve.ts';
import { createVectorIndex } from '../retrieval/vector-index.ts';
import { Observability } from './observability.ts';

export const sessionCookie = 'rag_session';
export const maxFile = 10 * 1024 * 1024;
export type ApiRequest = Request & { requestSignal: AbortSignal; requestId: string };
export type AuthRequest = ApiRequest & { username: string };

export function sessionToken(request: Request) {
  return request.headers.cookie?.split(';').map((part) => part.trim())
    .find((part) => part.startsWith(`${sessionCookie}=`))?.slice(sessionCookie.length + 1);
}

export function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export const sourceUrl = (id: string) => `/api/sources/${id}`;
export const withLink = <T extends { id: string }>(source: T) => ({ ...source, url: sourceUrl(source.id) });

export type RuntimeOptions = {
  store?: KnowledgeStore;
  pdfMode?: 'cloud' | 'local';
  answerer?: typeof codexAnswer;
  agentDecision?: typeof codexAgentDecision;
  agentPlanner?: typeof codexPlanTurn;
  conversationTitle?: typeof codexConversationTitle;
  queryEnhancement?: boolean;
  agentIntentRouting?: boolean;
  agentRetrievalEval?: boolean;
  vectors?: VectorSearch;
  reranker?: Reranker;
  dataDir?: string;
  externalServices?: boolean;
  observability?: Observability;
  metricsToken?: string;
  conversations?: ConversationStore;
  modelAdapter?: ModelAdapter;
};
const optionsToken = Symbol('RUNTIME_OPTIONS');

@Injectable()
export class Runtime implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  store!: KnowledgeStore;
  readonly pdfMode: 'cloud' | 'local';
  readonly answerer?: typeof codexAnswer;
  readonly agentDecision?: typeof codexAgentDecision;
  readonly agentPlanner?: typeof codexPlanTurn;
  readonly queryEnhancement: boolean;
  readonly agentIntentRouting: boolean;
  readonly agentRetrievalEval: boolean;
  private readonly reranker?: Reranker;
  vectors?: VectorSearch;
  defaultMode: RetrievalMode = 'keyword';
  readonly observability: Observability;
  readonly metricsToken?: string;
  readonly conversations?: ConversationStore;
  readonly agentRun: typeof runAgent;
  private readonly ownsStore: boolean;
  private readonly ownsConversations: boolean;
  private worker?: ReturnType<typeof createWorker>;
  private vectorIndex?: ReturnType<typeof createVectorIndex>;
  private readonly options: RuntimeOptions;
  private workerTimer?: ReturnType<typeof setInterval>;
  private vectorTimer?: ReturnType<typeof setInterval>;
  private readonly conversationTitle?: typeof codexConversationTitle;
  private readonly titleAbort = new AbortController();
  private readonly titleQueue = new Map<string, { username: string; id: string }>();
  private readonly titleJobs = new Map<string, Promise<void>>();

  constructor(@Inject(optionsToken) options: RuntimeOptions) {
    this.options = options;
    const env = options.externalServices ? process.env : {};
    const pdfMode = options.pdfMode ?? env.MINERU_PROVIDER ?? 'local';
    const provider = env.LLM_PROVIDER ?? 'off';
    if (pdfMode !== 'local' && pdfMode !== 'cloud') throw new Error('Use MINERU_PROVIDER=local or cloud');
    if (provider !== 'codex' && provider !== 'openrouter' && provider !== 'off') {
      throw new Error('Use LLM_PROVIDER=codex, openrouter or off');
    }
    const model = env.LLM_MODEL ?? (provider === 'openrouter' ? 'nvidia/nemotron-3.5-super-vl:free' : 'codex');
    const agentTimeoutMs = Number(env.AGENT_TIMEOUT_MS || 45_000);
    if (!Number.isSafeInteger(agentTimeoutMs) || agentTimeoutMs < 1000 || agentTimeoutMs > 180_000) {
      throw new Error('AGENT_TIMEOUT_MS must be an integer between 1000 and 180000');
    }
    this.pdfMode = pdfMode;
    const adapter = options.modelAdapter ?? createModelAdapter({ provider, model, apiKey: env.OPENROUTER_API_KEY });
    this.answerer = options.answerer ?? adapter?.answer;
    this.agentDecision = options.agentDecision ?? (adapter && env.AGENT_ENABLED === '1' ? adapter.agentDecision : undefined);
    this.agentPlanner = options.agentPlanner ?? (this.agentDecision && env.AGENT_DYNAMIC_TOOLS === '1'
      ? adapter?.agentPlanner : undefined);
    this.conversationTitle = options.conversationTitle ?? adapter?.conversationTitle;
    this.queryEnhancement = options.queryEnhancement ?? (env.AGENT_QUERY_ENHANCEMENT === '1');
    this.agentIntentRouting = options.agentIntentRouting ?? env.AGENT_INTENT_ROUTING === '1';
    this.agentRetrievalEval = options.agentRetrievalEval ?? env.AGENT_RETRIEVAL_EVAL === '1';
    const rerankModel = env.RERANK_MODEL?.trim();
    if (rerankModel && !env.OPENROUTER_API_KEY && !options.reranker) {
      throw new Error('RERANK_MODEL requires OPENROUTER_API_KEY');
    }
    this.reranker = options.reranker ?? (rerankModel && env.OPENROUTER_API_KEY
      ? openRouterReranker({ model: rerankModel, apiKey: env.OPENROUTER_API_KEY }) : undefined);
    this.observability = options.observability ?? new Observability(options.externalServices
      ? (entry) => console.info(JSON.stringify(entry)) : undefined);
    this.metricsToken = (options.metricsToken ?? env.METRICS_TOKEN) || undefined;
    this.ownsStore = options.store === undefined;
    const checkpointUrl = env.AGENT_CHECKPOINT_DATABASE_URL || env.DATABASE_URL;
    this.conversations = options.conversations ?? (checkpointUrl ? postgresConversations(checkpointUrl) : undefined);
    this.ownsConversations = Boolean(this.conversations && !options.conversations);
    const persistentAgent = this.conversations && createAgent(this.conversations.checkpointer);
    this.agentRun = (turn) => (turn.conversation && persistentAgent ? persistentAgent : runAgent)({
      ...turn, timeoutMs: turn.timeoutMs ?? agentTimeoutMs,
    });
  }

  async onModuleInit() {
    const options = this.options;
    const env = options.externalServices ? process.env : {};
    const dataDir = resolve(options.dataDir ?? env.DATA_DIR ?? '.data');
    const { OPENROUTER_API_KEY: apiKey, EMBEDDING_MODEL: model } = env;
    try {
      this.store = options.store ?? await KnowledgeStore.open(dataDir);
      await this.conversations?.setup();
      this.vectorIndex = apiKey && model
        ? createVectorIndex(this.store, { apiKey, model, namespace: dataDir }, undefined, this.observability) : undefined;
      this.vectors = options.vectors ?? this.vectorIndex;
      this.defaultMode = this.vectors ? 'hybrid' : 'keyword';
      if (options.externalServices) this.worker = createWorker(this.store, env.MINERU_TOKEN, undefined,
        (file, format) => parseLocalMineru(file, env.MINERU_BIN, format), this.pdfMode, this.observability);
      this.observability.index('ingestion', Boolean(this.worker));
      this.observability.index('vector', Boolean(this.vectorIndex));
    } catch (error) {
      await Promise.allSettled([this.ownsStore ? this.store?.close() : undefined,
        this.ownsConversations ? this.conversations?.close() : undefined]);
      throw error;
    }
    const worker = this.worker;
    if (worker) {
      await this.store.resumeJobs();
      this.workerTimer = setInterval(() => void worker.tick().catch(() => console.warn('Document worker tick failed.')), 600);
    }
    const index = this.vectorIndex;
    if (index) {
      let warned = false;
      this.vectorTimer = setInterval(() => {
        void index.sync().then(() => { warned = false; }).catch(() => {
          if (!warned) console.warn('Vector indexing unavailable; keyword retrieval remains available.');
          warned = true;
        });
      }, 2500);
    }
  }

  get agentAvailable() { return Boolean(this.agentDecision); }

  scheduleConversationTitle(username: string, id: string) {
    if (!this.conversations || !this.conversationTitle || this.titleAbort.signal.aborted) return;
    const key = `${username}:${id}`;
    if (!this.titleQueue.has(key) && this.titleQueue.size >= 32) return;
    this.titleQueue.set(key, { username, id });
    this.startTitleJobs();
  }

  private startTitleJobs() {
    if (this.titleAbort.signal.aborted) return;
    for (const [key, { username, id }] of this.titleQueue) {
      if (this.titleJobs.size >= 2) break;
      if (this.titleJobs.has(key)) continue;
      this.titleQueue.delete(key);
      const job = this.generateTitle(username, id).catch(() => {
        console.warn('Conversation title generation could not be recorded.');
      }).finally(() => {
        this.titleJobs.delete(key);
        this.startTitleJobs();
      });
      this.titleJobs.set(key, job);
    }
  }

  private async generateTitle(username: string, id: string) {
    const { conversations, conversationTitle } = this;
    if (!conversations || !conversationTitle) return;
    const signal = AbortSignal.any([this.titleAbort.signal, AbortSignal.timeout(15_000)]);
    const claim = await conversations.claimTitle(username, id);
    if (!claim) return;
    let title: string | undefined;
    try {
      const input = claim.questions.slice(-4).map((question) => question.slice(0, 500));
      const raw = await conversationTitle(input, signal);
      signal.throwIfAborted();
      const cleaned = raw.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').replace(/\s+/g, ' ').trim();
      if (cleaned && Array.from(cleaned).length <= 30) title = cleaned;
    } catch { /* The session already has a fallback title. */ }
    await conversations.completeTitle(username, id, claim.attempt, title);
  }

  search(username: string, query: string, library: string | null, signal: AbortSignal,
    mode = this.defaultMode, intent?: RetrievalIntent, vectorInput?: string, onDegraded?: (error: unknown) => void) {
    return retrieve(this.store, { username, query, library, mode, signal, intent, vectorInput, onDegraded,
      onRerank: (status, reason) => this.observability.rerank(status, reason) }, this.vectors, this.reranker);
  }

  compareReranking(username: string, query: string, library: string | null, signal: AbortSignal) {
    if (!this.reranker) throw new Error('Rerank comparison requires RERANK_MODEL');
    const intent = classifyIntent(query);
    return compareReranking(this.store, { username, query, library, signal, intent, mode: 'hybrid' }, this.vectors, this.reranker);
  }

  onModuleDestroy() {
    clearInterval(this.workerTimer);
    clearInterval(this.vectorTimer);
    this.titleAbort.abort();
    this.titleQueue.clear();
  }

  async onApplicationShutdown() {
    await Promise.allSettled([this.worker?.waitForIdle(), this.vectorIndex?.waitForIdle(), ...this.titleJobs.values()]);
    await Promise.all([this.ownsStore ? this.store?.close() : undefined,
      this.ownsConversations ? this.conversations?.close() : undefined]);
  }
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}

  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const username = await this.runtime.store.user(sessionToken(request));
    if (!username) throw new UnauthorizedException('请先登录');
    request.username = username;
    return true;
  }
}

@Global()
@Module({})
export class RuntimeModule {
  static configure(options: RuntimeOptions): DynamicModule {
    return {
      module: RuntimeModule,
      providers: [{ provide: optionsToken, useValue: options }, Runtime, SessionGuard],
      exports: [Runtime, SessionGuard],
    };
  }
}
