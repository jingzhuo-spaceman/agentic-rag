import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Inject, Injectable, Module,
  NotFoundException, Param, Post, Query, Req, ServiceUnavailableException, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Source } from '../database/knowledge-store.ts';
import { asEvidence, runAgent } from '../answers/agent.ts';
import { jsonObject, Runtime, SessionGuard, sessionToken, sourceUrl, withLink } from '../runtime/runtime.module.ts';
import type { AuthRequest } from '../runtime/runtime.module.ts';

@Injectable()
class AnswersService {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}

  async answer(request: AuthRequest, input: unknown) {
    const defaultStrategy = this.runtime.agentAvailable ? 'agent' : 'baseline';
    const { question, library, strategy = defaultStrategy } = jsonObject(input);
    if (typeof question !== 'string' || !question.trim() || question.length > 500 ||
        (library !== undefined && typeof library !== 'string')) {
      throw new BadRequestException('问题应为 1 至 500 个字符');
    }
    if (strategy !== 'baseline' && strategy !== 'agent') throw new BadRequestException('问答模式无效');
    const { store, answerer, agentDecision, defaultMode } = this.runtime;
    if (strategy === 'agent' && !agentDecision) throw new ServiceUnavailableException('Agent 问答未启用');
    const { username, requestSignal: signal } = request;
    const scope = typeof library === 'string' && library ? library : null;
    const loggedIn = () => store.user(sessionToken(request)) === username;
    const search = (query: string, searchSignal: AbortSignal) => this.runtime.search(username, query, scope, searchSignal);
    const authorize = ({ id }: Source) => Boolean(store.source(username, id));
    const agent = strategy === 'agent' && agentDecision ? await runAgent({
      question, search, decide: agentDecision, signal,
      authorize: (source) => loggedIn() && authorize(source),
      hasScope: () => loggedIn() && store.vectorScope(username, scope).length > 0,
    }) : undefined;
    const result = agent ?? await search(question, signal);
    if (signal.aborted) throw new HttpException('请求已取消', 499);
    if (!loggedIn()) throw new UnauthorizedException('请先登录');
    const sources = result.sources.filter(authorize);
    const retrieval = result.retrieval ?? { mode: defaultMode, degraded: false };
    const details = agent ? { agent: { action: agent.action, searches: agent.searches, modelCalls: agent.modelCalls } } : {};
    const respond = (status: string, evidence: Source[], answer?: string, citations?: { number: string; url: string }[]) => ({
      ...details, status, answer, citations, sources: evidence.map(withLink), answerId: store.recordAnswer(username), retrieval,
    });
    const missing = (available: Source[] = []) => respond('insufficient', available, '现有资料缺少依据，无法确认。', []);
    const fallback = () => {
      const permitted = sources.filter(authorize);
      return permitted.length ? respond('generation_unavailable', permitted) : missing();
    };
    if (agent && sources.length !== result.sources.length) return missing();
    if (agent?.action === 'clarify') {
      return respond('clarification_required', sources, '请补充要查询的具体对象，例如假期类型、产品名称或版本号。', []);
    }
    if (agent?.action === 'insufficient') return missing(sources);
    if (agent?.action === 'unavailable') return fallback();
    if (!sources.length) return missing();

    const evidence = asEvidence(sources);
    try {
      const response = agent ? agent.answer : await answerer?.(question, evidence, signal);
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!loggedIn()) throw new UnauthorizedException('请先登录');
      if (!sources.every(authorize)) return missing();
      if (!response) return fallback();
      if (!response.citations.length) return missing(sources);
      const citations = [...new Set(response.citations)].map((number) => {
        const index = evidence.findIndex(({ id }) => id === number);
        if (index < 0) throw new Error('Invalid citation');
        return { number, url: sourceUrl(sources[index].id) };
      });
      return respond('answered', sources, response.answer, citations);
    } catch {
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!loggedIn()) throw new UnauthorizedException('请先登录');
      return fallback();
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
    if (store.user(sessionToken(request)) !== username) throw new UnauthorizedException('请先登录');
    return { sources: result.sources.filter(({ id }) => store.source(username, id)).map(withLink), retrieval: result.retrieval };
  }

  @Get('sources/:id')
  source(@Req() request: AuthRequest, @Param('id') id: string) {
    const source = this.runtime.store.source(request.username, id);
    if (!source) throw new NotFoundException('未找到原文');
    return withLink(source);
  }

  @Post('answers')
  @HttpCode(200)
  answer(@Req() request: AuthRequest, @Body() input: unknown) { return this.answers.answer(request, input); }

  @Post('answers/:id/feedback')
  @HttpCode(204)
  feedback(@Req() request: AuthRequest, @Param('id') id: string, @Body() input: unknown) {
    const { rating } = jsonObject(input);
    if (rating !== 'helpful' && rating !== 'incorrect' && rating !== 'missing_evidence') {
      throw new BadRequestException('反馈类型无效');
    }
    if (!this.runtime.store.feedback(request.username, id, rating)) throw new NotFoundException('未找到回答');
  }
}

@Module({ controllers: [KnowledgeController], providers: [AnswersService] })
export class KnowledgeModule {}
