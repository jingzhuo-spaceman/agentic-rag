import { Global, Inject, Injectable, Module, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, DynamicModule, ExecutionContext, OnApplicationShutdown, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Request } from 'express';
import { resolve } from 'node:path';
import { createAgent, runAgent } from '../answers/agent.ts';
import { postgresConversations, type ConversationStore } from '../answers/conversations.ts';
import { codexAgentDecision, codexAnswer } from '../integrations/models.ts';
import { parseLocalMineru } from '../integrations/mineru-local.ts';
import { KnowledgeStore } from '../database/knowledge-store.ts';
import { createWorker } from '../documents/ingestion-worker.ts';
import type { RetrievalIntent } from '../retrieval/intent.ts';
import { retrieve } from '../retrieval/retrieve.ts';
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
  queryEnhancement?: boolean;
  agentIntentRouting?: boolean;
  agentRetrievalEval?: boolean;
  vectors?: VectorSearch;
  dataDir?: string;
  externalServices?: boolean;
  observability?: Observability;
  metricsToken?: string;
  conversations?: ConversationStore;
};
const optionsToken = Symbol('RUNTIME_OPTIONS');

@Injectable()
export class Runtime implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  store!: KnowledgeStore;
  readonly pdfMode: 'cloud' | 'local';
  readonly answerer?: typeof codexAnswer;
  readonly agentDecision?: typeof codexAgentDecision;
  readonly queryEnhancement: boolean;
  readonly agentIntentRouting: boolean;
  readonly agentRetrievalEval: boolean;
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

  constructor(@Inject(optionsToken) options: RuntimeOptions) {
    this.options = options;
    const env = options.externalServices ? process.env : {};
    const pdfMode = options.pdfMode ?? env.MINERU_PROVIDER ?? 'local';
    const provider = env.LLM_PROVIDER ?? 'off';
    if (pdfMode !== 'local' && pdfMode !== 'cloud') throw new Error('Use MINERU_PROVIDER=local or cloud');
    if (provider !== 'codex' && provider !== 'off') throw new Error('Use LLM_PROVIDER=codex or off');
    const agentTimeoutMs = Number(env.AGENT_TIMEOUT_MS || 45_000);
    if (!Number.isSafeInteger(agentTimeoutMs) || agentTimeoutMs < 1000 || agentTimeoutMs > 180_000) {
      throw new Error('AGENT_TIMEOUT_MS must be an integer between 1000 and 180000');
    }
    this.pdfMode = pdfMode;
    this.answerer = options.answerer ?? (provider === 'codex' ? codexAnswer : undefined);
    this.agentDecision = options.agentDecision ?? (provider === 'codex' && env.AGENT_ENABLED === '1' ? codexAgentDecision : undefined);
    this.queryEnhancement = options.queryEnhancement ?? (env.AGENT_QUERY_ENHANCEMENT === '1');
    this.agentIntentRouting = options.agentIntentRouting ?? env.AGENT_INTENT_ROUTING === '1';
    this.agentRetrievalEval = options.agentRetrievalEval ?? env.AGENT_RETRIEVAL_EVAL === '1';
    this.observability = options.observability ?? new Observability(options.externalServices
      ? (entry) => console.info(JSON.stringify(entry)) : undefined);
    this.metricsToken = (options.metricsToken ?? env.METRICS_TOKEN) || undefined;
    this.ownsStore = options.store === undefined;
    const checkpointUrl = env.AGENT_CHECKPOINT_DATABASE_URL || env.DATABASE_URL;
    this.conversations = options.conversations ?? (this.agentDecision && checkpointUrl ? postgresConversations(checkpointUrl) : undefined);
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

  search(username: string, query: string, library: string | null, signal: AbortSignal,
    mode = this.defaultMode, intent?: RetrievalIntent, vectorInput?: string, onDegraded?: (error: unknown) => void) {
    return retrieve(this.store, { username, query, library, mode, signal, intent, vectorInput, onDegraded }, this.vectors);
  }

  onModuleDestroy() {
    clearInterval(this.workerTimer);
    clearInterval(this.vectorTimer);
  }

  async onApplicationShutdown() {
    await Promise.allSettled([this.worker?.waitForIdle(), this.vectorIndex?.waitForIdle()]);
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
