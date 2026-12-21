import { YixinClient } from '../../../src/integrations/yixin/yixin.client';
import { YixinService } from '../../../src/integrations/yixin/yixin.service';
import { YixinApiError } from '../../../src/integrations/yixin/yixin.types';

describe('YixinClient & YixinService', () => {
  it('未配置 YIXIN_API_KEY 时直接 fail-closed 返回 YIXIN_NOT_CONFIGURED，不发起网络请求', async () => {
    const fetchFn = jest.fn();
    const client = new YixinClient(undefined, { apiKey: '', fetchFn });
    const service = new YixinService(client);

    expect(service.isConfigured()).toBe(false);
    await expect(service.search({ query: '贵州茅台' })).rejects.toMatchObject({
      name: 'YixinApiError',
      status: 503,
      code: 'YIXIN_NOT_CONFIGURED',
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('正确发送 X-API-KEY 与路径，并兼容 fin_db 响应 JSON 前导空白', async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const fetchFn = jest.fn(async (input: string | URL, init?: RequestInit) => {
      calls.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ''),
      });
      return new Response(
        '   \n\t {"success":true,"result":[{"status":"success","content":"| 季度 | 营收 |"}]}',
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    });

    const client = new YixinClient(undefined, {
      apiKey: 'yx-secret-key',
      baseUrl: 'https://openapi.billionsintelligence.com/api/',
      fetchFn,
    });
    const service = new YixinService(client);

    const res = await service.queryFinDb(
      { query: '  宁德时代近四个季度营收  ', mode: 'deep' },
      { actorUserId: 'u1', agentId: 'a1' },
    );

    expect(res.success).toBe(true);
    expect(res.result?.[0]?.content).toContain('营收');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://openapi.billionsintelligence.com/api/v1/fin_db');
    expect(calls[0].headers['X-API-KEY']).toBe('yx-secret-key');
    expect(JSON.parse(calls[0].body)).toEqual({
      query: '宁德时代近四个季度营收',
      data_sources: 'auto',
      mode: 'deep',
    });
  });

  it('上游 401/403/429/504 返回结构化 YixinApiError 且错误消息绝不泄露密钥', async () => {
    const secret = 'yx-super-secret-token';
    for (const [status, expectedCode] of [
      [401, 'YIXIN_UNAUTHORIZED'],
      [403, 'YIXIN_FORBIDDEN'],
      [429, 'YIXIN_RATE_LIMITED'],
      [504, 'YIXIN_GATEWAY_TIMEOUT'],
    ] as const) {
      const fetchFn = jest.fn(async () => new Response(JSON.stringify({ error: '' }), { status }));
      const client = new YixinClient(undefined, { apiKey: secret, fetchFn });

      let caught: unknown;
      try {
        await client.search({ query: '测试' });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(YixinApiError);
      expect((caught as YixinApiError).status).toBe(status);
      expect((caught as YixinApiError).code).toBe(expectedCode);
      expect((caught as YixinApiError).message).not.toContain(secret);
    }
  });

  it('YixinService 在本地拦截非法入参，避免消耗上游配额', async () => {
    const fetchFn = jest.fn();
    const service = new YixinService(new YixinClient(undefined, { apiKey: 'k', fetchFn }));

    await expect(service.search({ query: '   ' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.search({ query: 'btc', source: 'telegram' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      service.search({ query: '茅台', source: 'weibo', published_after: '2026-01-01' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(service.fetchDocument({})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      service.fetchDocument({ url: 'https://example.com', doc_id: '123', source: 'announcement' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(service.fetchDocument({ doc_id: 'abc' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      service.fetchDocument({ doc_id: 'not-numeric', source: 'twitter' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      service.fetchDocument({ doc_id: '12345', source: 'wechat_mp' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(service.fetchDocument({ doc_id: '12345', source: 'zhihu' })).rejects.toMatchObject(
      { code: 'INVALID_ARGUMENT' },
    );
    await expect(
      service.fetchDocument({ doc_id: '12345', source: 'weibo', keyword: '财报' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await expect(service.queryIndustry({ question: '' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(service.queryIndustry({ question: 'a'.repeat(501) })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('queryIndustry 默认使用 module=auto 且 include_graph=false', async () => {
    let sentBody = '';
    const fetchFn = jest.fn(async (_input: string | URL, init?: RequestInit) => {
      sentBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          success: true,
          code: 0,
          message: 'success',
          data: { status: 'ok', module: 'supply', columns: ['客户'], rows: [['特斯拉']] },
        }),
        { status: 200 },
      );
    });
    const service = new YixinService(new YixinClient(undefined, { apiKey: 'k', fetchFn }));
    const res = await service.queryIndustry({ question: '宁德时代主要客户有哪些？' });

    expect(res.success).toBe(true);
    expect(JSON.parse(sentBody)).toEqual({
      question: '宁德时代主要客户有哪些？',
      module: 'auto',
      include_graph: false,
    });
  });
});
