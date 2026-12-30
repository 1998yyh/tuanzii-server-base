import { emptyDailyStore } from './watchlist-daily.fixture';
import { StockPerformanceService } from 'src/stock-signals/stock-performance.service';
import { WatchlistStatus } from 'src/stock-signals/entities/watchlist.entity';
import type { ReturnEntry } from 'src/stock-signals/watchlist-return';
import { assertPublicUrl } from 'src/common/utils/ssrf.util';

jest.mock('src/common/utils/ssrf.util', () => ({ assertPublicUrl: jest.fn() }));

const today = '2026-12-08';
const marketType = 'HS_stock_sh';
const entry: ReturnEntry = {
  id: 'ths',
  code: '600519',
  entrySignalDate: '2026-12-03',
  status: WatchlistStatus.TRIGGERED,
  triggeredSignalDate: today,
};
const lines = [
  '20261203,74.50,77,70,72.00,100',
  '20261204,80.00,85,78,84.00,100',
  '20261207,85.00,90,82,88.00,100',
];
const quote = { 1: '20261208', 7: '90.00', 11: '72.00', 13: 200, open: 0, dt: '1502', marketType };
const watch = { ...entry, status: WatchlistStatus.WATCHING, triggeredSignalDate: null };

describe('同花顺前复权日线备用', () => {
  let service: StockPerformanceService;
  let upstream: jest.SpyInstance;
  type Options = {
    qfq?: string[];
    raw?: string[];
    tick?: Partial<typeof quote>;
    callback?: string;
    eastmoney?: string[];
    meta?: Record<string, unknown>;
  };
  function setup({ qfq = lines, raw = lines, tick, callback, eastmoney, meta }: Options = {}) {
    upstream.mockImplementation(async (url: URL) => {
      if (url.hostname === 'push2his.eastmoney.com' && eastmoney) {
        return {
          ok: true,
          json: async () => ({ rc: 0, data: { code: entry.code, klines: eastmoney } }),
        };
      }
      if (url.hostname !== 'd.10jqka.com.cn') throw new Error('主源与腾讯中断');
      const type = url.pathname.split('/').slice(-2).join('_').replace('.js', '');
      const rows = type === '01_last' ? qfq : raw;
      const data =
        type === '01_today'
          ? { hs_600519: { ...quote, ...tick } }
          : { today: '20261208', num: rows.length, data: rows.join(';'), marketType, ...meta };
      return {
        ok: true,
        text: async () =>
          `${callback ?? 'quotebridge_v6_line_hs_600519_' + type}(${JSON.stringify(data)})`,
      };
    });
  }
  const run = async (row = entry) => (await service.getWatchlistReturns([row])).items[0];
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-08T15:03:00+08:00'));
    service = new StockPerformanceService(emptyDailyStore());
    upstream = jest.spyOn(global, 'fetch');
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('两源失败时使用同花顺同源开收盘，忽略历史分片盘中快照，合并请求、缓存及收盘涨幅复用', async () => {
    setup({ qfq: [...lines, '20261208,90,95,65,91,50'] });
    const [a, b] = await Promise.all([run(), run()]);
    expect(a).toMatchObject({
      source: 'ths',
      adjustment: 'qfq',
      entryOpenPrice: 80,
      entryPriceDate: '2026-12-04',
      exitPriceDate: today,
      exitClosePrice: 72,
      returnPercent: -10,
      exitKind: 's_close',
      reason: null,
    });
    expect(b).toEqual(a);
    expect(await run()).toEqual(a);
    expect(upstream.mock.calls.map(([url]) => url.hostname)).toEqual([
      'push2his.eastmoney.com',
      'web.ifzq.gtimg.cn',
      ...Array(3).fill('d.10jqka.com.cn'),
    ]);
    for (const [url, options] of upstream.mock.calls.slice(2)) {
      expect(assertPublicUrl).toHaveBeenCalledWith(url.href);
      expect(options.redirect).toBe('error');
    }
    expect(await run(watch)).toMatchObject({
      source: 'ths',
      exitKind: 'latest_close',
      exitPriceDate: today,
      returnPercent: -10,
    });
  });
  it('历史 S 精确取当日，两个历史分片均不需要请求今天的行情', async () => {
    setup();
    expect(await run({ ...entry, triggeredSignalDate: '2026-12-07' })).toMatchObject({
      source: 'ths',
      exitClosePrice: 88,
      returnPercent: 10,
      exitPriceDate: '2026-12-07',
    });
    expect(upstream).toHaveBeenCalledTimes(4);
  });
  it('B 日之前和 B 日自身的复权差异不污染 B 后期间', async () => {
    setup({ raw: [lines[0].replace('74.50', '75.10'), ...lines.slice(1)] });
    expect(await run()).toMatchObject({ source: 'ths', returnPercent: -10 });
  });
  it('昨日 B 今日 S 使用今日开盘，并保留真实零值', async () => {
    setup({ tick: { 7: '72.00' } });
    expect(await run({ ...entry, entrySignalDate: '2026-12-07' })).toMatchObject({
      source: 'ths',
      entryPriceDate: today,
      returnPercent: 0,
    });
  });
  it('盘中 S 不取数，持续观察只用上个收盘，收盘后重新获取', async () => {
    setup();
    jest.setSystemTime(new Date('2026-12-08T14:59:59+08:00'));
    expect(await run()).toMatchObject({ reason: 'S日未收盘' });
    expect(upstream).not.toHaveBeenCalled();
    expect(await run(watch)).toMatchObject({
      source: 'ths',
      returnPercent: 10,
      exitPriceDate: '2026-12-07',
    });
    expect(upstream).toHaveBeenCalledTimes(4);
    jest.setSystemTime(new Date('2026-12-08T15:03:00+08:00'));
    expect(await run(watch)).toMatchObject({ source: 'ths', returnPercent: -10 });
  });
  it('持续观察在原两源只到昨天时采用更新的收盘', async () => {
    setup({ eastmoney: ['2026-12-04,80,84', '2026-12-07,85,88'] });
    expect(await run(watch)).toMatchObject({
      source: 'ths',
      exitPriceDate: today,
      returnPercent: -10,
    });
  });
  it('第三源入场价与主源按分不符时保留主源，不拼接价格', async () => {
    setup({ eastmoney: ['2026-12-04,80.02,84', '2026-12-07,85,88'] });
    expect(await run(watch)).toMatchObject({
      source: 'eastmoney',
      entryOpenPrice: 80.02,
      exitPriceDate: '2026-12-07',
    });
    expect(await run()).toMatchObject({ returnPercent: null, reason: '无S日收盘价' });
  });
  it.each<Options>([
    { raw: [lines[0], lines[1].replace('80.00', '80.09'), lines[2]] },
    { raw: [lines[0], lines[1].replace('84.00', '84.01'), lines[2]] },
    { raw: lines.slice(0, 2) },
    { qfq: lines.slice(1) },
    { qfq: [...lines].reverse() },
    { qfq: [...lines, lines[2]] },
    { qfq: [lines[0], lines[1].replace('20261204', '20261304')] },
    { meta: { marketType: 'HS_stock_sz' } },
    { meta: { num: 100 } },
    { meta: { today: '20261207' } },
    { callback: 'quotebridge_v6_line_hs_600519_00_last' },
    { callback: 'quotebridge_v6_line_hs_600036_01_last' },
    { tick: { 11: '0' } },
    { tick: { 11: '-' } },
    { tick: { 13: 0 } },
    { tick: { open: 1 } },
    { tick: { 1: '20261207' } },
    { tick: { dt: '1459' } },
    { tick: { dt: '1600' } },
    { tick: { marketType: 'HS_stock_sz' } },
  ])('复权差异、窗口不全或收盘未确认时不输出涨幅 %j', async (options) => {
    setup(options);
    expect(await run()).toMatchObject({ returnPercent: null, reason: '行情暂不可用' });
  });
  it('筛选与个股查询盘后按同源昨收、基准日收盘与今日收盘计算', async () => {
    setup();
    const get = async (date: string) => (await service.get(date, [entry.code])).items[0];
    expect(await get('2026-12-04')).toMatchObject({
      source: 'ths',
      dayPercent: 16.67,
      sincePercent: -14.29,
      quoteAsOf: '2026-12-08T07:00:00.000Z',
    });
    expect(await get(today)).toMatchObject({ source: 'ths', dayPercent: -18.18, sincePercent: 0 });
  });
  it('公开查询在历史昨收跨复权区间时不显示未经核实的涨幅', async () => {
    setup({ raw: [lines[0].replace('72.00', '72.09'), ...lines.slice(1)] });
    expect((await service.get('2026-12-04', [entry.code])).items[0]).toMatchObject({
      dayPercent: null,
      sincePercent: null,
    });
  });
  it('盘后主源确认的收盘价与第三源冲突时拒绝第三源', async () => {
    setup();
    upstream.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        rc: 0,
        data: {
          diff: [
            {
              f12: entry.code,
              f13: 1,
              f2: 72.01,
              f3: 3,
              f124: Date.parse(today + 'T07:01:00Z') / 1000,
            },
          ],
        },
      }),
    });
    expect((await service.get('2026-12-04', [entry.code])).items[0]).toMatchObject({
      source: 'eastmoney',
      sincePercent: null,
    });
  });
  it('主源虽有两端价格但漏掉中间一个交易日时，只采用完整的备用区间', async () => {
    setup({ eastmoney: ['2026-12-04,80,84', '2026-12-08,90,72'] });
    expect(await run()).toMatchObject({ source: 'ths', returnPercent: -10 });
  });
  it('主源恢复后缓存到期即恢复优先级，不再访问第三源', async () => {
    setup();
    expect((await run()).source).toBe('ths');
    upstream.mockClear();
    jest.setSystemTime(new Date('2026-12-08T15:09:00+08:00'));
    setup({ eastmoney: ['2026-12-04,80,84', '2026-12-07,85,88', '2026-12-08,90,72'] });
    expect((await run()).source).toBe('eastmoney');
    expect(upstream).toHaveBeenCalledTimes(1);
  });
  it('同花顺网关短暂失败时在总超时内只重试一次', async () => {
    setup();
    upstream
      .mockRejectedValueOnce(new Error('主源不可用'))
      .mockRejectedValueOnce(new Error('腾讯不可用'))
      .mockResolvedValueOnce(new Response(null, { status: 502 }));
    expect(await run()).toMatchObject({ source: 'ths', exitClosePrice: 72 });
    expect(upstream).toHaveBeenCalledTimes(6);
    expect(upstream.mock.calls[2][0].href).toBe(upstream.mock.calls[3][0].href);
    expect(upstream.mock.calls[2][1].signal).toBe(upstream.mock.calls[3][1].signal);
  });
});
