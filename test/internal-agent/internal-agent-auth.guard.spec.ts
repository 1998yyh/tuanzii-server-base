import { logContext } from 'src/logs/file-logger';
import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createSign, generateKeyPairSync } from 'node:crypto';
import {
  EXPECTED_SERVICE_AUD,
  EXPECTED_SERVICE_ISS,
  EXPECTED_SERVICE_SUB,
  InternalAgentAuthGuard,
  InternalAgentRequest,
  SERVICE_SCOPE_KEY,
} from 'src/internal-agent/guards/internal-agent-auth.guard';
import { UserRole } from 'src/users/users.entity';

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { privateKey: otherPrivateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function signJwt(
  payload: Record<string, unknown>,
  options: { alg?: string; key?: string } = {},
): string {
  const header = { alg: options.alg ?? 'RS256', typ: 'JWT' };
  const p1 = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p2 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${p1}.${p2}`);
  signer.end();
  const sig = signer.sign(options.key ?? privateKey).toString('base64url');
  return `${p1}.${p2}.${sig}`;
}

const VALID_USER_ID = '11111111-1111-4111-8111-111111111111';

describe('InternalAgentAuthGuard', () => {
  let reflector: Reflector;
  let usersService: { findById: jest.Mock };
  let guard: InternalAgentAuthGuard;

  beforeEach(() => {
    reflector = {
      getAllAndOverride: jest.fn(),
    } as unknown as Reflector;
    usersService = {
      findById: jest.fn(async (id: string) =>
        id === VALID_USER_ID ? { id: VALID_USER_ID, username: 'alice', role: UserRole.USER } : null,
      ),
    };
    guard = new InternalAgentAuthGuard(reflector, usersService as never, undefined, publicKey);
  });

  function makeContext(
    requiredScopes: string[],
    headers: Record<string, string | undefined>,
  ): { ctx: ExecutionContext; req: InternalAgentRequest } {
    (reflector.getAllAndOverride as jest.Mock).mockImplementation((key: string) =>
      key === SERVICE_SCOPE_KEY ? requiredScopes : undefined,
    );
    const req = { headers } as unknown as InternalAgentRequest;
    const ctx = {
      getHandler: () => ({}),
      getClass: () => ({}),
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return { ctx, req };
  }

  function validClaims(overrides: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return {
      iss: EXPECTED_SERVICE_ISS,
      sub: EXPECTED_SERVICE_SUB,
      aud: EXPECTED_SERVICE_AUD,
      actor_user_id: VALID_USER_ID,
      scope: 'channels:read',
      iat: now,
      exp: now + 60,
      jti: 'jti-1',
      ...overrides,
    };
  }

  it('仅在内部令牌校验通过后采用签名内的 trace_id，保留本地请求 ID', async () => {
    const context = { requestId: 'base-request', traceId: 'base-trace' };
    const claims = validClaims({ trace_id: VALID_USER_ID });
    const run = (key: string) => {
      const token = signJwt(claims, { key });
      const { ctx } = makeContext(['channels:read'], { authorization: 'Bearer ' + token });
      return logContext.run(context, () => guard.canActivate(ctx));
    };
    await expect(run(otherPrivateKey)).rejects.toThrow(UnauthorizedException);
    expect(context.traceId).toBe('base-trace');
    await expect(run(privateKey)).resolves.toBe(true);
    expect(context).toEqual({ requestId: 'base-request', traceId: VALID_USER_ID });
  });

  it('合法 RS256 服务令牌放行并注入 serviceActor', async () => {
    const token = signJwt(validClaims());
    const { ctx, req } = makeContext(['channels:read'], { authorization: `Bearer ${token}` });

    await expect(guard.canActivate(ctx)).resolves.toBe(true);
    expect(req.serviceActor).toEqual({
      id: VALID_USER_ID,
      role: UserRole.USER,
      username: 'alice',
    });
  });

  it('拒绝仅携带浏览器 Cookie 而无服务令牌的请求', async () => {
    const { ctx } = makeContext(['channels:read'], {
      cookie: '__Host-tuanzi_session=abc',
    });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('拒绝非 RS256 算法（如 HS256 浏览器用户 JWT 冒充）', async () => {
    const token = signJwt(validClaims(), { alg: 'HS256' });
    const { ctx } = makeContext(['channels:read'], { authorization: `Bearer ${token}` });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('拒绝错误签名密钥签发的令牌', async () => {
    const token = signJwt(validClaims(), { key: otherPrivateKey });
    const { ctx } = makeContext(['channels:read'], { authorization: `Bearer ${token}` });
    await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
  });

  it('拒绝错误的 iss / aud / sub', async () => {
    for (const patch of [{ iss: 'other' }, { aud: 'other' }, { sub: 'other' }]) {
      const token = signJwt(validClaims(patch));
      const { ctx } = makeContext(['channels:read'], { authorization: `Bearer ${token}` });
      await expect(guard.canActivate(ctx)).rejects.toThrow(UnauthorizedException);
    }
  });

  it('拒绝已过期或 TTL 超过 120s 的令牌', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = signJwt(validClaims({ iat: now - 100, exp: now - 1 }));
    const tooLong = signJwt(validClaims({ iat: now, exp: now + 300 }));

    await expect(
      guard.canActivate(makeContext(['channels:read'], { authorization: `Bearer ${expired}` }).ctx),
    ).rejects.toThrow(UnauthorizedException);
    await expect(
      guard.canActivate(makeContext(['channels:read'], { authorization: `Bearer ${tooLong}` }).ctx),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('scope 不匹配返回 403', async () => {
    const token = signJwt(validClaims({ scope: 'tools:read' }));
    const { ctx } = makeContext(['channels:resolve'], { authorization: `Bearer ${token}` });
    await expect(guard.canActivate(ctx)).rejects.toThrow(ForbiddenException);
  });

  it('用户态接口缺少 actor_user_id 或用户不存在时拒绝', async () => {
    const noActor = signJwt(validClaims({ actor_user_id: undefined }));
    await expect(
      guard.canActivate(makeContext(['channels:read'], { authorization: `Bearer ${noActor}` }).ctx),
    ).rejects.toThrow(UnauthorizedException);

    const unknownUser = signJwt(
      validClaims({ actor_user_id: '22222222-2222-4222-8222-222222222222' }),
    );
    await expect(
      guard.canActivate(
        makeContext(['channels:read'], { authorization: `Bearer ${unknownUser}` }).ctx,
      ),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('identity:seed 允许省略 actor_user_id，但严禁越权访问其他接口', async () => {
    const seedToken = signJwt(validClaims({ scope: 'identity:seed', actor_user_id: undefined }));
    const seedCtx = makeContext(['identity:seed'], { authorization: `Bearer ${seedToken}` }).ctx;
    await expect(guard.canActivate(seedCtx)).resolves.toBe(true);

    const otherCtx = makeContext(['channels:read'], { authorization: `Bearer ${seedToken}` }).ctx;
    await expect(guard.canActivate(otherCtx)).rejects.toThrow(ForbiddenException);
  });
});
