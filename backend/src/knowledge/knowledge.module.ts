import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, HttpException, Inject, Injectable, Module,
  NotFoundException, Param, Post, Query, Req, Res, ServiceUnavailableException, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { Source } from '../database/knowledge-store.ts';
import { asEvidence, type AnswerProgress } from '../answers/agent.ts';
import { ConversationError, type ConversationSession } from '../answers/conversations.ts';
import { openAnswerStream } from '../answers/answer-stream.ts';
import type { RetrievalIntent } from '../retrieval/intent.ts';
import { failureReason, OperationalError, type AnswerStatus, type AnswerStrategy, type AnswerTrace,
  type FailureReason } from '../runtime/observability.ts';
import { jsonObject, Runtime, SessionGuard, sessionToken, sourceUrl, withLink } from '../runtime/runtime.module.ts';
import type { AuthRequest } from '../runtime/runtime.module.ts';

type AnswerInput = { question: string; scope: string | null; strategy: AnswerStrategy; conversationId?: string };
const missingMessage = '现有资料缺少依据，无法确认。';

@Injectable()
class AnswersService {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}

  prepare(input: unknown): AnswerInput {
    const defaultStrategy = this.runtime.agentAvailable ? 'agent' : 'baseline';
    const { question, library, strategy = defaultStrategy, conversationId } = jsonObject(input);
    if (typeof question !== 'string' || !question.trim() || question.length > 500 ||
        (library !== undefined && typeof library !== 'string')) {
      throw new BadRequestException('问题应为 1 至 500 个字符');
    }
    if (strategy !== 'baseline' && strategy !== 'agent') throw new BadRequestException('问答模式无效');
    if (strategy === 'agent' && !this.runtime.agentAvailable) throw new ServiceUnavailableException('Agent 问答未启用');
    if (conversationId !== undefined && (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 128)) {
      throw new BadRequestException('会话标识无效');
    }
    if (conversationId !== undefined && strategy !== 'agent') throw new BadRequestException('仅 Agent 问答支持继续会话');
    if (conversationId !== undefined && !this.runtime.conversations) throw new ServiceUnavailableException('会话服务不可用');
    return { question, scope: library || null, strategy, conversationId };
  }

  async answer(request: AuthRequest, input: AnswerInput, response?: Response) {
    const { username, requestSignal: signal } = request;
    const { store, observability } = this.runtime;
    const trace = observability.startAnswer(request.requestId, response ? 'sse' : 'json', input.strategy);
    let stream: ReturnType<typeof openAnswerStream> | undefined;
    const progress = (event: AnswerProgress) => { if (stream?.progress(event)) trace.progress(); };
    const loggedIn = async () => await store.user(sessionToken(request)) === username;
    const authorize = async ({ id }: Source) => Boolean(await store.source(username, id));
    const permittedSources = (sources: readonly Source[]) => store.sources(username, sources.map(({ id }) => id));

    try {
      if (input.conversationId) {
        if (!await loggedIn()) throw new UnauthorizedException('请先登录');
        const libraries = await store.libraries(username);
        if (!libraries.some(({ id }) => input.scope === null || id === input.scope)) throw new NotFoundException('未找到会话');
        signal.throwIfAborted();
      }
      const execute = async (session?: ConversationSession) => {
        if (response) stream = openAnswerStream(response, request.requestId, signal);
        const { agent, sources, reason, checkpointId, ...draft } = await this.resolve(request, input, trace, progress, loggedIn, authorize, session);
        if (signal.aborted) throw new HttpException('请求已取消', 499);
        if (!await loggedIn()) throw new UnauthorizedException('请先登录');
        const revoked = (await permittedSources(sources)).length !== sources.length;
        let conversationId: string | undefined;
        const validScope = draft.status !== 'clarification_required' || (await store.vectorScope(username, input.scope)).length > 0;
        if (session && !revoked && validScope &&
            (draft.status === 'answered' || draft.status === 'clarification_required') && checkpointId) {
          if (signal.aborted) throw new HttpException('请求已取消', 499);
          if (!await loggedIn()) throw new UnauthorizedException('请先登录');
          signal.throwIfAborted();
          try {
            await session.commit(checkpointId);
            conversationId = session.id;
          } catch (error) {
            if (error instanceof ConversationError) throw error;
            if (input.conversationId) throw new ServiceUnavailableException('会话服务不可用');
          }
        } else if (session && input.conversationId && !revoked) conversationId = session.id;
        if (signal.aborted) throw new HttpException('请求已取消', 499);
        return { draft, agent, sources, conversationId, revoked, reason };
      };
      let outcome: Awaited<ReturnType<typeof execute>>;
      if (input.strategy === 'baseline' || !this.runtime.conversations) outcome = await execute();
      else {
        let started = false;
        try {
          outcome = await this.runtime.conversations.withTurn(username, input.scope, input.conversationId, (session) => {
            started = true;
            return execute(session);
          });
        } catch (error) {
          if (error instanceof ConversationError) {
            if (error.code === 'not_found') throw new NotFoundException('未找到会话');
            throw new ConflictException('会话正在处理中');
          }
          if (!started && !input.conversationId) outcome = await execute();
          else if (!started) throw new ServiceUnavailableException('会话服务不可用');
          else throw error;
        }
      }
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      const { draft, agent, sources, conversationId, reason } = outcome;
      const answerId = await store.recordAnswer(username);
      const [active, permitted, initial] = await Promise.all([
        loggedIn(), permittedSources(sources), permittedSources(agent?.firstSearch?.sources ?? []),
      ]);
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!active) throw new UnauthorizedException('请先登录');
      const revoked = outcome.revoked || permitted.length !== sources.length;
      const firstSearch = agent?.firstSearch && {
        retrieval: agent.firstSearch.retrieval,
        sources: initial.map(({ title, section, library }) => ({ title, section, library })),
      };
      const result = {
        ...draft,
        ...(revoked ? { status: 'insufficient' as const, answer: missingMessage, citations: [] } : {}),
        ...(agent ? { agent: { ...agent, firstSearch } } : {}),
        sources: revoked ? [] : permitted.map(withLink),
        ...(conversationId && !revoked ? { conversationId } : {}),
        answerId,
      };
      stream?.result(result);
      trace.finish(result.status, revoked ? 'forbidden' : reason);
      return result;
    } catch (error) {
      const reason = signal.aborted ? 'cancelled' : error instanceof UnauthorizedException ? 'forbidden' : failureReason(error);
      trace.finish(reason === 'cancelled' ? 'cancelled' : 'failed', reason);
      if (!stream) throw error;
      if (!signal.aborted) stream.fail(reason === 'forbidden' ? 'session_expired' : 'answer_failed');
    } finally {
      stream?.dispose();
    }
  }

  private async resolve(request: AuthRequest, input: AnswerInput, trace: AnswerTrace, progress: (event: AnswerProgress) => void,
    loggedIn: () => Promise<boolean>, authorize: (source: Source) => Promise<boolean>, session?: ConversationSession) {
    const { username, requestSignal: signal } = request;
    const { question, scope, strategy } = input;
    const { store, answerer, agentDecision, agentIntentRouting, agentRetrievalEval, defaultMode } = this.runtime;
    const permittedSources = (sources: readonly Source[]) => store.sources(username, sources.map(({ id }) => id));
    let searchAttempt = 1;
    let decisionAttempt = 0;
    let agentFailure: FailureReason | undefined;
    const search = (query: string, searchSignal: AbortSignal, intent?: RetrievalIntent, vectorInput?: string) =>
      trace.measure('search', searchAttempt, searchSignal, async () => {
        const mode = vectorInput === undefined ? defaultMode : 'vector';
        let degradedReason: FailureReason | undefined;
        const result = await this.runtime.search(username, query, scope, searchSignal, mode, intent, vectorInput,
          (error) => { degradedReason = failureReason(error); });
        trace.retrieval(mode, result.retrieval.mode, result.retrieval.degraded ? degradedReason ?? 'unavailable' : undefined);
        return result;
      });
    const agent = strategy === 'agent' && agentDecision ? await trace.measure('agent', 1, signal, () => this.runtime.agentRun({
      question, search, signal, queryEnhancement: this.runtime.queryEnhancement,
      ...(session ? { conversation: { id: session.id, checkpointId: session.checkpointId } } : {}),
      decide: (input, modelSignal = signal) => trace.measure('model_decide', ++decisionAttempt, modelSignal,
        () => agentDecision(input, modelSignal)),
      intentRouting: agentIntentRouting, captureFirstSearch: agentRetrievalEval,
      authorize: async (source) => await loggedIn() && authorize(source),
      hasScope: async () => await loggedIn() && (await store.vectorScope(username, scope)).length > 0,
      onProgress: (stage, attempt) => {
        if (stage === 'searching' || stage === 'requerying') searchAttempt = attempt;
        progress({ stage, attempt });
      },
      onFailure: (error, agentSignal) => { agentFailure = failureReason(error, agentSignal); },
    }), () => agentFailure) : undefined;
    if (!agent) progress({ stage: 'searching', attempt: 1 });
    const result = agent ?? await search(question, signal);
    if (signal.aborted) throw new HttpException('请求已取消', 499);
    if (!await loggedIn()) throw new UnauthorizedException('请先登录');
    const sources = await permittedSources(result.sources);
    const retrieval = result.retrieval ?? { mode: defaultMode, degraded: false };
    const details = agent && {
      action: agent.action, searches: agent.searches, modelCalls: agent.modelCalls, intent: agent.intent, firstSearch: agent.firstSearch,
    };
    const respond = (status: AnswerStatus, sources: Source[], answer?: string, citations?: { number: string; url: string }[],
      reason?: FailureReason) => ({
      agent: details, status, answer, citations, sources, retrieval, reason, checkpointId: agent?.checkpointId,
    });
    const missing = (available: Source[] = [], reason?: FailureReason) => respond('insufficient', available, missingMessage, [], reason);
    const fallback = async (reason: FailureReason) => {
      const permitted = await permittedSources(sources);
      return permitted.length ? respond('generation_unavailable', permitted, undefined, undefined, reason) : missing([], reason);
    };
    if (agent && sources.length !== result.sources.length) return missing([], 'forbidden');
    if (agent?.action === 'clarify') {
      return respond('clarification_required', sources, agent.clarification ?? '请补充要查询的具体对象，例如假期类型、产品名称或版本号。', []);
    }
    if (agent?.action === 'insufficient') return agent.missing.length ? respond('insufficient', sources,
      `缺少以下内容的依据：${agent.missing.join('、')}。`, []) : missing(sources);
    if (agent?.action === 'unavailable') return respond('generation_unavailable', sources, undefined, undefined, agentFailure ?? 'unavailable');
    if (!sources.length) return missing();

    const evidence = asEvidence(sources);
    try {
      if (!agent && answerer) progress({ stage: 'generating', attempt: 1 });
      const response = agent ? agent.answer : answerer && await trace.measure('model_generate', 1, signal, async () => {
        const answer = await answerer(question, evidence, signal);
        if (answer.citations.some((number) => !evidence.some(({ id }) => id === number))) {
          throw new OperationalError('invalid_output', 'Invalid citation');
        }
        return answer;
      });
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!await loggedIn()) throw new UnauthorizedException('请先登录');
      if ((await permittedSources(sources)).length !== sources.length) return missing([], 'forbidden');
      if (!response) return fallback('unavailable');
      if (!response.citations.length) return missing(sources);
      const citations = [...new Set(response.citations)].map((number) => {
        const index = evidence.findIndex(({ id }) => id === number);
        if (index < 0) throw new OperationalError('invalid_output', 'Invalid citation');
        return { number, url: sourceUrl(sources[index].id) };
      });
      return respond('answered', sources, response.answer, citations);
    } catch (error) {
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!await loggedIn()) throw new UnauthorizedException('请先登录');
      return fallback(failureReason(error, signal));
    }
  }
}

