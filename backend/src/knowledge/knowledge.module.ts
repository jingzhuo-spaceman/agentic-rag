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
    const { question, library, strategy = 'baseline' } = jsonObject(input);
    if (typeof question !== 'string' || !question.trim() || question.length > 500 ||
        (library !== undefined && typeof library !== 'string')) {
      throw new BadRequestException('问题应为 1 至 500 个字符');
    }
    if (strategy !== 'baseline' && strategy !== 'agent') throw new BadRequestException('问答模式无效');
    const { store, answerer, planner, defaultMode } = this.runtime;
    if (strategy === 'agent' && (!planner || !answerer)) throw new ServiceUnavailableException('Agent 问答未启用');
    const { username, requestSignal: signal } = request;
    const scope = typeof library === 'string' && library ? library : null;
    const loggedIn = async () => await store.user(sessionToken(request)) === username;
    const search = (query: string, searchSignal: AbortSignal) => this.runtime.search(username, query, scope, searchSignal);
    const permittedSources = (sources: readonly Source[]) => store.sources(username, sources.map(({ id }) => id));
    const agent = strategy === 'agent' && planner && answerer ? await runAgent({
      question, search, answer: answerer, assess: planner, signal,
      authorize: async ({ id }) => await loggedIn() && Boolean(await store.source(username, id)),
      hasScope: async () => await loggedIn() && (await store.vectorScope(username, scope)).length > 0,
    }) : undefined;
    const result = agent ?? await search(question, signal);
    if (signal.aborted) throw new HttpException('请求已取消', 499);
    if (!await loggedIn()) throw new UnauthorizedException('请先登录');
    const sources = await permittedSources(result.sources);
    const retrieval = result.retrieval ?? { mode: defaultMode, degraded: false };
    const details = agent ? { agent: { action: agent.action, searches: agent.searches, modelCalls: agent.modelCalls } } : {};
    const respond = async (status: string, evidence: Source[], answer?: string, citations?: { number: string; url: string }[]) => ({
      ...details, status, answer, citations, sources: evidence.map(withLink), answerId: await store.recordAnswer(username), retrieval,
    });
    const missing = (available: Source[] = []) => respond('insufficient', available, '现有资料缺少依据，无法确认。', []);
    const fallback = async () => {
      const permitted = await permittedSources(sources);
      return permitted.length ? respond('generation_unavailable', permitted) : missing();
    };
    if (agent && sources.length !== result.sources.length) return missing();
    if (agent?.action === 'clarify') {
      return respond('clarification_required', sources, '请补充你要查询的产品名称或版本号。', []);
    }
    if (agent?.action === 'insufficient') return missing(sources);
    if (agent?.action === 'unavailable') return fallback();
    if (!sources.length) return missing();
    if (!answerer) return fallback();

    const evidence = asEvidence(sources);
    try {
      const response = agent ? agent.answer : await answerer(question, evidence, signal);
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!await loggedIn()) throw new UnauthorizedException('请先登录');
      if ((await permittedSources(sources)).length !== sources.length) return missing();
      if (!response?.citations.length) return missing(sources);
      const citations = [...new Set(response.citations)].map((number) => {
        const index = evidence.findIndex(({ id }) => id === number);
        if (index < 0) throw new Error('Invalid citation');
        return { number, url: sourceUrl(sources[index].id) };
      });
      return respond('answered', sources, response.answer, citations);
    } catch {
      if (signal.aborted) throw new HttpException('请求已取消', 499);
      if (!await loggedIn()) throw new UnauthorizedException('请先登录');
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
  answer(@Req() request: AuthRequest, @Body() input: unknown) { return this.answers.answer(request, input); }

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
