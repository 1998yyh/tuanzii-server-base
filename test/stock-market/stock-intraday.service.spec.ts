import { Logger } from '@nestjs/common';
import { assertPublicUrl } from 'src/common/utils/ssrf.util';
import { parseIntraday } from 'src/stock-market/intraday-source';
import { StockIntradayService } from 'src/stock-market/stock-intraday.service';

jest.mock('src/common/utils/ssrf.util', () => ({
  assertPublicUrl: jest.fn(async (s: string) => new URL(s)),
}));

const start = Date.parse('2026-12-30T02:15:04Z');
const code = '600519';
function payload(symbol = code) {
  return {
    rc: 0,
    data: {
      code: symbol,
      market: symbol.startsWith('6') ? 1 : 0,
      preClose: 10,
      time: (Date.now() - 1000) / 1000,
      trends: [
        '2026-12-30 09:30,10.10,10.20,10.20,10.09,16,16320,10.200',
        '2026-12-30 10:15,10.40,10.50,10.60,10.30,8,8400,10.300',
        '2026-12-30 10:16,10.50,10.51,10.57,10.41,2,2102,10.316',
      ],
    },
  };
}
const success = (symbol = code) => Response.json(payload(symbol));
const failure = (status: number, after?: string) =>
  new Response(null, {
    status,
    headers: after ? { 'Retry-After': after } : undefined,
  });

