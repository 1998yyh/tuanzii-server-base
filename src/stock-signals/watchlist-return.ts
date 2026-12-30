import { WatchlistStatus, type StockWatchlist } from './entities/watchlist.entity';

export type ReturnEntry = Pick<
  StockWatchlist,
  'id' | 'code' | 'status' | 'entrySignalDate' | 'triggeredSignalDate'
>;
export interface DailyBar {
  date: string;
  open: number | null;
  close: number;
  dayPercent: number | null;
  volume?: number | null;
}
export type QuoteSource = 'eastmoney' | 'tencent' | 'ths';
export type WatchlistPriceSource = QuoteSource | 'eastmoney-trends';

export interface WatchlistReturn {
  id: string;
  code: string;
  entrySignalDate: string;
  entryPriceDate: string | null;
  entryOpenPrice: number | null;
  exitPriceDate: string | null;
  exitClosePrice: number | null;
  exitKind: 's_close' | 'latest_close' | null;
  returnPercent: number | null;
  reason: string | null;
  source: WatchlistPriceSource;
  adjustment: 'qfq' | 'none';
  dailyState?: 'cached' | 'stale' | 'incomplete';
  fetchedAt: string;
}

export function shanghaiSession(now: Date) {
  const local = new Date(now.getTime() + 8 * 3600000).toISOString();
  const clock = local.slice(11, 16);
  return { today: local.slice(0, 10), opened: clock >= '09:30', closed: clock >= '15:00' };
}

export function priceChangePercent(value: number, base: number) {
  const percent = Math.round((value / base - 1) * 10000) / 100;
  return Object.is(percent, -0) ? 0 : percent;
}

export function calculateWatchlistReturn(
  entry: ReturnEntry,
  source: WatchlistReturn['source'],
  bars: DailyBar[] | null,
  now: Date,
): WatchlistReturn {
  const { today, opened, closed } = shanghaiSession(now);
  const result: WatchlistReturn = {
    id: entry.id,
    code: entry.code,
    entrySignalDate: entry.entrySignalDate,
    entryPriceDate: null,
    entryOpenPrice: null,
    exitPriceDate: null,
    exitClosePrice: null,
    exitKind: null,
    returnPercent: null,
    reason: '行情暂不可用',
    source,
    adjustment: source === 'eastmoney-trends' ? 'none' : 'qfq',
    fetchedAt: now.toISOString(),
  };
  const triggered = entry.status === WatchlistStatus.TRIGGERED;
  const end = triggered ? entry.triggeredSignalDate : today;
  if (!end || end > today || (triggered && end <= entry.entrySignalDate)) return result;
  if (entry.entrySignalDate >= today) return { ...result, reason: '待次日开盘' };
  if (triggered && end === today && !closed) return { ...result, reason: 'S日未收盘' };
  if (!bars) return result;
  const eligible = bars.filter(
    (bar) => bar.date > entry.entrySignalDate && bar.date <= end && (bar.date < today || opened),
  );
  const first = eligible[0];
  if (!first) return { ...result, reason: triggered ? '无S日收盘价' : '待次日开盘' };
  if (first.open === null) return result;
  result.entryPriceDate = first.date;
  result.entryOpenPrice = first.open;
  const last = triggered
    ? eligible.find((bar) => bar.date === end)
    : eligible.findLast((bar) => bar.date < today || closed);
  if (!last) return { ...result, reason: triggered ? '无S日收盘价' : '待今日收盘' };
  return {
    ...result,
    exitPriceDate: last.date,
    exitClosePrice: last.close,
    exitKind: triggered ? 's_close' : 'latest_close',
    returnPercent: priceChangePercent(last.close, first.open),
    reason: null,
  };
}
