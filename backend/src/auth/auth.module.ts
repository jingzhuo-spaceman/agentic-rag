import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, HttpCode, Inject, Module,
  NotFoundException, Param, Post, Req, Res, UnauthorizedException, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';
import { validPassword, validUsername } from '../database/knowledge-store.ts';
import { jsonObject, Runtime, sessionCookie, SessionGuard, sessionToken } from '../runtime/runtime.module.ts';
import type { AuthRequest } from '../runtime/runtime.module.ts';

const cookieOptions = { httpOnly: true, sameSite: 'strict' as const, path: '/' };

@Controller('api')
class AuthController {
  constructor(@Inject(Runtime) private readonly runtime: Runtime) {}

  @Post('session')
  @HttpCode(200)
  async login(@Body() input: unknown, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    const { username, password } = jsonObject(input);
    if (!validUsername(username) || typeof password !== 'string' || password.length > 128) {
      throw new UnauthorizedException('用户名或密码有误');
    }
    const token = await this.runtime.store.login(username, password);
    if (!token) throw new UnauthorizedException('用户名或密码有误');
    await this.runtime.store.logout(sessionToken(request));
    response.cookie(sessionCookie, token, { ...cookieOptions, maxAge: 8 * 60 * 60 * 1000 });
    return this.profile(username);
  }

  @Delete('session')
  @HttpCode(204)
  async logout(@Req() request: Request, @Res({ passthrough: true }) response: Response) {
    await this.runtime.store.logout(sessionToken(request));
    response.clearCookie(sessionCookie, cookieOptions);
  }

  @Post('register')
  async register(@Body() input: unknown) {
    const { code, password } = jsonObject(input);
    if (!validPassword(password)) throw new BadRequestException('密码应为 12 至 128 个字符');
    const username = typeof code === 'string' && /^[a-zA-Z0-9_-]{32}$/.test(code.trim())
      ? await this.runtime.store.register(code.trim(), password) : undefined;
    if (!username) throw new BadRequestException('邀请码无效、已使用或已过期');
    return { username };
  }

  @Get('me')
  @UseGuards(SessionGuard)
  me(@Req() request: AuthRequest) { return this.profile(request.username); }

  @Post('manage/invites')
  @UseGuards(SessionGuard)
  async invite(@Req() request: AuthRequest, @Body() input: unknown) {
    if (!await this.runtime.store.isAdmin(request.username, 'general')) throw new ForbiddenException('需要全员库管理员权限');
    const { username } = jsonObject(input);
    if (!validUsername(username)) throw new BadRequestException('用户名须为 1 至 32 个小写字母、数字、下划线或连字符');
    return this.runtime.store.invite(username);
  }

  @Post('manage/libraries/:library/access')
  @HttpCode(204)
  @UseGuards(SessionGuard)
  async manageAccess(@Req() request: AuthRequest, @Param('library') library: string, @Body() input: unknown) {
    const store = this.runtime.store;
    if (!await store.isAdmin(request.username, library)) throw new NotFoundException('未找到知识库');
    const { username, enabled } = jsonObject(input);
    if (typeof username !== 'string' || typeof enabled !== 'boolean') throw new BadRequestException('权限请求无效');
    if (!await store.setReader(username, library, enabled)) throw new NotFoundException('未找到账号');
  }

  private async profile(username: string) {
    const { store, pdfMode, agentAvailable } = this.runtime;
    return { username, libraries: await store.libraries(username), pdfMode, agentAvailable };
  }
}

@Module({ controllers: [AuthController] })
export class AuthModule {}
