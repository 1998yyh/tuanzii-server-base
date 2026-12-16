import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  ServiceUnavailableException,
  SetMetadata,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { createVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Request } from 'express';
import { logContext } from '../../logs/file-logger';
import { UsersService } from '../../users/users.service';
import { UserRole } from '../../users/users.entity';

export const INTERNAL_AGENT_PUBLIC_KEY = Symbol('INTERNAL_AGENT_PUBLIC_KEY');
export const SERVICE_SCOPE_KEY = 'internal_agent_service_scope';

export const EXPECTED_SERVICE_ISS = 'tuanzii-agent-server';
export const EXPECTED_SERVICE_SUB = 'agent-service';
export const EXPECTED_SERVICE_AUD = 'tuanzii-server-base';
export const MAX_SERVICE_TOKEN_TTL_SECONDS = 120;
const CLOCK_SKEW_SECONDS = 30;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 允许省略 actor_user_id 的系统级 scope（仅限显式白名单） */
const SYSTEM_SCOPES_WITHOUT_ACTOR = new Set<string>([
  'identity:seed',
  'identity:verify',
  'maintenance:control',
]);

export interface ServiceClaims {
  iss: string;
  sub: string;
  aud: string;
  actor_user_id?: string;
  scope: string;
  agent_id?: string;
  run_id?: string;
  trace_id?: string;
  iat: number;
  exp: number;
  jti: string;
}

export interface ServiceActor {
  id: string;
  role: UserRole;
  username: string;
}

export interface InternalAgentRequest extends Request {
  serviceClaims?: ServiceClaims;
  serviceActor?: ServiceActor;
}

export const RequireServiceScope = (...scopes: string[]) => SetMetadata(SERVICE_SCOPE_KEY, scopes);

function decodeBase64UrlJson<T>(segment: string): T {
  const json = Buffer.from(segment, 'base64url').toString('utf8');
  return JSON.parse(json) as T;
}

/**
 * Agent → Base 内部短期非对称服务 JWT（RS256）认证守卫（ADR-010）。
 *
 * - 强制算法 RS256、iss/sub/aud、exp - iat <= 120s、jti、scope；
 * - 拒绝任何浏览器 Cookie 或用户 HS256 Bearer JWT 冒充；
 * - 用户态 scope 强制要求合法 UUID actor_user_id 并查库核实用户存在；
 * - 系统级 scope 仅 identity:seed / identity:verify / maintenance:control 可省略 actor_user_id，
 *   且 identity:seed 严禁访问其他任何端点。
 */
@Injectable()
export class InternalAgentAuthGuard implements CanActivate {
  private cachedPublicKey: string | null | undefined;

  constructor(
    private readonly reflector: Reflector,
    private readonly usersService: UsersService,
    @Optional() private readonly config?: ConfigService,
    @Optional() @Inject(INTERNAL_AGENT_PUBLIC_KEY) private readonly injectedPublicKey?: string,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredScopes = this.reflector.getAllAndOverride<string[]>(SERVICE_SCOPE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!requiredScopes?.length) {
      throw new ForbiddenException('内部接口未声明所需 scope');
    }

    const publicKey = this.resolvePublicKey();
    if (!publicKey) {
      throw new ServiceUnavailableException('内部服务认证公钥未配置');
    }

    const request = context.switchToHttp().getRequest<InternalAgentRequest>();
    const authHeader = request.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new UnauthorizedException('缺少有效的内部服务认证令牌');
    }