@Controller('api')
@UseGuards(SessionGuard)
class KnowledgeController {
  constructor(@Inject(Runtime) private readonly runtime: Runtime, @Inject(AnswersService) private readonly answers: AnswersService) {}

  @Get('search')
  async search(@Req() request: AuthRequest, @Query('q') q: unknown, @Query('library') library: unknown, @Query('mode') modeInput: unknown) {
    const query = typeof q === 'string' ? q.trim() : '';
    if (!query || query.length > 500) throw new BadRequestException('查询应为 1 至 500 个字符');
    if (library !== undefined && typeof library !== 'string') throw new BadRequestException('知识库无效');
    const mode = modeInput ?? this.runtime.defaultMode;
    if (mode !== 'keyword' && mode !== 'vector' && mode !== 'hybrid') throw new BadRequestException('检索模式无效');
    const { username, requestSignal: signal } = request;
    const { store } = this.runtime;
    const result = await this.runtime.search(username, query, library || null, signal, mode);
    if (await store.user(sessionToken(request)) !== username) throw new UnauthorizedException('请先登录');
    const sources = await store.sources(username, result.sources.map(({ id }) => id));
    return { sources: sources.map(withLink), retrieval: result.retrieval };
  }

  @Get('sources/:id')
  async source(@Req() request: AuthRequest, @Param('id') id: string) {
    const source = await this.runtime.store.source(request.username, id);
    if (!source) throw new NotFoundException('未找到原文');
    return withLink(source);
  }

  @Post('answers')
  @HttpCode(200)
  answer(@Req() request: AuthRequest, @Body() input: unknown) {
    return this.answers.answer(request, this.answers.prepare(input));
  }

  @Post('answers/stream')
  @HttpCode(200)
  async stream(@Req() request: AuthRequest, @Body() input: unknown, @Res() response: Response) {
    const prepared = this.answers.prepare(input);
    await this.answers.answer(request, prepared, response);
  }

  @Post('answers/:id/feedback')
  @HttpCode(204)
  async feedback(@Req() request: AuthRequest, @Param('id') id: string, @Body() input: unknown) {
    const { rating } = jsonObject(input);
    if (rating !== 'helpful' && rating !== 'incorrect' && rating !== 'missing_evidence') {
      throw new BadRequestException('反馈类型无效');
    }
    if (!await this.runtime.store.feedback(request.username, id, rating)) throw new NotFoundException('未找到回答');
  }
}

@Module({ controllers: [KnowledgeController], providers: [AnswersService] })
export class KnowledgeModule {}
