import { BadRequestException, Body, ConflictException, Controller, Get, HttpCode, HttpException, Inject, Injectable, Module,
  NotFoundException, Param, Post, Query, Req, Res, ServiceUnavailableException, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import type { Source } from '../database/knowledge-store.ts';
import { asEvidence, type AnswerProgress } from '../answers/agent.ts';
import { countArticles, countTarget } from '../answers/counting.ts';
import { ConversationError, type ConversationSession } from '../answers/conversations.ts';
import { openAnswerStream } from '../answers/answer-stream.ts';
import type { RetrievalIntent } from '../retrieval/intent.ts';
import { failureReason, OperationalError, type AnswerStatus, type AnswerStrategy, type AnswerTrace,
  type FailureReason } from '../runtime/observability.ts';
import { jsonObject, Runtime, SessionGuard, sessionToken, sourceUrl, withLink } from '../runtime/runtime.module.ts';
import type { AuthRequest } from '../runtime/runtime.module.ts';

type AnswerInput = { question: string; scope: string | null; strategy: AnswerStrategy; conversationId?: string };
const missingMessage = '现有资料缺少依据，无法确认。';
const validConversationId = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 128;
const allowsScope = (libraries: readonly string[], scope: string | null) =>
  scope === null ? libraries.length > 0 : libraries.includes(scope);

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
    if (conversationId !== undefined && !validConversationId(conversationId)) {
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
        if (!allowsScope(libraries.map(({ id }) => id), input.scope)) throw new NotFoundException('未找到会话');
        signal.throwIfAborted();
      }
      const execute = async (session?: ConversationSession) => {
        if (response) stream = openAnswerStream(response, request.requestId, signal);
        const currentStream = stream;
        const deliver = currentStream && (async (text: string, sources: readonly Source[], deliverySignal: AbortSignal) => {
          const [active, allowed, libraries] = await Promise.all([
            loggedIn(), permittedSources(sources), session && store.libraries(username),
          ]);
          if (!active || !sources.length || allowed.length !== sources.length ||
              (libraries && !allowsScope(libraries.map(({ id }) => id), input.scope))) return false;
          return currentStream.delta(text, deliverySignal);
        });
        const { agent, sources, reason, checkpointId, ...draft } = await this.resolve(
          request, input, trace, progress, loggedIn, authorize, session, deliver,
        );
        signal.throwIfAborted();
        const answerId = await store.recordAnswer(username);
        const [active, permitted, initial, libraries, validClarificationScope] = await Promise.all([
          loggedIn(), permittedSources(sources), permittedSources(agent?.firstSearch?.sources ?? []),
          session ? store.libraries(username) : [],
          session && draft.status === 'clarification_required'
            ? store.vectorScope(username, input.scope).then((scope) => scope.length > 0) : true,
        ]);
        signal.throwIfAborted();
        if (!active) throw new UnauthorizedException('请先登录');
        const scopeAllowed = !session || allowsScope(libraries.map(({ id }) => id), input.scope);
        const revoked = reason === 'forbidden' || permitted.length !== sources.length || (!!input.conversationId && !scopeAllowed);
        let conversationId = session && input.conversationId && !revoked ? session.id : undefined;
        let turnSequence: number | undefined;
        const { status } = draft;
        if (session && !revoked && scopeAllowed && validClarificationScope &&
            (status === 'direct_reply' || status === 'insufficient' || ((status === 'answered' || status === 'clarification_required') && checkpointId))) {
          const sourceIds = new Map(permitted.map(({ id }) => [sourceUrl(id), id]));
          const citations = draft.citations?.flatMap(({ number, url }) => {
            const sourceId = sourceIds.get(url);
            return sourceId ? [{ number, sourceId }] : [];
          });
          try {
            turnSequence = await session.commitTurn(status === 'answered' || status === 'clarification_required' ? checkpointId : undefined, {
              question: input.question.trim(), status, answer: draft.answer, citations,
              sources: [...sourceIds.values()], retrieval: draft.retrieval,
            }, signal);
          } catch (error) {
            if (error instanceof ConversationError) throw error;
            signal.throwIfAborted();
            throw new ServiceUnavailableException('会话服务不可用');
          }
          conversationId = session.id;
        }
        const firstSearch = agent?.firstSearch && {
          retrieval: agent.firstSearch.retrieval,
          sources: initial.map(({ title, section, library }) => ({ title, section, library })),
        };
        return { reason: revoked ? 'forbidden' as const : reason, result: {
          ...draft,
          ...(revoked ? { status: 'insufficient' as const, answer: missingMessage, citations: [] } : {}),
          ...(agent ? { agent: { ...agent, firstSearch } } : {}),
          sources: revoked ? [] : permitted.map(withLink),
          ...(conversationId ? { conversationId } : {}),
          ...(turnSequence !== undefined ? { turnSequence } : {}),
          answerId,
        } };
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
          signal.throwIfAborted();
          if (!started) throw new ServiceUnavailableException('会话服务不可用');
          throw error;
        }
      }
      signal.throwIfAborted();
      let { result, reason } = outcome;
      if (result.turnSequence !== undefined) {
        // Saving may have waited on the database while the session or document access changed.
        const [active, allowed, libraries] = await Promise.all([loggedIn(), permittedSources(result.sources), store.libraries(username)]);
        signal.throwIfAborted();
        if (!active) throw new UnauthorizedException('请先登录');
        if (allowed.length !== result.sources.length || !allowsScope(libraries.map(({ id }) => id), input.scope)) {
          result = { status: 'insufficient', answer: missingMessage, citations: [], sources: [], retrieval: result.retrieval, answerId: result.answerId };
          reason = 'forbidden';
        } else if (result.conversationId && result.status !== 'direct_reply') {
          this.runtime.scheduleConversationTitle(username, result.conversationId);
        }
      }
      stream?.result(result);
      trace.finish(result.status, reason);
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
    loggedIn: () => Promise<boolean>, authorize: (source: Source) => Promise<boolean>, session?: ConversationSession,
    onAnswerDelta?: (text: string, sources: readonly Source[], signal: AbortSignal) => Promise<boolean>) {
    const { username, requestSignal: signal } = request;
    const { question, scope, strategy } = input;
    const { store, answerer, agentDecision, agentPlanner, agentIntentRouting, agentRetrievalEval, defaultMode } = this.runtime;
    const permittedSources = (sources: readonly Source[]) => store.sources(username, sources.map(({ id }) => id));
    const countPhrase = countTarget(question);
    const countResolution = countPhrase ? await (async () => {
      const documents = await store.countableDocuments(username, countPhrase, scope);
      if (documents.length !== 1) return { documents } as const;
      const chunks = await store.currentDocumentChunks(username, documents[0].id);
      return { documents, chunks, count: countArticles(chunks) } as const;
    })() : undefined;
    let searchAttempt = 1;
    let decisionAttempt = 0;
    let agentFailure: FailureReason | undefined;
    let answerDeltaQueue = Promise.resolve(true);
    const queueAnswerDelta = (text: string, sources: readonly Source[], deltaSignal: AbortSignal) => {
      answerDeltaQueue = answerDeltaQueue.then(async (open) => open ? onAnswerDelta?.(text, sources, deltaSignal) ?? true : false);
      return answerDeltaQueue;
    };
    const search = (query: string, searchSignal: AbortSignal, intent?: RetrievalIntent, vectorInput?: string) =>
      trace.measure('search', searchAttempt, searchSignal, async () => {
        const mode = vectorInput === undefined ? defaultMode : 'vector';
        let degradedReason: FailureReason | undefined;
        const result = await this.runtime.search(username, query, scope, searchSignal, mode, intent, vectorInput,
          (error) => { degradedReason = failureReason(error); });
        trace.retrieval(mode, result.retrieval.mode, result.retrieval.degraded ? degradedReason ?? 'unavailable' : undefined);
        return result;
      });
    const agent = !countResolution?.documents.length && strategy === 'agent' && agentDecision ? await trace.measure('agent', 1, signal, () => this.runtime.agentRun({
      question, search, signal, queryEnhancement: this.runtime.queryEnhancement,
      ...(session ? { conversation: { id: session.id, checkpointId: session.checkpointId } } : {}),
      plan: agentPlanner && ((input, modelSignal = signal) => trace.measure('model_plan', 1, modelSignal,
        () => agentPlanner(input, modelSignal))),
      decide: (input, modelSignal = signal) => trace.measure('model_decide', ++decisionAttempt, modelSignal,
        () => agentDecision(input, modelSignal)),
      intentRouting: agentIntentRouting, captureFirstSearch: agentRetrievalEval,
      authorize: async (source) => await loggedIn() && authorize(source),
      hasScope: async () => await loggedIn() && (await store.vectorScope(username, scope)).length > 0,
      onProgress: (stage, attempt) => {
        if (stage === 'searching' || stage === 'requerying') searchAttempt = attempt;
        progress({ stage, attempt });
      },
      onAnswerDelta,
      onFailure: (error, agentSignal) => { agentFailure = failureReason(error, agentSignal); },
    }), () => agentFailure) : undefined;
    if (agent?.plan) trace.plan(agent.plan);
    if (!agent) progress({ stage: 'searching', attempt: 1 });
    const result = agent ?? await search(question, signal);
    if (signal.aborted) throw new HttpException('请求已取消', 499);
    if (!await loggedIn()) throw new UnauthorizedException('请先登录');
    const sources = await permittedSources(result.sources);
    const retrieval = agent?.action === 'respond' ? undefined : result.retrieval ?? { mode: defaultMode, degraded: false };
    const details = agent && {
      action: agent.action, searches: agent.searches, modelCalls: agent.modelCalls, intent: agent.intent, firstSearch: agent.firstSearch,
      plan: agent.plan,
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
    if (countResolution?.documents.length && countResolution.documents.length > 1) {
      const choices = countResolution.documents.map(({ title, library }) => `《${title}》[${library}]`).join('、');
      return respond('clarification_required', [], `找到多份可能的文档：${choices}。请指定要统计的文档或知识库。`, []);
    }
    if (countResolution?.documents.length === 1) {
      const { documents: [document], chunks, count } = countResolution;
      const visible = (chunks ?? []).slice(0, 5);
      if (!count?.complete) {
        return missing(visible, 'invalid_output');
      }
      const first = chunks?.find((chunk) => chunk.text.match(/^\s*第\s*/u));
      const last = chunks?.findLast((chunk) => chunk.text.match(/^\s*第\s*/u));
      const evidence = [first, last].filter((chunk, index, all): chunk is Source => Boolean(chunk) && all.indexOf(chunk) === index);
      const citations = evidence.map((source, index) => ({ number: String(index + 1), url: sourceUrl(source.id) }));
      return respond('answered', evidence, `《${document.title}》当前版本共 ${count.numbers.length} 条。`, citations);
    }
    if (agent && sources.length !== result.sources.length) return missing([], 'forbidden');
    if (agent?.action === 'respond') return respond('direct_reply', [], agent.directReply, []);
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
        const answer = await answerer(question, evidence, signal, (text) => { void queueAnswerDelta(text, sources, signal); });
        await answerDeltaQueue;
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

  @Get('conversations')
  async conversations(@Req() request: AuthRequest, @Query('cursor') cursor: unknown) {
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 512)) {
      throw new BadRequestException('会话分页参数无效');
    }
    const { store, conversations } = this.runtime;
    if (!conversations) return { conversations: [], nextCursor: null };
    const libraries = await store.libraries(request.username);
    try {
      const result = await conversations.list(request.username, libraries.map(({ id }) => id), cursor);
      const [active, currentLibraries] = await Promise.all([store.user(sessionToken(request)), store.libraries(request.username)]);
      if (active !== request.username) throw new UnauthorizedException('请先登录');
      const allowed = currentLibraries.map(({ id }) => id);
      const visible = result.conversations.filter(({ library }) => allowsScope(allowed, library));
      return { conversations: visible, nextCursor: visible.length === result.conversations.length ? result.nextCursor : null };
    } catch (error) {
      if (error instanceof ConversationError && error.code === 'invalid_cursor') throw new BadRequestException('会话分页参数无效');
      throw error;
    }
  }

  @Get('conversations/:id')
  async conversation(@Req() request: AuthRequest, @Param('id') id: string, @Query('before') beforeInput: unknown) {
    if (!validConversationId(id)) throw new NotFoundException('未找到会话');
    const before = beforeInput === undefined ? undefined : typeof beforeInput === 'string' && /^\d{1,16}$/.test(beforeInput)
      ? Number(beforeInput) : NaN;
    if (before !== undefined && (!Number.isInteger(before) || before < 1 || before > 2147483647)) {
      throw new BadRequestException('会话分页参数无效');
    }
    const { store, conversations } = this.runtime;
    const { username } = request;
    const libraries = await store.libraries(username);
    const detail = await conversations?.detail(username, libraries.map(({ id }) => id), id, before);
    if (!detail) throw new NotFoundException('未找到会话');
    const ids = [...new Set(detail.turns.flatMap(({ sources }) => sources))];
    const [sources, currentLibraries, active] = await Promise.all([
      store.sources(username, ids), store.libraries(username), store.user(sessionToken(request)),
    ]);
    if (active !== username) throw new UnauthorizedException('请先登录');
    const allowed = currentLibraries.map(({ id }) => id);
    if (!allowsScope(allowed, detail.conversation.library)) throw new NotFoundException('未找到会话');
    const sourceById = new Map(sources.filter(({ library }) => allowed.includes(library))
      .map(({ id, title, section, library }) => [id, withLink({ id, title, section, library })]));
    return { ...detail, turns: detail.turns.map((turn) => ({
      sequence: turn.sequence, question: turn.question, createdAt: turn.createdAt,
      answer: turn.sources.every((id) => sourceById.has(id)) ? {
        status: turn.status, answer: turn.answer, retrieval: turn.retrieval,
        citations: turn.citations?.map(({ number, sourceId }) => ({ number, url: sourceUrl(sourceId) })),
        sources: turn.sources.map((id) => sourceById.get(id)!),
      } : null,
    })) };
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
