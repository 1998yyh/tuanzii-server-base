import { WatchlistDailyStore } from 'src/stock-signals/watchlist-daily.store';
import { WatchlistStatus } from 'src/stock-signals/entities/watchlist.entity';
import type { WatchlistDaily } from 'src/stock-signals/entities/watchlist-daily.entity';
import type { ReturnEntry, WatchlistPriceSource } from 'src/stock-signals/watchlist-return';
import type { IntradayQuote } from 'src/stock-market/intraday-source';

export const watch: ReturnEntry = {
  id: 'first',
  code: '600519',
  entrySignalDate: '2026-12-03',
  status: WatchlistStatus.WATCHING,
  triggeredSignalDate: null,
};
export const closeTime = new Date('2026-12-08T15:10:00+08:00');

export function history(source: WatchlistPriceSource = 'eastmoney'): WatchlistDaily[] {
  return ['2026-12-04', '2026-12-07', '2026-12-08'].map((date, i) => ({
    code: watch.code,
    source,
    basis: source === 'eastmoney-trends' ? 'raw' : 'batch1',
    date,
    open: String(10 + i),
    close: String(11 + i),
    prevClose: source === 'eastmoney-trends' ? String(10 + i) : null,
    fetchedAt: new Date(date + 'T15:10:00+08:00'),
  }));
}

export function intraday(withOnePm = false): IntradayQuote {
  const points = [];
  for (let m = 570; m <= 900; m++) {
    if (m > 690 && m < (withOnePm ? 780 : 781)) continue;
    const time = new Date(m * 60000).toISOString().slice(11, 16);
    points.push({ time, price: 13, average: 12.5, volume: 100 });
  }
  return {
    date: '2026-12-08',
    source: 'eastmoney-trends',
    asOf: '2026-12-08T07:00:00.000Z',
    open: 12,
    price: 13,
    prevClose: 12,
    fetchedAt: closeTime.toISOString(),
    high: 14,
    low: 11,
    change: 1,
    changePercent: 8.33,
    points,
  };
}

export function emptyDailyStore() {
  return {
    codes: jest.fn().mockResolvedValue([watch.code]),
    hasIntradayHistory: jest.fn().mockResolvedValue(false),
    subscriptions: jest.fn().mockResolvedValue([watch]),
    cleanup: jest.fn().mockResolvedValue(0),
    read: jest.fn().mockResolvedValue([]),
    save: jest.fn().mockResolvedValue(0),
  } as unknown as jest.Mocked<WatchlistDailyStore>;
}
