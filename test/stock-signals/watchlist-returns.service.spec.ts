import { emptyDailyStore } from './watchlist-daily.fixture';
import { StockPerformanceService } from 'src/stock-signals/stock-performance.service';
import { WatchlistStatus } from 'src/stock-signals/entities/watchlist.entity';
import type { ReturnEntry } from 'src/stock-signals/watchlist-return';

jest.mock('src/common/utils/ssrf.util', () => ({ assertPublicUrl: jest.fn() }));
const entry: ReturnEntry = {
  id: 'item',
  code: '600519',
  entrySignalDate: '2026-12-03',
  status: WatchlistStatus.WATCHING,
  triggeredSignalDate: null,
};
const triggered = (date: string): ReturnEntry => ({
  ...entry,
  status: WatchlistStatus.TRIGGERED,
  triggeredSignalDate: date,
});
const bars = [
  ['2026-12-03', '75', '72'],
  ['2026-12-04', '80', '84'],
  ['2026-12-07', '85', '88'],
  ['2026-12-08', '90', '72'],
];
const clock = (time: string) => jest.setSystemTime(new Date(time + '+08:00'));

describe('观察池距 B 点涨幅', () => {
  let service: StockPerformanceService;
  let upstream: jest.SpyInstance;
  function mockHistory(primary: string[][] | null, backup?: string[][]) {
    upstream.mockImplementation(async (url: URL) => {
      if (url.hostname === 'push2his.eastmoney.com' && primary)
        return {
          ok: true,
          json: async () => ({
            rc: 0,
            data: { code: '600519', klines: primary.map((row) => row.join(',')) },
          }),
        };
      if (url.hostname === 'web.ifzq.gtimg.cn' && backup)
        return {
          ok: true,
          json: async () => ({ code: 0, data: { sh600519: { qfqday: backup } } }),
        };
      throw new Error('行情中断');
    });
  }
  const run = async (row = entry) => (await service.getWatchlistReturns([row])).items[0];
  beforeEach(() => {
    jest.useFakeTimers();
    clock('2026-12-08T14:59:59');
    service = new StockPerformanceService(emptyDailyStore());
    upstream = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('行情中断'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it('B 后首个交易日开盘起算，盘中跳过未收盘的日线，收盘立即更新', async () => {
    mockHistory(bars);
    expect(await run()).toMatchObject({
      id: entry.id,
      code: entry.code,
      entrySignalDate: entry.entrySignalDate,
      entryPriceDate: '2026-12-04',
      entryOpenPrice: 80,
      exitPriceDate: '2026-12-07',
      exitClosePrice: 88,
      exitKind: 'latest_close',
      returnPercent: 10,
      reason: null,
      adjustment: 'qfq',
      source: 'eastmoney',
    });
    clock('2026-12-08T15:00:00');
    expect(await run()).toMatchObject({
      exitPriceDate: '2026-12-08',
      exitClosePrice: 72,
      returnPercent: -10,
    });
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(upstream.mock.calls[0][0].searchParams.get('fqt')).toBe('1');
  });
  it('B 日、次日开盘前和盘中有不同等待状态', async () => {
    mockHistory(bars);
    const recent = { ...entry, entrySignalDate: '2026-12-07' };
    expect(await run({ ...entry, entrySignalDate: '2026-12-08' })).toMatchObject({
      returnPercent: null,
      reason: '待次日开盘',
    });
    expect(upstream).not.toHaveBeenCalled();
    clock('2026-12-08T09:29:59');
    expect(await run(recent)).toMatchObject({ returnPercent: null, reason: '待次日开盘' });
    clock('2026-12-08T09:30:00');
    expect(await run(recent)).toMatchObject({
      entryOpenPrice: 90,
      returnPercent: null,
      reason: '待今日收盘',
    });
  });
  it('跨周末后才开仓；B 次日同时触发 S 时取该日开盘至收盘，真实零正常返回', async () => {
    mockHistory([bars[1], ['2026-12-07', '85', '85'], bars[3]]);
    expect(await run({ ...triggered('2026-12-07'), entrySignalDate: '2026-12-04' })).toMatchObject({
      entryPriceDate: '2026-12-07',
      exitPriceDate: '2026-12-07',
      exitKind: 's_close',
      returnPercent: 0,
    });
  });
  it('S 日盘中等待；已触发条目不随之后的收盘价漂移', async () => {
    mockHistory(bars);
    expect(await run(triggered('2026-12-08'))).toMatchObject({
      returnPercent: null,
      reason: 'S日未收盘',
    });
    expect(upstream).not.toHaveBeenCalled();
    expect(await run(triggered('2026-12-04'))).toMatchObject({
      returnPercent: 5,
      exitPriceDate: '2026-12-04',
    });
    clock('2026-12-08T15:00:01');
    expect(await run(triggered('2026-12-08'))).toMatchObject({
      returnPercent: -10,
      exitKind: 's_close',
    });
  });
  it('缺失 S 日线不借用临近日；三源失败不填零', async () => {
    mockHistory([bars[0], bars[1], bars[3]]);
    expect(await run(triggered('2026-12-07'))).toMatchObject({
      returnPercent: null,
      reason: '无S日收盘价',
    });
    mockHistory(null);
    expect(await run()).toMatchObject({ returnPercent: null, reason: '行情暂不可用' });
  });
  it.each([
    ['s_close', triggered('2026-12-08')],
    ['latest_close', entry],
  ] as const)('腾讯备用行情在收盘后包含当天日线（%s）', async (exitKind, row) => {
    clock('2026-12-08T15:01:00');
    upstream.mockImplementation(async (url: URL) => {
      if (url.hostname !== 'web.ifzq.gtimg.cn') throw new Error('东财不可用');
      // 腾讯显式指定今天为截止日时只返回到昨天，留空才能得到当天日线。
      const end = url.searchParams.get('param')?.split(',')[3];
      const qfqday = end === '' ? bars : bars.slice(0, -1);
      return {
        ok: true,
        json: async () => ({ code: 0, data: { sh600519: { qfqday } } }),
      };
    });
    expect(await run(row)).toMatchObject({
      source: 'tencent',
      exitPriceDate: '2026-12-08',
      exitClosePrice: 72,
      exitKind,
      returnPercent: -10,
      reason: null,
    });
  });
  it('备用源独立计算两端价格，不沿用主源价格或未复权 day', async () => {
    mockHistory(
      [bars[0], bars[1]],
      [
        ['2026-12-04', '50', '51'],
        ['2026-12-07', '59', '60'],
      ],
    );
    expect(await run(triggered('2026-12-07'))).toMatchObject({
      source: 'tencent',
      entryOpenPrice: 50,
      exitClosePrice: 60,
      returnPercent: 20,
    });
    expect(upstream.mock.calls[1][0].searchParams.get('param')).toBe(
      'sh600519,day,2026-12-03,2026-12-07,640,qfq',
    );
    upstream.mockResolvedValue({
      ok: true,
      json: async () => ({ code: 0, data: { sh600519: { day: bars } } }),
    });
    expect(await run()).toMatchObject({ returnPercent: null, reason: '行情暂不可用' });
  });
  it('起点开盘缺失不能顺延到后一根日线，并发请求复用，状态变更重新查询', async () => {
    mockHistory([bars[0], ['2026-12-04', '-', '84'], bars[2]]);
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.returnPercent).toBeNull();
    expect(b).toEqual(a);
    expect(upstream).toHaveBeenCalledTimes(3);
    mockHistory(bars);
    expect(await run(triggered('2026-12-07'))).toMatchObject({ returnPercent: 10 });
    expect(upstream).toHaveBeenCalledTimes(4);
  });
  it('上游返回空日线时保留未知状态，不能据此判断仍在等待次日开盘', async () => {
    mockHistory([], []);
    expect(await run()).toMatchObject({ returnPercent: null, reason: '行情暂不可用' });
  });
  it('长区间若备用历史被截断不能误用窗口开头为买入价', async () => {
    const truncated = Array.from({ length: 640 }, (_, i) => [
      new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10),
      '5',
      '6',
    ]);
    mockHistory(null, truncated);
    expect(await run({ ...entry, entrySignalDate: '2019-01-01' })).toMatchObject({
      returnPercent: null,
      reason: '行情暂不可用',
    });
  });
});