describe('分时行情', () => {
  let service: StockIntradayService;
  let fetcher: jest.SpiedFunction<typeof fetch>;
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(start);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    service = new StockIntradayService();
    fetcher = jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      return success(url.searchParams.get('secid')!.split('.')[1]);
    });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('一日分时仅请求一次，使用上游时间与均价，保留未完成末点和真实日内高低价', async () => {
    const r = await service.get(code);
    expect(r).toMatchObject({
      code,
      issue: null,
      retryAfterSeconds: 0,
      quote: {
        source: 'eastmoney-trends',
        date: '2026-12-30',
        asOf: '2026-12-30T02:15:03.000Z',
        fetchedAt: '2026-12-30T02:15:04.000Z',
        prevClose: 10,
        open: 10.1,
        high: 10.6,
        low: 10.09,
        price: 10.51,
        change: 0.51,
        changePercent: 5.1,
      },
    });
    expect(r.quote?.points.at(-1)).toEqual({
      time: '10:16',
      price: 10.51,
      average: 10.316,
      volume: 2,
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    const url = new URL(String(fetcher.mock.calls[0][0]));
    expect(url.origin + url.pathname).toBe(
      'https://push2his.eastmoney.com/api/qt/stock/trends2/get',
    );
    expect(url.searchParams.get('ndays')).toBe('1');
    expect(url.searchParams.get('secid')).toBe('1.600519');
    expect(assertPublicUrl).toHaveBeenCalledWith(url.href);
    expect(fetcher.mock.calls[0][1]?.redirect).toBe('error');
    await service.get('000001');
    expect(String(fetcher.mock.calls[1][0])).toContain('secid=0.000001');
  });

  it('缺少上游时钟不能冒用抓取时间，无成交或无均价不填造价格', () => {
    const raw = payload();
    raw.data.time = 0;
    raw.data.trends = ['2026-12-30 09:30,0,10,0,0,0,0,-'];
    expect(parseIntraday(code, raw, start)).toMatchObject({
      asOf: null,
      open: null,
      high: null,
      low: null,
      points: [{ average: null, volume: 0 }],
    });
  });

  it.each([
    ['股票不匹配', { code: '000001' }],
    ['市场不匹配', { market: 0 }],
    ['没有昨收', { preClose: 0 }],
    ['无数据', { trends: [] }],
    ['乱序', { trends: payload().data.trends.slice().reverse() }],
    [
      '日期不一致',
      { trends: ['2026-12-29 09:30,10,10,10,10,1,1000,10', payload().data.trends[1]] },
    ],
    ['时间错误', { trends: ['2026-12-30 12:11,10,10,10,10,1,1000,10'] }],
    ['价格为空', { trends: ['2026-12-30 09:30,10,,10,10,1,1000,10'] }],
    ['负成交量', { trends: ['2026-12-30 09:30,10,10,10,10,-1,1000,10'] }],
    ['无效高低价', { trends: ['2026-12-30 09:30,10,10,9,10,1,1000,10'] }],
  ])('拒绝无效行情 %s', (_, fields) => {
    const raw = payload();
    Object.assign(raw.data, fields);
    expect(() => parseIntraday(code, raw, start)).toThrow();
  });

  it('同股一百人合并、跨间隔共享缓存，不同代码独立', async () => {
    const replies = await Promise.all(Array.from({ length: 100 }, () => service.get(code)));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(new Set(replies.map((r) => r.quote)).size).toBe(1);
    expect((await service.get('000001')).code).toBe('000001');
    jest.setSystemTime(start + 4999);
    await service.get(code, 5);
    expect(fetcher).toHaveBeenCalledTimes(2);
    jest.setSystemTime(start + 5000);
    await service.get(code);
    await service.get(code, 30);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await service.get(code, 5);
    expect(fetcher).toHaveBeenCalledTimes(3);
    jest.setSystemTime(start + 15000);
    await Promise.all([service.get(code), service.get(code, 5)]);
    expect(fetcher).toHaveBeenCalledTimes(4);
    jest.setSystemTime(start + 44999);
    await service.get(code, 30);
    expect(fetcher).toHaveBeenCalledTimes(4);
    jest.setSystemTime(start + 45000);
    await service.get(code, 30);
    expect(fetcher).toHaveBeenCalledTimes(5);
  });

  it('滚动一秒最多两次，满额不排队，稍后恢复', async () => {
    await service.get(code);
    jest.setSystemTime(start + 600);
    await service.get('000001');
    jest.setSystemTime(start + 999);
    expect(await service.get('600000')).toMatchObject({ issue: 'busy', quote: null });
    expect(fetcher).toHaveBeenCalledTimes(2);
    jest.setSystemTime(start + 1000);
    expect((await service.get('600000')).issue).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('同时最多两股，超时取消出站并释放在途锁，失败只计算一次', async () => {
    fetcher.mockImplementation(() => new Promise(() => {}));
    const a = service.get(code),
      joined = service.get(code),
      b = service.get('000001');
    await jest.advanceTimersByTimeAsync(1200);
    expect((await service.get('600000')).issue).toBe('busy');
    expect(fetcher).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(3800);
    for (const r of await Promise.all([a, joined, b])) {
      expect(r).toMatchObject({ quote: null, issue: 'unavailable', retryAfterSeconds: 10 });
    }
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    fetcher.mockResolvedValueOnce(success('600000'));
    expect((await service.get('600000')).issue).toBeNull();
  });

  it('按股票退避 10 至 300 秒，保留旧时间，恢复后清零', async () => {
    const original = await service.get(code);
    jest.setSystemTime(start + 10000);
    fetcher.mockRejectedValue(new Error('断开'));
    for (const seconds of [10, 20, 40, 80, 160, 300, 300]) {
      const r = await service.get(code);
      expect(r).toMatchObject({
        issue: 'unavailable',
        retryAfterSeconds: seconds,
        quote: original.quote,
      });
      const count = fetcher.mock.calls.length;
      jest.setSystemTime(Date.now() + seconds * 1000 - 1);
      expect((await service.get(code, 5)).retryAfterSeconds).toBe(1);
      expect(fetcher).toHaveBeenCalledTimes(count);
      jest.setSystemTime(Date.now() + 1);
    }
    fetcher.mockResolvedValueOnce(success());
    expect((await service.get(code)).issue).toBeNull();
    jest.setSystemTime(Date.now() + 10000);
    expect((await service.get(code)).retryAfterSeconds).toBe(10);
  });

  it.each(['600', new Date(start + 600000).toUTCString()])(
    '429 暂停整个分时源并尊重 Retry-After %s',
    async (after) => {
      fetcher.mockResolvedValueOnce(failure(429, after));
      expect((await service.get(code)).retryAfterSeconds).toBe(600);
      jest.setSystemTime(start + 599000);
      expect(await service.get('000001')).toMatchObject({
        issue: 'rate-limited',
        retryAfterSeconds: 1,
      });
      expect(fetcher).toHaveBeenCalledTimes(1);
      jest.setSystemTime(start + 600000);
      expect((await service.get('000001')).issue).toBeNull();
    },
  );

  it('跨股票连续 429 延长全局冷却，同轮在途成功不会提前解除，成功探测后恢复', async () => {
    fetcher.mockResolvedValueOnce(failure(429));
    const [limited, other] = await Promise.all([service.get(code), service.get('000001')]);
    expect(limited.retryAfterSeconds).toBe(10);
    expect(other.quote?.price).toBe(10.51);
    expect((await service.get('600000')).issue).toBe('rate-limited');
    jest.setSystemTime(start + 10000);
    fetcher.mockResolvedValueOnce(failure(429));
    expect((await service.get('600000')).retryAfterSeconds).toBe(20);
    jest.setSystemTime(start + 29000);
    expect((await service.get('600036')).retryAfterSeconds).toBe(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
    jest.setSystemTime(start + 30000);
    expect((await service.get('600036')).issue).toBeNull();
    fetcher.mockResolvedValueOnce(failure(429));
    expect((await service.get('000002')).retryAfterSeconds).toBe(10);
  });

  it('403 停止所有自动访问，保留可用快照，不被其他请求重置', async () => {
    await service.get(code);
    fetcher.mockResolvedValueOnce(failure(403));
    expect(await service.get('000001')).toMatchObject({
      issue: 'blocked',
      retryAfterSeconds: null,
    });
    jest.setSystemTime(start + 600000);
    expect(await service.get(code)).toMatchObject({
      issue: 'blocked',
      quote: { price: 10.51 },
      retryAfterSeconds: null,
    });
    jest.setSystemTime(start + 86400000);
    expect((await service.get(code)).quote).toBeNull();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('上游时间倒退或响应损坏不会覆盖近期快照', async () => {
    const { quote } = await service.get(code);
    jest.setSystemTime(start + 10000);
    const old = payload();
    old.data.time = (start - 5000) / 1000;
    fetcher.mockResolvedValueOnce(Response.json(old));
    expect(await service.get(code)).toMatchObject({ quote, issue: 'unavailable' });
    jest.setSystemTime(start + 20000);
    fetcher.mockResolvedValueOnce(Response.json({ rc: 0, data: null }));
    expect(await service.get(code)).toMatchObject({
      quote,
      issue: 'unavailable',
      retryAfterSeconds: 20,
    });
  });

  it('只保留最近用过的 500 只股票', async () => {
    for (let i = 0; i < 501; i++) {
      jest.setSystemTime(start + i * 1000);
      await service.get(String(600000 + i));
    }
    expect(service['cache'].size).toBe(500);
    expect(service['cache'].has('600000')).toBe(false);
    expect(service['cache'].has('600500')).toBe(true);
  });
});
