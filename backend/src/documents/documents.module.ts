import { BadRequestException, Body, Controller, ForbiddenException, Get, HttpCode, Inject, Module,
  NotFoundException, Param, PayloadTooLargeException, Post, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { jsonObject, maxFile, Runtime, SessionGuard, withLink } from '../runtime/runtime.module.ts';
import type { AuthRequest } from '../runtime/runtime.module.ts';
import { uploadFormat } from './formats.ts';

@Controller('api/manage')
@UseGuards(SessionGuard)
class DocumentsController {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}

  @Get('documents')
  async list(@Req() request: AuthRequest) {
    return { documents: await this.runtime.store.managed(request.username) };
  }

  @Post('documents')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: maxFile + 1, files: 1, fields: 8, fieldSize: 8192, parts: 10 } }))
  async upload(@Req() request: AuthRequest, @Body() input: unknown, @UploadedFile() file: Express.Multer.File | undefined,
    @Res({ passthrough: true }) response: Response) {
    const { library, key = '', title = '', allowExternal } = jsonObject(input);
    const { store, pdfMode } = this.runtime;
    if (typeof library !== 'string' || !await store.isAdmin(request.username, library)) {
      throw new ForbiddenException('需要该库的管理员权限');
    }
    if (!file?.size) throw new BadRequestException('请选择非空文件');
    const documentKey = typeof key === 'string' ? key.trim() : null;
    if (documentKey === null || (documentKey && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(documentKey))) {
      throw new BadRequestException('文档标识须以小写英文字母或数字开头，只能包含小写英文字母、数字、连字符和下划线，最多 64 个字符，也可留空自动生成');
    }
    const documentTitle = typeof title === 'string' ? title.trim() : null;
    if (documentTitle === null || documentTitle.length > 120) throw new BadRequestException('文档标题最多 120 个字符');
    if (file.size > maxFile) throw new PayloadTooLargeException('文件大小上限为 10 MB');
    // Busboy decodes the multipart filename parameter as Latin-1 by default.
    const decoded = Buffer.from(file.originalname, 'latin1').toString('utf8');
    const original = /[^\u0000-\u00FF]/.test(file.originalname) || decoded.includes('\uFFFD') ? file.originalname : decoded;
    const filename = original.replace(/^.*[/\\]/, '').slice(0, 240);
    const format = uploadFormat(filename);
    if (!format) throw new BadRequestException('支持 Markdown、PDF、Word、PPT、Excel、HTML 和常见图片格式');
    const bytes = file.buffer;
    if (format === 'pdf' && bytes.toString('ascii', 0, 5) !== '%PDF-') throw new BadRequestException('需要有效的 PDF 文件');
    if (format === 'pdf' && pdfMode === 'cloud' && allowExternal !== 'true') {
      throw new BadRequestException('需要授权 MinerU 云端处理此 PDF');
    }
    if (format === 'md' && bytes.includes(0)) throw new BadRequestException('Markdown 必须是文本文件');
    const filenameTitle = filename.replace(/\.[^.]+$/, '').trim().slice(0, 120);
    const uploaded = await store.upload({ library, key: documentKey || randomUUID(), title: documentTitle || filenameTitle || '未命名文档', filename, format, bytes,
      localPdf: format === 'pdf' && pdfMode === 'local' });
    response.status(uploaded.duplicate ? 200 : 202);
    return uploaded;
  }

  @Get('versions/:id/preview')
  async preview(@Req() request: AuthRequest, @Param('id') id: string) {
    await this.requireVersion(request.username, id);
    return { sources: (await this.runtime.store.preview(id)).map(withLink) };
  }

  @Post('versions/:id/publish')
  @HttpCode(204)
  async publish(@Req() request: AuthRequest, @Param('id') id: string) {
    await this.requireVersion(request.username, id);
    await this.runtime.store.publish(id);
  }

  @Post('versions/:id/retry')
  @HttpCode(204)
  async retry(@Req() request: AuthRequest, @Param('id') id: string) {
    await this.requireVersion(request.username, id);
    await this.runtime.store.retry(id);
  }

  @Post('documents/:id/withdraw')
  @HttpCode(204)
  async withdraw(@Req() request: AuthRequest, @Param('id') id: string) {
    if (!await this.canManageDocument(request.username, id)) throw new NotFoundException('未找到文档');
    await this.runtime.store.withdraw(id);
  }

  private async canManageDocument(username: string, id: string) {
    const document = await this.runtime.store.document(id);
    return document && this.runtime.store.isAdmin(username, document.library);
  }

  private async requireVersion(username: string, id: string) {
    const version = await this.runtime.store.version(id);
    if (!version || !await this.canManageDocument(username, version.documentId)) throw new NotFoundException('未找到版本');
  }
}

@Module({ controllers: [DocumentsController] })
export class DocumentsModule {}
