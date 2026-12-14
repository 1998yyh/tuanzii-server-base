import { Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import type { Request } from 'express';
import { BrowserSessionsService } from '../auth/browser-sessions.service';
import type { SessionRequest } from '../auth/browser-sessions.service';
import { TokenPayload, TokenType } from '../auth/auth.service';
import { UsersService } from '../users/users.service';
import { User, UserRole } from '../users/users.entity';
import { CheckSessionDto, VerifySessionDto } from './dto/internal-agent.dto';
import { ServiceActor } from './guards/internal-agent-auth.guard';

export interface VerifiedSessionResult {
  id: string;
  role: UserRole;
  username: string;
  authMode: 'browser_session' | 'bearer_jwt';
  sessionId?: string;
  authVersion?: number;
}

/**
 * Base 内部身份服务（ADR-010）：
 * - 完整复现 JwtAuthGuard 双模式决策树（统一浏览器 Session Cookie + CSRF + Origin 与 Bearer JWT）；
 * - 提供 SSE 30s 轻量会话存活复检（checkSession）；
 * - 提供 actor、批量角色与 seed-admin 查询。
 */
@Injectable()
export class InternalIdentityService {
  constructor(
    private readonly usersService: UsersService,
    @InjectRepository(User)
    private readonly userRepo: Repository<User>,
    private readonly jwtService: JwtService,
    @Optional() private readonly browserSessions?: BrowserSessionsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  async verifySession(dto: VerifySessionDto): Promise<VerifiedSessionResult> {
    const syntheticReq = this.buildSyntheticRequest(dto);

    // 与 JwtAuthGuard 完全一致：明确提供 Authorization 时只按 Bearer 验证，不回退 Cookie
    if (
      dto.authorization === undefined &&
      this.browserSessions?.enabled &&
      this.browserSessions.token(syntheticReq)
    ) {
      const { session, user } = await this.browserSessions.authenticate(
        syntheticReq,
        dto.touch !== false,
      );
      return {
        id: user.id,
        role: user.role,
        username: user.username,
        authMode: 'browser_session',
        sessionId: session.id,
        authVersion: session.authVersion,
      };
    }

    if (this.config?.get<string>('LEGACY_JWT_ENABLED') === 'false') {
      throw new UnauthorizedException('请通过统一登录入口登录');
    }

    const authHeader = dto.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    let payload: TokenPayload;
    try {
      payload = this.jwtService.verify<TokenPayload>(token);
    } catch {
      throw new UnauthorizedException('登录状态已失效，请重新登录');
    }

    if (payload.type !== TokenType.ACCESS) {
      throw new UnauthorizedException('无效的访问令牌');
    }

    const user = await this.usersService.findById(payload.sub);
    if (!user) {
      throw new UnauthorizedException('用户不存在');
    }

    return {
      id: user.id,
      role: user.role,
      username: user.username,
      authMode: 'bearer_jwt',
    };
  }

  /**
   * 轻量复检浏览器会话是否仍有效（touch=false），供 Agent 侧 SSE 每 30s 轮询实现主动断流。
   */
  async checkSession(dto: CheckSessionDto): Promise<{
    valid: true;
    userId: string;
    sessionId: string;
    authVersion: number;
  }> {
    if (!this.browserSessions?.enabled) {
      throw new UnauthorizedException('统一登录尚未启用');
    }
    const syntheticReq = this.buildSyntheticRequest({
      method: 'GET',
      cookie: dto.cookie,
      origin: dto.origin,
      secFetchSite: dto.secFetchSite,
    });
    const { session, user } = await this.browserSessions.authenticate(syntheticReq, false);
    return {
      valid: true,
      userId: user.id,
      sessionId: session.id,
      authVersion: session.authVersion,
    };
  }

  getActor(actor: ServiceActor): ServiceActor {
    return {
      id: actor.id,
      role: actor.role,
      username: actor.username,
    };
  }

  async getRoles(ids: string[]): Promise<{ roles: Record<string, UserRole> }> {
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return { roles: {} };
    const users = await this.userRepo.find({
      where: { id: In(uniqueIds) },
      select: ['id', 'role'],
    });
    const roles: Record<string, UserRole> = {};
    for (const u of users) {
      roles[u.id] = u.role;
    }
    return { roles };
  }

  async getSeedAdmin(): Promise<{ adminUserId: string | null }> {
    const admin = await this.userRepo.findOne({
      where: { role: UserRole.ADMIN },
      order: { createdAt: 'ASC' },
      select: ['id'],
    });
    return { adminUserId: admin?.id ?? null };
  }

  private buildSyntheticRequest(dto: {
    method: string;
    authorization?: string;
    cookie?: string;
    origin?: string;
    secFetchSite?: string;
    csrfToken?: string;
  }): SessionRequest {
    const headers: Record<string, string | undefined> = {
      ...(dto.authorization !== undefined ? { authorization: dto.authorization } : {}),
      ...(dto.cookie !== undefined ? { cookie: dto.cookie } : {}),
      ...(dto.origin !== undefined ? { origin: dto.origin } : {}),
      ...(dto.secFetchSite !== undefined ? { 'sec-fetch-site': dto.secFetchSite } : {}),
      ...(dto.csrfToken !== undefined ? { 'x-tuanzi-csrf': dto.csrfToken } : {}),
    };
    return {
      method: dto.method.toUpperCase(),
      headers,
    } as unknown as Request as SessionRequest;
  }
}
