import { Global, Inject, Injectable, Module, UnauthorizedException } from '@nestjs/common';
import type { CanActivate, DynamicModule, ExecutionContext, OnApplicationShutdown, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { Request } from 'express';
import { resolve } from 'node:path';
import { codexAgentPlan, codexAnswer } from '../integrations/models.ts';
import { parseLocalMineru } from '../integrations/mineru-local.ts';
import { KnowledgeStore } from '../database/knowledge-store.ts';
import { createWorker } from '../documents/ingestion-worker.ts';
import { retrieve } from '../retrieval/retrieve.ts';
import type { RetrievalMode, VectorSearch } from '../retrieval/retrieve.ts';
import { createVectorIndex } from '../retrieval/vector-index.ts';

export const sessionCookie = 'rag_session';
export const maxFile = 10 * 1024 * 1024;
export type ApiRequest = Request & { requestSignal: AbortSignal };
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
  planner?: typeof codexAgentPlan;
  vectors?: VectorSearch;
  dataDir?: string;
  externalServices?: boolean;
};
const optionsToken = Symbol('RUNTIME_OPTIONS');

@Injectable()
export class Runtime implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown {
  store!: KnowledgeStore;
  readonly pdfMode: 'cloud' | 'local';
  readonly answerer?: typeof codexAnswer;
  readonly planner?: typeof codexAgentPlan;
  vectors?: VectorSearch;
  defaultMode: RetrievalMode = 'keyword';
  private readonly ownsStore: boolean;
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
    this.pdfMode = pdfMode;
    this.answerer = options.answerer ?? (provider === 'codex' ? codexAnswer : undefined);
    this.planner = options.planner ?? (provider === 'codex' && env.AGENT_ENABLED === '1' ? codexAgentPlan : undefined);
    this.ownsStore = options.store === undefined;
  }

  get agentAvailable() { return Boolean(this.answerer && this.planner); }

  search(username: string, query: string, library: string | null, signal: AbortSignal, mode = this.defaultMode) {
    return retrieve(this.store, { username, query, library, mode, signal }, this.vectors);
  }

  async onModuleInit() {
    const options = this.options;
    const env = options.externalServices ? process.env : {};
    const dataDir = resolve(options.dataDir ?? env.DATA_DIR ?? '.data');
    const { OPENROUTER_API_KEY: apiKey, EMBEDDING_MODEL: model } = env;
    try {
      this.store = options.store ?? await KnowledgeStore.open(dataDir);
      this.vectorIndex = apiKey && model ? createVectorIndex(this.store, { apiKey, model, namespace: dataDir }) : undefined;
      this.vectors = options.vectors ?? this.vectorIndex;
      this.defaultMode = this.vectors ? 'hybrid' : 'keyword';
      if (options.externalServices) this.worker = createWorker(this.store, env.MINERU_TOKEN, undefined, this.pdfMode === 'local'
        ? (file) => parseLocalMineru(file, env.MINERU_BIN) : undefined);
      if (this.worker) await this.store.resumeJobs();
    } catch (error) {
      if (this.ownsStore) await this.store?.close();
      throw error;
    }
    const worker = this.worker;
    if (worker) {
      this.workerTimer = setInterval(() => void worker.tick().catch(console.error), 600);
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

  onModuleDestroy() {
    clearInterval(this.workerTimer);
    clearInterval(this.vectorTimer);
  }

  async onApplicationShutdown() {
    await Promise.allSettled([this.worker?.waitForIdle(), this.vectorIndex?.waitForIdle()]);
    if (this.ownsStore) await this.store.close();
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
