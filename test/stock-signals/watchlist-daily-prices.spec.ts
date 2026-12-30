import { WatchlistStatus } from 'src/stock-signals/entities/watchlist.entity';
import {
  cachedWatchlistReturn,
  closeFromIntraday,
  settledPrices,
} from 'src/stock-signals/watchlist-daily-prices';
import { adjacentSession, lastClose, tradingDay } from 'src/stock-signals/watchlist-trading-days';
import { closeTime, history, intraday, watch } from './watchlist-daily.fixture';

describe('收盘与交易日校验', () => {
  it('上海 15 点、跨周末、节假日、跨年边界', () => {
    expect(lastClose(new Date('2026-12-07T14:59:59+08:00'))).toBe('2026-12-04');
    expect(lastClose(new Date('2026-12-07T15:00:00+08:00'))).toBe('2026-12-07');
    expect(lastClose(new Date('2026-10-06T17:00:00+08:00'))).toBe('2026-09-30');
    expect(adjacentSession('2026-09-30')).toBe('2026-10-08');
    expect(adjacentSession('2026-12-31')).toBe('2027-01-04');
    expect(tradingDay('2027-02-11')).toBe(false);
    expect(tradingDay('2026-10-10')).toBe(false);
  });
  it('不储存无效价格、未收盘、休市日线', () => {
    const bar = { date: '2026-12-04', open: 10, close: 11, dayPercent: null };
    expect(
      settledPrices(
        [
          { ...bar, date: '2026-12-02', open: null },
          { ...bar, date: '2026-12-03', close: 0 },
          bar,
          { ...bar, date: '2026-12-05' },
          { ...bar, date: '2026-12-07', open: NaN },
          { ...bar, date: '2026-12-08' },
        ],
        '2026-12-07',
      ),
    ).toEqual([{ date: bar.date, open: 10, close: 11 }]);
  });
  it.each([false, true])('覆盖全日的分时可以保存开收盘和昨收，含 13:00=%s', (flag) => {
    expect(closeFromIntraday(intraday(flag), closeTime)).toEqual({
      date: '2026-12-08',
      open: 12,
      close: 13,
      prevClose: 12,
    });
  });
  it('维护源端和本地双重收盘条件，不接受过时或未来数据', () => {
    const quote = intraday();
    expect(closeFromIntraday(null, closeTime)).toBeNull();
    expect(closeFromIntraday(quote, new Date('2026-12-08T14:59:59+08:00'))).toBeNull();
    for (const change of [
      { date: '2026-12-07' },
      { asOf: null },
      { asOf: '2026-12-08T06:59:59Z' },
      { asOf: '2026-12-08T07:11:00Z' },
      { open: null },
      { prevClose: 0 },
      { price: 14 },
      { points: quote.points.slice(1) },
      { points: quote.points.map((point, i) => (i === 12 ? { ...point, time: '09:46' } : point)) },
      { points: quote.points.map((point) => ({ ...point, volume: 0 })) },
    ])
      expect(closeFromIntraday({ ...quote, ...change }, closeTime)).toBeNull();
  });
});

describe('共享日线读取', () => {
  it('优先采用连续前复权，分时单独标注，实际抓取时间不随请求变化', () => {
    const raw = history('eastmoney-trends');
    const now = new Date(closeTime.getTime() + 3600000);
    expect(cachedWatchlistReturn(watch, raw, now)).toMatchObject({
      source: 'eastmoney-trends',
      adjustment: 'none',
      dailyState: 'cached',
      entryPriceDate: '2026-12-04',
      exitPriceDate: '2026-12-08',
      returnPercent: 30,
      fetchedAt: closeTime.toISOString(),
    });
    expect(cachedWatchlistReturn(watch, [...raw, ...history('tencent')], now)).toMatchObject({
      source: 'tencent',
      adjustment: 'qfq',
      returnPercent: 30,
    });
  });
  it('观察中可以标注旧收盘，已触发 S 不得改用临近收盘', () => {
    const triggered = {
      ...watch,
      status: WatchlistStatus.TRIGGERED,
      triggeredSignalDate: '2026-12-08',
    };
    const older = history().slice(0, 2);
    expect(cachedWatchlistReturn(watch, older, closeTime)).toMatchObject({
      dailyState: 'stale',
      exitPriceDate: '2026-12-07',
      returnPercent: 20,
    });
    expect(cachedWatchlistReturn(triggered, older, closeTime)).toBeNull();
    expect(
      cachedWatchlistReturn(
        { ...triggered, triggeredSignalDate: '2026-12-07' },
        history(),
        closeTime,
      ),
    ).toMatchObject({
      dailyState: 'cached',
      exitKind: 's_close',
      exitPriceDate: '2026-12-07',
      returnPercent: 20,
    });
  });
  it('不顺延入场日、不跨缺口、不混合来源、复权批次或除权断点', () => {
    const [a, b, c] = history();
    const raw = history('eastmoney-trends');
    for (const rows of [
      [b, c],
      [a, c],
      [a, { ...b, source: 'ths' as const }, c],
      [a, { ...b, basis: 'batch2' }, c],
      [a, { ...b, open: '0' }, c],
      [raw[0], { ...raw[1], prevClose: '10.75' }, raw[2]],
      [raw[0], { ...raw[1], prevClose: null }, raw[2]],
    ])
      expect(cachedWatchlistReturn(watch, rows, closeTime)).toBeNull();
  });
});
