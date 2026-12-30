import { emptyDailyStore } from './watchlist-daily.fixture';
import { StockPerformanceService } from 'src/stock-signals/stock-performance.service';

jest.mock('src/common/utils/ssrf.util', () => ({
  assertPublicUrl: jest.fn(async (url: string) => new URL(url)),
}));

describe('东方财富优先、腾讯备用的筛选日与距今涨幅', () => {
  let service: StockPerformanceService;
  let fetchMock: jest.SpyInstance;
  const epoch = (time: string) => Date.parse(time) / 1000;
  const bars = [
    '2026-09-09,8,8,8,8,100,100,0,0',
    '2026-09-10,9,10,10,9,100,100,0,19.99',
    '2026-10-27,11,12,12,11,100,100,0,3',
  ];
  const history = (code = '600396', klines: unknown = bars) => ({
    ok: true,
    json: async () => ({ rc: 0, data: { code, klines } }),
  });
  const quotes = (
    codes: string | string[] = '600396',
    price: unknown = 12,
    time: unknown = epoch('2026-10-27T02:00:00Z'),
    change: unknown = 3,
  ) => {
    const list = Array.isArray(codes) ? codes : [codes];
    return {
      ok: true,
      json: async () => ({
        rc: 0,
        data: {
          diff: list.map((code) => ({
            f12: code,
            f13: code.startsWith('6') ? 1 : 0,
            f2: price,
            f124: time,
            f3: change,
          })),
        },
      }),
    };
  };
  function mock(
    options: {
      klines?: unknown;
      price?: unknown;
      time?: unknown;
      change?: unknown;
      quoteFails?: boolean;
    } = {},
  ) {
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') throw new Error('backup unavailable');
      if (url.hostname === 'push2his.eastmoney.com') {
        const code = url.searchParams.get('secid')!.split('.')[1];
        return history(code, options.klines ?? bars);
      }
      if (options.quoteFails) throw new Error('quote unavailable');
      const codes = url.searchParams
        .get('secids')!
        .split(',')
        .map((secid) => secid.split('.')[1]);
      return quotes(
        codes,
        'price' in options ? options.price : 12,
        'time' in options ? options.time : epoch('2026-10-27T02:00:00Z'),
        'change' in options ? options.change : 3,
      );
    });
  }
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'setTimeout', 'clearTimeout'] });
    jest.setSystemTime(new Date('2026-10-27T02:01:00Z'));
    service = new StockPerformanceService(emptyDailyStore());
    fetchMock = jest.spyOn(global, 'fetch');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('历史当日直接使用东财 f59，不借用今天 f170 或自行按舍入价格反算', async () => {
    mock();
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 19.99,
      sincePercent: 20,
      source: 'eastmoney',
      adjustment: 'qfq',
      date: '2026-09-10',
      quoteAsOf: '2026-10-27T02:00:00.000Z',
      dayReason: null,
      sinceReason: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const historyUrl = fetchMock.mock.calls.find(
      ([url]) => (url as URL).hostname === 'push2his.eastmoney.com',
    )![0] as URL;
    expect(historyUrl.searchParams.get('fqt')).toBe('1');
    expect(historyUrl.searchParams.get('fields2')).toContain('f59');
    expect(
      fetchMock.mock.calls.every(([url]) =>
        ['push2.eastmoney.com', 'push2his.eastmoney.com'].includes((url as URL).hostname),
      ),
    ).toBe(true);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ redirect: 'error' });
  });
  it('当前日盘中使用东财 f170，累计等待收盘', async () => {
    mock();
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 3,
      sincePercent: null,
      sinceReason: '基准日未收盘',
    });
  });
  it('当日收盘后可展示真实零值', async () => {
    jest.setSystemTime(new Date('2026-10-27T07:10:00Z'));
    mock({ time: epoch('2026-10-27T07:00:00Z'), change: 0 });
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 0,
      sincePercent: 0,
      sinceReason: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('没有历史目标日不借用邻近日期', async () => {
    mock();
    expect((await service.get('2026-09-11', ['600396'])).items[0]).toMatchObject({
      dayPercent: null,
      sincePercent: null,
      dayReason: '无该日行情',
    });
  });
  it('缺少上一交易日时仍能使用来源提供的 f59', async () => {
    mock({ klines: bars.slice(1) });
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 19.99,
      sincePercent: 20,
    });
  });
  it('历史 f59 缺失不回填今天涨幅，也不冒充零', async () => {
    mock({ klines: [bars[0], bars[1].replace('19.99', '-')] });
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: null,
      sincePercent: 20,
      dayReason: '缺少当日涨幅',
    });
  });
  it.each(['', '-', null, 0, 'NaN'])(
    '无效报价 %j 不当成累计零值，历史涨幅可保留',
    async (price) => {
      mock({ price });
      expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
        dayPercent: 19.99,
        sincePercent: null,
        sinceReason: '无有效最新报价',
      });
    },
  );
  it('停牌或非交易日保留实际报价时间', async () => {
    mock({ time: epoch('2026-10-26T07:00:00Z') });
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      sincePercent: 20,
      quoteAsOf: '2026-10-26T07:00:00.000Z',
    });
  });
  it('今天只有旧报价不冒充当前日行情', async () => {
    mock({ time: epoch('2026-10-26T07:00:00Z') });
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: null,
      dayReason: '无当日报价',
      sincePercent: null,
    });
  });
  it.each([epoch('2026-09-09T07:00:00Z'), epoch('2026-10-28T01:30:00Z'), null, '-', 0])(
    '报价时间 %j 无效或早于基准时累计缺失',
    async (time) => {
      mock({ time });
      expect((await service.get('2026-09-10', ['600396'])).items[0].sincePercent).toBeNull();
    },
  );
  it.each([[...bars].reverse(), ['2026-09-10,1,,1,1,100,100,0,0'], ['bad']])(
    '非法日线降级：%j',
    async (klines) => {
      mock({ klines });
      expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
        dayPercent: null,
        sincePercent: null,
      });
    },
  );
  it('备用也失败时保留已取到的东财历史涨幅', async () => {
    mock({ quoteFails: true });
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 19.99,
      sincePercent: null,
      source: 'eastmoney',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('历史接口断连时，当前日已取到的东财报价仍可显示', async () => {
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'push2.eastmoney.com') return quotes();
      throw new Error('history unavailable');
    });
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 3,
      sincePercent: null,
      sinceReason: '基准日未收盘',
      source: 'eastmoney',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([
    { ok: false },
    { ok: true, json: async () => ({ rc: 1, data: null }) },
    history('000030'),
  ])('历史源和备用均失败明确缺失：%j', async (reply) => {
    fetchMock.mockResolvedValue(reply);
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: null,
      sincePercent: null,
      source: 'eastmoney',
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
  it('跨日期隔离缓存，重复与并发查询复用请求，盘中 5 分钟后刷新', async () => {
    mock();
    await Promise.all([
      service.get('2026-09-10', ['600396', '600396']),
      service.get('2026-09-10', ['600396']),
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await service.get('2026-09-10', ['600396']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await service.get('2026-09-09', ['600396']);
    // 实时报价按股票代码缓存，跨日期查询复用已缓存报价，只需再查一次日线
    expect(fetchMock).toHaveBeenCalledTimes(3);
    jest.setSystemTime(new Date('2026-10-27T02:06:01Z'));
    await service.get('2026-09-10', ['600396']);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
  it('盘后缓存 6 小时，调用 invalidate 后强制重新拉取', async () => {
    jest.setSystemTime(new Date('2026-10-27T08:00:00Z')); // 北京时间 16:00 盘后
    mock({ time: epoch('2026-10-27T07:00:00Z'), change: 3 });
    expect((await service.get('2026-10-27', ['600396'])).items[0].dayPercent).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 3 小时后仍命中缓存，不外呼
    jest.setSystemTime(new Date('2026-10-27T11:00:00Z'));
    expect((await service.get('2026-10-27', ['600396'])).items[0].dayPercent).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // 强制刷新清缓存后立即重新拉取
    service.invalidate('2026-10-27');
    expect((await service.get('2026-10-27', ['600396'])).items[0].dayPercent).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it('缓存到期重拉时上游失败，保留上次有效结果不退化为无当日报价', async () => {
    mock({ time: epoch('2026-10-27T02:00:00Z'), change: 3 });
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 3,
      dayReason: null,
    });
    jest.setSystemTime(new Date('2026-10-27T02:06:01Z'));
    fetchMock.mockRejectedValue(new Error('upstream down'));
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 3,
      dayReason: null,
    });
  });
  it('盘后实时报价缺失时使用东财今日收盘日线 f59 兜底', async () => {
    jest.setSystemTime(new Date('2026-10-27T07:10:00Z')); // 北京时间 15:10 盘后
    mock({ quoteFails: true });
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 3,
      sincePercent: 0,
      dayReason: null,
      sinceReason: null,
      source: 'eastmoney',
    });
  });
  it('批量查询 10 只股票时合并为 1 次东财实时报价请求，且单只缺失隔离', async () => {
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') throw new Error('backup unavailable');
      if (url.hostname === 'push2.eastmoney.com') {
        expect(url.pathname).toBe('/api/qt/ulist.np/get');
        const codes = url.searchParams
          .get('secids')!
          .split(',')
          .map((secid) => secid.split('.')[1]);
        // 模拟 600003 在批量报价中缺失，其余 9 只正常返回
        return quotes(codes.filter((code) => code !== '600003'));
      }
      const code = url.searchParams.get('secid')!.split('.')[1];
      return history(code);
    });
    const codes = Array.from({ length: 10 }, (_, index) => String(600000 + index));
    const { items } = await service.get('2026-09-10', codes);
    const quoteCalls = fetchMock.mock.calls.filter(
      ([url]) => (url as URL).hostname === 'push2.eastmoney.com',
    );
    const historyCalls = fetchMock.mock.calls.filter(
      ([url]) => (url as URL).hostname === 'push2his.eastmoney.com',
    );
    expect(quoteCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(10);
    expect(items.filter((item) => item.sincePercent === 20)).toHaveLength(9);
    expect(items.find((item) => item.code === '600003')).toMatchObject({
      dayPercent: 19.99,
      sincePercent: null,
      sinceReason: '无有效最新报价',
    });
  });
  it('跨批全局四路请求且单股失败隔离', async () => {
    let active = 0,
      peak = 0;
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') throw new Error('backup unavailable');
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (url.hostname === 'push2.eastmoney.com') {
        const codes = url.searchParams
          .get('secids')!
          .split(',')
          .map((secid) => secid.split('.')[1]);
        return quotes(codes.filter((code) => code !== '600001'));
      }
      const code = url.searchParams.get('secid')!.split('.')[1];
      if (code === '600001') throw new Error('network');
      return history(code);
    });
    const codes = Array.from({ length: 12 }, (_, index) => String(600000 + index));
    const batches = await Promise.all([
      service.get('2026-09-10', codes.slice(0, 6)),
      service.get('2026-09-10', codes.slice(6)),
    ]);
    expect(peak).toBe(4);
    expect(
      batches
        .flatMap((batch) => batch.items)
        .filter((item) => item.sincePercent === null)
        .map((item) => item.code),
    ).toEqual(['600001']);
  });
  function tencent(
    options: {
      price?: unknown;
      time?: string;
      code?: string;
      qfqday?: unknown;
      rawOnly?: boolean;
    } = {},
  ) {
    const quote: unknown[] = [];
    quote[2] = options.code ?? '600396';
    quote[3] = 'price' in options ? options.price : 30;
    quote[30] = options.time ?? '20261027100000';
    quote[32] = 4;
    return {
      ok: true,
      json: async () => ({
        code: 0,
        data: {
          sh600396: {
            [options.rawOnly ? 'day' : 'qfqday']: options.qfqday ?? [
              ['2026-09-09', '16', '16'],
              ['2026-09-10', '19', '20'],
              ['2026-10-27', '29', '30'],
            ],
            qt: { sh600396: quote },
          },
        },
      }),
    };
  }
  function withBackup(reply: ReturnType<typeof tencent>, primaryQuoteFails = true) {
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') return reply;
      if (url.hostname === 'push2his.eastmoney.com') return history();
      if (primaryQuoteFails) throw new Error('Eastmoney disconnected');
      return quotes();
    });
  }
  it('东财部分失败后整只股票使用腾讯，不能跨源拼接历史和报价', async () => {
    withBackup(tencent());
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 25,
      sincePercent: 50,
      source: 'tencent',
      dayReason: null,
      sinceReason: null,
      quoteAsOf: '2026-10-27T02:00:00.000Z',
    });
    // 东财基准 10、腾讯最新 30 混算会是 200%，这里必须使用腾讯基准 20。
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [url, init] = fetchMock.mock.calls[2];
    expect((url as URL).searchParams.get('param')).toContain('qfq');
    expect(init).toMatchObject({ redirect: 'error', headers: { Referer: 'https://gu.qq.com/' } });
  });
  it('东财完整时不请求备用', async () => {
    withBackup(tencent(), false);
    expect((await service.get('2026-09-10', ['600396'])).items[0].source).toBe('eastmoney');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it('东财全断连后仍可通过腾讯取得两种涨幅', async () => {
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') return tencent();
      throw new Error('Eastmoney unavailable');
    });
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 25,
      sincePercent: 50,
      source: 'tencent',
    });
  });
  it('腾讯盘中当日涨幅独立展示，累计仍待收盘', async () => {
    fetchMock.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') return tencent();
      throw new Error('Eastmoney unavailable');
    });
    expect((await service.get('2026-10-27', ['600396'])).items[0]).toMatchObject({
      dayPercent: 4,
      sincePercent: null,
      sinceReason: '基准日未收盘',
      source: 'tencent',
    });
  });
  it('备用较差或覆盖相同时保留东财部分数据', async () => {
    withBackup(tencent({ price: '-' }));
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 19.99,
      sincePercent: null,
      source: 'eastmoney',
    });
  });
  it.each([
    { rawOnly: true },
    { code: '000030' },
    { time: '20261028100000' },
    { qfqday: [['2026-09-11', '20', '20']] },
    {
      qfqday: [
        ['2026-09-10', '20', '20'],
        ['2026-09-09', '16', '16'],
      ],
    },
    {
      qfqday: [
        ['2026-09-09', '16', '16'],
        ['2026-09-10', '0', '0'],
      ],
    },
  ])('腾讯无效复权日线、日期或报价不能替代东财有效部分：%j', async (options) => {
    withBackup(tencent(options));
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: 19.99,
      sincePercent: null,
      source: 'eastmoney',
    });
  });
  it('备用缓存到期后重新优先请求东财，恢复后不再调用腾讯', async () => {
    withBackup(tencent());
    expect((await service.get('2026-09-10', ['600396'])).items[0].source).toBe('tencent');
    withBackup(tencent(), false);
    expect((await service.get('2026-09-10', ['600396'])).items[0].source).toBe('tencent');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    jest.setSystemTime(new Date('2026-10-27T02:06:01Z'));
    expect((await service.get('2026-09-10', ['600396'])).items[0].source).toBe('eastmoney');
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });
  it('双源全失败短缓存五秒，不把缺失当成零', async () => {
    fetchMock.mockRejectedValue(new Error('unavailable'));
    expect((await service.get('2026-09-10', ['600396'])).items[0]).toMatchObject({
      dayPercent: null,
      sincePercent: null,
      dayReason: '行情暂不可用',
      sinceReason: '行情暂不可用',
    });
    await service.get('2026-09-10', ['600396']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    jest.setSystemTime(new Date('2026-10-27T02:01:06Z'));
    await service.get('2026-09-10', ['600396']);
    expect(fetchMock).toHaveBeenCalledTimes(6);
  });
  it('整批降级时主源与备用共同遵守全局四路并发', async () => {
    let active = 0,
      peak = 0;
    fetchMock.mockImplementation(async (url: URL) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      if (url.hostname !== 'web.ifzq.gtimg.cn') throw new Error('Eastmoney unavailable');
      const symbol = url.searchParams.get('param')!.split(',')[0];
      const quote: unknown[] = [];
      quote[2] = symbol.slice(2);
      quote[3] = 30;
      quote[30] = '20261027100000';
      return {
        ok: true,
        json: async () => ({
          code: 0,
          data: {
            [symbol]: {
              qfqday: [
                ['2026-09-09', '16', '16'],
                ['2026-09-10', '20', '20'],
              ],
              qt: { [symbol]: quote },
            },
          },
        }),
      };
    });
    const codes = Array.from({ length: 8 }, (_, index) => String(600000 + index));
    const results = await Promise.all([
      service.get('2026-09-10', codes.slice(0, 4)),
      service.get('2026-09-10', codes.slice(4)),
    ]);
    expect(peak).toBe(4);
    expect(
      results
        .flatMap((result) => result.items)
        .every((item) => item.source === 'tencent' && item.sincePercent === 50),
    ).toBe(true);
    // 2 次批量报价 + 8 次东财日线 + 8 次腾讯备用 = 18 次（原为 24 次）
    expect(fetchMock).toHaveBeenCalledTimes(18);
  });
  it('非法日期和未来日期不外呼', async () => {
    for (const date of ['2026-02-30', '2026-10-28', 'bad'])
      await expect(service.get(date, ['600396'])).rejects.toThrow('有效日期');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