    const token = authHeader.slice('Bearer '.length).trim();
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !p)) {
      throw new UnauthorizedException('内部服务认证令牌格式无效');
    }

    let header: { alg?: unknown; typ?: unknown };
    let claims: Partial<ServiceClaims>;
    try {
      header = decodeBase64UrlJson(parts[0]);
      claims = decodeBase64UrlJson(parts[1]);
    } catch {
      throw new UnauthorizedException('内部服务认证令牌解析失败');
    }

    // 严格锁定 RS256，防止 HS256 用户令牌或 alg=none 绕过
    if (header.alg !== 'RS256') {
      throw new UnauthorizedException('内部服务认证令牌算法不受支持');
    }

    const signingInput = `${parts[0]}.${parts[1]}`;
    const signature = Buffer.from(parts[2], 'base64url');
    const verifier = createVerify('RSA-SHA256');
    verifier.update(signingInput);
    verifier.end();
    if (!verifier.verify(publicKey, signature)) {
      throw new UnauthorizedException('内部服务认证令牌签名无效');
    }

    if (
      claims.iss !== EXPECTED_SERVICE_ISS ||
      claims.sub !== EXPECTED_SERVICE_SUB ||
      claims.aud !== EXPECTED_SERVICE_AUD
    ) {
      throw new UnauthorizedException('内部服务认证令牌声明不匹配');
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (
      typeof claims.iat !== 'number' ||
      typeof claims.exp !== 'number' ||
      !Number.isFinite(claims.iat) ||
      !Number.isFinite(claims.exp) ||
      claims.exp <= nowSec ||
      claims.exp - claims.iat <= 0 ||
      claims.exp - claims.iat > MAX_SERVICE_TOKEN_TTL_SECONDS ||
      claims.iat > nowSec + CLOCK_SKEW_SECONDS
    ) {
      throw new UnauthorizedException('内部服务认证令牌已过期或有效期不合法');
    }

    if (typeof claims.jti !== 'string' || !claims.jti.trim() || claims.jti.length > 128) {
      throw new UnauthorizedException('内部服务认证令牌缺少有效 jti');
    }

    if (typeof claims.scope !== 'string' || !requiredScopes.includes(claims.scope)) {
      throw new ForbiddenException('内部服务认证令牌权限范围不足');
    }

    const validClaims = claims as ServiceClaims;
    request.serviceClaims = validClaims;
    // 只继承通过服务签名验证的链路 ID。不使用浏览器或代理传入的同名头。
    const log = logContext.getStore();
    const traceId = validClaims.trace_id;
    if (log && typeof traceId === 'string' && UUID_RE.test(traceId)) {
      log.traceId = traceId;
      request.res?.setHeader('X-Trace-Id', traceId);
    }

    if (SYSTEM_SCOPES_WITHOUT_ACTOR.has(validClaims.scope)) {
      return true;
    }

    // 所有用户态 scope 必须携带合法 UUID actor_user_id 且用户必须真实存在
    if (!validClaims.actor_user_id || !UUID_RE.test(validClaims.actor_user_id)) {
      throw new UnauthorizedException('内部服务认证令牌缺少合法的 actor_user_id');
    }

    const user = await this.usersService.findById(validClaims.actor_user_id);
    if (!user) {
      throw new UnauthorizedException('调用关联的用户不存在');
    }

    request.serviceActor = {
      id: user.id,
      role: user.role,
      username: user.username,
    };
    return true;
  }

  private resolvePublicKey(): string | null {
    if (this.injectedPublicKey) return this.injectedPublicKey;
    if (this.cachedPublicKey !== undefined) return this.cachedPublicKey;

    const inline =
      this.config?.get<string>('AGENT_SERVICE_PUBLIC_KEY') ?? process.env.AGENT_SERVICE_PUBLIC_KEY;
    if (inline?.trim()) {
      this.cachedPublicKey = inline.replace(/\\n/g, '\n');
      return this.cachedPublicKey;
    }

    const filePath =
      this.config?.get<string>('AGENT_SERVICE_PUBLIC_KEY_FILE') ??
      process.env.AGENT_SERVICE_PUBLIC_KEY_FILE;
    if (filePath?.trim()) {
      try {
        this.cachedPublicKey = readFileSync(filePath.trim(), 'utf8');
        return this.cachedPublicKey;
      } catch {
        this.cachedPublicKey = null;
        return null;
      }
    }

    this.cachedPublicKey = null;
    return null;
  }
}
