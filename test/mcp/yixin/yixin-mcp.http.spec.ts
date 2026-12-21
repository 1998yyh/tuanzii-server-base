import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { json } from 'express';
import { createSign, generateKeyPairSync, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { YixinClient } from '../../../src/integrations/yixin/yixin.client';
import { YixinService } from '../../../src/integrations/yixin/yixin.service';
import { YixinApiError } from '../../../src/integrations/yixin/yixin.types';
import { YixinMcpController } from '../../../src/mcp/yixin/yixin-mcp.controller';
import { YixinMcpTools } from '../../../src/mcp/yixin/yixin-mcp.tools';
import {
  EXPECTED_SERVICE_AUD,
  EXPECTED_SERVICE_ISS,
  EXPECTED_SERVICE_SUB,
  INTERNAL_AGENT_PUBLIC_KEY,
  InternalAgentAuthGuard,
} from '../../../src/internal-agent/guards/internal-agent-auth.guard';
import { UsersService } from '../../../src/users/users.service';
import { UserRole } from '../../../src/users/users.entity';

function signServiceJwt(
  privateKey: string,
  claims: { scope: string; actor_user_id?: string; agent_id?: string },
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: EXPECTED_SERVICE_ISS,
      sub: EXPECTED_SERVICE_SUB,
      aud: EXPECTED_SERVICE_AUD,
      iat: now,
      exp: now + 60,
      jti: randomUUID(),
      ...claims,
    }),
  ).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  signer.end();
  const sig = signer.sign(privateKey).toString('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('YixinMcpController (Streamable HTTP + RS256 鉴权与工具端到端)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });

  const adminId = '11111111-1111-4111-8111-111111111111';
  const normalUserId = '22222222-2222-4222-8222-222222222222';
  const allowedUserId = '33333333-3333-4333-8333-333333333333';

  let app: INestApplication;
  let mcpUrl: string;
  let mockYixinClient: {
    isConfigured: jest.Mock;
    search: jest.Mock;
    queryFinDb: jest.Mock;
    fetchDocument: jest.Mock;
    queryIndustry: jest.Mock;
  };

  beforeEach(async () => {
    mockYixinClient = {
      isConfigured: jest.fn(() => true),
      search: jest.fn(async (req) => ({
        success: true,
        result: [
          {
            query: req.query,
            source: req.source,
            status: 'success',
            content: [{ title: '示例公告', snippet: '摘要内容', extra: { doc_id: 'doc-1' } }],
          },
        ],
      })),
      queryFinDb: jest.fn(async (req) => ({
        success: true,
        result: [
          {
            query: req.query,
            status: 'success',
            content: '| 指标 | 数值 |\n|---|---|\n| 营收 | 100亿 |',
          },
        ],
      })),
      fetchDocument: jest.fn(async (req) => ({
        success: true,
        type: req.doc_id ? 'document' : 'web',
        doc_id: req.doc_id ?? req.url,
        content: '正文 Markdown 内容',
      })),
      queryIndustry: jest.fn(async () => ({
        success: true,
        code: 0,
        message: 'success',
        data: { status: 'ok', module: 'supply', columns: ['客户'], rows: [['比亚迪']] },
      })),
    };

    const usersService = {
      findById: jest.fn(async (id: string) => {
        if (id === adminId) return { id: adminId, role: UserRole.ADMIN, username: 'admin' };
        if (id === normalUserId)
          return { id: normalUserId, role: UserRole.USER, username: 'user1' };
        if (id === allowedUserId)
          return { id: allowedUserId, role: UserRole.USER, username: 'vip' };
        return null;
      }),
    };

    const configService = {
      get: jest.fn((key: string) => {
        if (key === 'YIXIN_ALLOWED_USER_IDS') return allowedUserId;
        return undefined;
      }),
    };

    const moduleRef = await Test.createTestingModule({
      controllers: [YixinMcpController],
      providers: [
        YixinService,
        YixinMcpTools,
        InternalAgentAuthGuard,
        { provide: YixinClient, useValue: mockYixinClient },
        { provide: UsersService, useValue: usersService },
        { provide: ConfigService, useValue: configService },
        { provide: INTERNAL_AGENT_PUBLIC_KEY, useValue: publicKey },
      ],
    }).compile();

    app = moduleRef.createNestApplication({ bodyParser: false });
    app.use(json({ limit: '5mb' }));
    app.setGlobalPrefix('api');
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    mcpUrl = `http://127.0.0.1:${address.port}/api/internal/agent/v1/mcp/yixin`;
  });

  afterEach(async () => {
    await app.close();
  });

  it('拦截无令牌(401)、错误 scope(403) 以及未授权普通用户(403)', async () => {
    const noAuth = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(noAuth.status).toBe(401);

    const wrongScopeToken = signServiceJwt(privateKey, {
      scope: 'tools:read',
      actor_user_id: adminId,
    });
    const wrongScopeRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${wrongScopeToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(wrongScopeRes.status).toBe(403);

    const unauthorizedUserToken = signServiceJwt(privateKey, {
      scope: 'mcp:yixin',
      actor_user_id: normalUserId,
    });
    const forbiddenRes = await fetch(mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${unauthorizedUserToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(forbiddenRes.status).toBe(403);
  });

  it('管理员与白名单用户可通过标准 MCP StreamableHTTP 发现并调用全部 4 个工具', async () => {
    for (const actorId of [adminId, allowedUserId]) {
      const client = new Client({ name: 'test-agent', version: '1.0.0' }, { capabilities: {} });
      const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set(
            'Authorization',
            `Bearer ${signServiceJwt(privateKey, {
              scope: 'mcp:yixin',
              actor_user_id: actorId,
              agent_id: 'agent-1',
            })}`,
          );
          return globalThis.fetch(input, { ...init, headers });
        },
      });

      try {
        await client.connect(transport);
        const list = await client.listTools();
        const names = list.tools.map((t) => t.name).sort();
        expect(names).toEqual(['yixin_fetch', 'yixin_fin_db', 'yixin_industry', 'yixin_search']);

        const searchRes = await client.callTool({
          name: 'yixin_search',
          arguments: { query: '宁德时代', source: 'rumour' },
        });
        expect(searchRes.isError).not.toBe(true);
        const searchPayload = JSON.parse(
          (searchRes.content as Array<{ text: string }>)[0].text,
        ) as { success: boolean; disclaimer?: string };
        expect(searchPayload.success).toBe(true);
        expect(searchPayload.disclaimer).toContain('未经证实');

        const finDbRes = await client.callTool({
          name: 'yixin_fin_db',
          arguments: { query: '宁德时代近四季营收', mode: 'deep' },
        });
        expect(finDbRes.isError).not.toBe(true);

        const fetchRes = await client.callTool({
          name: 'yixin_fetch',
          arguments: { doc_id: 'doc-1', source: 'announcement' },
        });
        expect(fetchRes.isError).not.toBe(true);

        const industryRes = await client.callTool({
          name: 'yixin_industry',
          arguments: { question: '宁德时代主要客户' },
        });
        expect(industryRes.isError).not.toBe(true);
      } finally {
        await client.close();
      }
    }
  });

  it('Yixin 上游异常返回 MCP isError=true 与结构化错误信息', async () => {
    mockYixinClient.queryFinDb.mockRejectedValueOnce(
      new YixinApiError('Yixin 调用频率或配额超限，请稍后重试', {
        status: 429,
        code: 'YIXIN_RATE_LIMITED',
        retryable: true,
      }),
    );

    const client = new Client({ name: 'test-agent', version: '1.0.0' }, { capabilities: {} });
    const transport = new StreamableHTTPClientTransport(new URL(mcpUrl), {
      fetch: (input, init) => {
        const headers = new Headers(init?.headers);
        headers.set(
          'Authorization',
          `Bearer ${signServiceJwt(privateKey, {
            scope: 'mcp:yixin',
            actor_user_id: adminId,
          })}`,
        );
        return globalThis.fetch(input, { ...init, headers });
      },
    });

    try {
      await client.connect(transport);
      const res = await client.callTool({
        name: 'yixin_fin_db',
        arguments: { query: '茅台毛利率' },
      });
      expect(res.isError).toBe(true);
      const body = JSON.parse((res.content as Array<{ text: string }>)[0].text) as {
        success: boolean;
        code: string;
        error: string;
      };
      expect(body).toEqual({
        success: false,
        code: 'YIXIN_RATE_LIMITED',
        error: 'Yixin 调用频率或配额超限，请稍后重试',
        retryable: true,
      });

      // 上游 HTTP 成功也可能携带失败结果，需保留诊断字段并让 MCP 客户端识别错误。
      const failure = {
        success: false,
        result: [],
        failure_code: 'planner_error',
        retryable: true,
      };
      mockYixinClient.queryFinDb.mockResolvedValueOnce(failure);
      const businessError = await client.callTool({
        name: 'yixin_fin_db',
        arguments: { query: '茅台毛利率' },
      });
      expect(businessError.isError).toBe(true);
      expect(JSON.parse((businessError.content as Array<{ text: string }>)[0].text)).toEqual(
        failure,
      );
    } finally {
      await client.close();
    }
  });
});
