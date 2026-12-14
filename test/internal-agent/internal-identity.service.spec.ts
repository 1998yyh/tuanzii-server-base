import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { InternalIdentityService } from 'src/internal-agent/internal-identity.service';
import { TokenType } from 'src/auth/auth.service';
import { UserRole } from 'src/users/users.entity';

describe('InternalIdentityService（ADR-010 双模式会话验证）', () => {
  let usersService: { findById: jest.Mock };
  let userRepo: { find: jest.Mock; findOne: jest.Mock };
  let jwtService: { verify: jest.Mock };
  let browserSessions: { enabled: boolean; token: jest.Mock; authenticate: jest.Mock };
  let configValues: Record<string, string | undefined>;
  let config: { get: jest.Mock };
  let service: InternalIdentityService;

  const user = {
    id: '11111111-1111-4111-8111-111111111111',
    username: 'alice',
    role: UserRole.USER,
  };

  beforeEach(() => {
    configValues = { LEGACY_JWT_ENABLED: 'true' };
    usersService = {
      findById: jest.fn(async (id: string) => (id === user.id ? user : null)),
    };
    userRepo = {
      find: jest.fn(async () => [{ id: user.id, role: UserRole.USER }]),
      findOne: jest.fn(async () => ({ id: 'admin-1' })),
    };
    jwtService = {
      verify: jest.fn(() => ({ sub: user.id, type: TokenType.ACCESS })),
    };
    browserSessions = {
      enabled: true,
      token: jest.fn((req: { headers?: { cookie?: string } }) =>
        req.headers?.cookie?.includes('__Host-tuanzi_session=valid_tok') ? 'valid_tok' : undefined,
      ),
      authenticate: jest.fn(async (req: { method: string; headers: Record<string, string> }) => {
        if (req.method !== 'GET' && req.headers['x-tuanzi-csrf'] !== 'good-csrf') {
          throw new ForbiddenException('请求校验失败，请刷新后重试');
        }
        return {
          session: { id: 'sess-1', authVersion: 2 },
          user,
        };
      }),
    };
    config = { get: jest.fn((key: string) => configValues[key]) };
    service = new InternalIdentityService(
      usersService as never,
      userRepo as never,
      jwtService as never,
      browserSessions as never,
      config as never,
    );
  });

  it('浏览器 Cookie + Origin + CSRF 通过时返回 browser_session 模式', async () => {
    const res = await service.verifySession({
      method: 'POST',
      cookie: '__Host-tuanzi_session=valid_tok',
      origin: 'https://tuanzi.example.com',
      secFetchSite: 'same-origin',
      csrfToken: 'good-csrf',
    });

    expect(res).toEqual({
      id: user.id,
      role: UserRole.USER,
      username: 'alice',
      authMode: 'browser_session',
      sessionId: 'sess-1',
      authVersion: 2,
    });
  });

  it('写方法缺少有效 CSRF 时返回 403', async () => {
    await expect(
      service.verifySession({
        method: 'POST',
        cookie: '__Host-tuanzi_session=valid_tok',
        origin: 'https://tuanzi.example.com',
        csrfToken: 'bad-csrf',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('明确提供 Authorization 时只走 Bearer JWT，不回退 Cookie', async () => {
    const res = await service.verifySession({
      method: 'POST',
      authorization: 'Bearer access-jwt',
      cookie: '__Host-tuanzi_session=valid_tok',
    });

    expect(browserSessions.authenticate).not.toHaveBeenCalled();
    expect(res).toEqual({
      id: user.id,
      role: UserRole.USER,
      username: 'alice',
      authMode: 'bearer_jwt',
    });
  });

  it('LEGACY_JWT_ENABLED=false 时拒绝 Bearer JWT 返回 401', async () => {
    configValues.LEGACY_JWT_ENABLED = 'false';
    await expect(
      service.verifySession({
        method: 'GET',
        authorization: 'Bearer access-jwt',
      }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('checkSession 使用 touch=false 校验浏览器会话，登出后失效返回 401', async () => {
    const ok = await service.checkSession({
      cookie: '__Host-tuanzi_session=valid_tok',
      origin: 'https://tuanzi.example.com',
    });
    expect(ok).toEqual({
      valid: true,
      userId: user.id,
      sessionId: 'sess-1',
      authVersion: 2,
    });
    expect(browserSessions.authenticate).toHaveBeenCalledWith(expect.anything(), false);

    browserSessions.authenticate.mockRejectedValueOnce(
      new UnauthorizedException('登录状态已失效，请重新登录'),
    );
    await expect(
      service.checkSession({ cookie: '__Host-tuanzi_session=valid_tok' }),
    ).rejects.toThrow(UnauthorizedException);
  });

  it('getRoles 与 getSeedAdmin 返回最小投影', async () => {
    await expect(service.getRoles([user.id])).resolves.toEqual({
      roles: { [user.id]: UserRole.USER },
    });
    await expect(service.getSeedAdmin()).resolves.toEqual({ adminUserId: 'admin-1' });
  });
});
