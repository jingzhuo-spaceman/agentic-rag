import 'reflect-metadata';
import { Catch, Controller, Get, HttpException, Logger, Module } from '@nestjs/common';
import type { ArgumentsHost, ExceptionFilter } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { randomUUID } from 'node:crypto';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { resolve } from 'node:path';
import { Conflict } from './database/knowledge-store.ts';
import { AuthModule } from './auth/auth.module.ts';
import { DocumentsModule } from './documents/documents.module.ts';
import { KnowledgeModule } from './knowledge/knowledge.module.ts';
import { Runtime, RuntimeModule } from './runtime/runtime.module.ts';
import type { ApiRequest, RuntimeOptions } from './runtime/runtime.module.ts';
import { authorizedScrape, failureReason } from './runtime/observability.ts';

@Controller()
class HealthController {
  @Get('health')
  health() { return { status: 'ok' }; }
}

@Catch()
class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  catch(error: unknown, host: ArgumentsHost) {
    const context = host.switchToHttp();
    const response = context.getResponse<Response>();
    if (response.destroyed || response.headersSent) return;
    const request = context.getRequest<ApiRequest>();
    if (request.requestSignal?.aborted) {
      response.status(499).end();
    } else if (error instanceof Conflict) {
      response.status(409).json({ error: error.message });
    } else if (error instanceof HttpException) {
      const status = error.getStatus();
      response.status(status).json({ error: status === 404 && error.message.startsWith('Cannot ')
        ? '未找到页面或接口' : error.message });
    } else {
      this.logger.error({ event: 'http.failed', requestId: request.requestId, reason: failureReason(error) });
      response.status(500).json({ error: '服务器处理失败' });
    }
  }
}

export async function createApplication(options: RuntimeOptions & { serveWeb?: boolean } = {}) {
  @Module({ imports: [RuntimeModule.configure(options), AuthModule, DocumentsModule, KnowledgeModule], controllers: [HealthController] })
  class AppModule {}

  const server = express();
  server.enable('case sensitive routing');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, new ExpressAdapter(server), {
    bodyParser: false, abortOnError: false, logger: options.externalServices ? undefined : false,
  });
  app.disable('x-powered-by');
  app.use((request: Request, response: Response, next: NextFunction) => {
    const host = request.headers.host ?? '';
    if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host)) {
      response.status(403).send('Invalid host');
      return;
    }
    if (request.path.startsWith('/api/')) {
      response.setHeader('Cache-Control', 'no-store');
      (request as ApiRequest).requestId = randomUUID();
      response.setHeader('X-Request-Id', (request as ApiRequest).requestId);
      const origin = request.get('Origin');
      if (origin && !['GET', 'HEAD'].includes(request.method) && origin !== `${request.protocol}://${host}`) {
        response.status(403).json({ error: '请求来源无效' });
        return;
      }
      const abort = new AbortController();
      (request as ApiRequest).requestSignal = abort.signal;
      response.once('close', () => {
        if (!response.writableFinished) abort.abort();
      });
    }
    next();
  });
  const { metricsToken, observability } = app.get(Runtime);
  server.get('/metrics', (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    if (!metricsToken) return response.status(404).end();
    if (!authorizedScrape(metricsToken, request.get('Authorization'))) {
      return response.status(401).setHeader('WWW-Authenticate', 'Bearer').end();
    }
    return response.setHeader('Content-Type', 'text/plain; version=0.0.4; charset=utf-8').end(observability.render());
  });
  const parseJson = express.json({ limit: 4096 });
  app.use('/api', (request: Request, response: Response, next: NextFunction) => {
    parseJson(request, response, (error?: { status?: number }) => {
      if (!error) next();
      else if (error.status === 413) response.status(413).json({ error: '请求过大' });
      else response.status(error.status && error.status >= 400 && error.status < 500 ? error.status : 400)
        .json({ error: '无法解析 JSON 请求' });
    });
  });
  if (options.serveWeb) {
    const webRoot = resolve('frontend/dist');
    app.use('/assets', express.static(resolve(webRoot, 'assets'), { index: false }));
    server.get('/', (_request, response) => {
      response.sendFile(resolve(webRoot, 'index.html'), (error) => {
        if (error && !response.headersSent) response.status(503).send('Run npm run build to enable the interface.');
      });
    });
  }
  app.useGlobalFilters(new ApiExceptionFilter());
  return app;
}
