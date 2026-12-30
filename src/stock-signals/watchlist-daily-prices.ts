import type { IntradayQuote } from '../stock-market/intraday-source';
import { WatchlistStatus } from './entities/watchlist.entity';
import type { WatchlistDaily } from './entities/watchlist-daily.entity';
import {
  calculateWatchlistReturn,
  shanghaiSession,
  type DailyBar,
  type ReturnEntry,
  type WatchlistPriceSource,
  type WatchlistReturn,
} from './watchlist-return';
import { adjacentSession, calendarKnown, lastClose, tradingDay } from './watchlist-trading-days';

export interface ClosedPrice {
  date: string;
  open: number;
  close: number;
  prevClose?: number;
}

const positive = (n: number | null): n is number =>
  n !== null && Number.isFinite(n) && n > 0 && n < 1e9;

/** 当前交易日的未收盘日线、缺失开盘价和非交易日都不能落库。 */
export function settledPrices(bars: DailyBar[], through: string): ClosedPrice[] {
  const prices: ClosedPrice[] = [];
  for (const bar of bars) {
    if (bar.date > through) break;
    if (bar.volume !== undefined && !(bar.volume !== null && bar.volume > 0)) continue;
    if (!positive(bar.open) || !positive(bar.close) || !tradingDay(bar.date)) continue;
    prices.push({ date: bar.date, open: bar.open, close: bar.close });
  }
  return prices;
}

/** 分时必须覆盖整日，末点标为 15:00 也要再确认源端时钟已收盘。 */
export function closeFromIntraday(quote: IntradayQuote | null, now: Date): ClosedPrice | null {
  const { today, closed } = shanghaiSession(now);
  if (
    !quote ||
    !closed ||
    quote.date !== today ||
    !tradingDay(today) ||
    !quote.asOf ||
    !positive(quote.open) ||
    !positive(quote.price) ||
    !positive(quote.prevClose)
  )
    return null;
  const asOf = Date.parse(quote.asOf);
  if (
    !Number.isFinite(asOf) ||
    asOf < Date.parse(today + 'T15:00:00+08:00') ||
    asOf > now.getTime() + 5000
  )
    return null;
  const points = quote.points;
  if (points.length !== 241 && points.length !== 242) return null;
  const offset = points.length === 241 ? 90 : 89;
  let volume = 0;
  for (const [i, p] of points.entries()) {
    const minute = 570 + i + (i > 120 ? offset : 0);
    if (
      p.time !==
      `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
    )
      return null;
    volume += p.volume;
  }
  if (!(volume > 0) || points.at(-1)?.price !== quote.price) return null;
  return { date: today, open: quote.open, close: quote.price, prevClose: quote.prevClose };
}

export function targetDate(entry: ReturnEntry, now: Date) {
  return entry.status === WatchlistStatus.TRIGGERED ? entry.triggeredSignalDate : lastClose(now);
}

/** 不把窗口截断后的第一行当作入场日，也不把缺少中间交易日的区间当作完整数据。 */
export function coversSessions(start: string, rows: { date: string }[]) {
  let previous = start;
  for (const row of rows) {
    if (row.date <= previous || adjacentSession(previous) !== row.date) return false;
    previous = row.date;
  }
  return rows.length > 0;
}

const sources: WatchlistPriceSource[] = ['eastmoney', 'tencent', 'ths', 'eastmoney-trends'];

/** 只在已有连续的同批次日线时缩小请求窗口。保留最后两天核对复权变化。 */
export function incrementalHistory(
  rows: WatchlistDaily[],
  source: 'eastmoney' | 'tencent',
  start: string,
  target: string,
): DailyBar[] {
  const existing = rows.filter((r) => r.source === source && r.date > start && r.date <= target);
  if (
    existing.length < 3 ||
    existing.at(-1)!.date === target ||
    !coversSessions(start, existing) ||
    existing.some(
      (r) =>
        r.basis !== existing[0].basis || !positive(Number(r.open)) || !positive(Number(r.close)),
    )
  )
    return [];
  return existing.map((row) => ({
    date: row.date,
    open: Number(row.open),
    close: Number(row.close),
    dayPercent: null,
  }));
}

export function joinHistory(existing: DailyBar[], recent: DailyBar[]): DailyBar[] | null {
  const overlap = existing.slice(-2);
  if (
    !overlap.every(
      (bar, i) =>
        bar.date === recent[i]?.date &&
        bar.open === recent[i].open &&
        bar.close === recent[i].close,
    )
  )
    return null;
  return existing.slice(0, -2).concat(recent);
}

/** 来源、复权批次严格隔离。原始分时跨日还须逐日验证昨收连续，不能跨除权除息断点。 */
export function cachedWatchlistReturn(
  entry: ReturnEntry,
  prices: WatchlistDaily[],
  now: Date,
): WatchlistReturn | null {
  const target = targetDate(entry, now);
  if (!target) return null;
  let best: WatchlistReturn | null = null;
  for (const source of sources) {
    const rows: WatchlistDaily[] = prices.filter(
      (p) => p.source === source && p.date > entry.entrySignalDate && p.date <= target,
    );
    if (!coversSessions(entry.entrySignalDate, rows)) continue;
    const last = rows.at(-1)!;
    if (entry.status === WatchlistStatus.TRIGGERED && last.date !== target) continue;
    if (
      rows.some(
        (r) => r.basis !== last.basis || !positive(Number(r.open)) || !positive(Number(r.close)),
      )
    )
      continue;
    if (
      source === 'eastmoney-trends' &&
      (!calendarKnown(entry.entrySignalDate) ||
        !calendarKnown(last.date) ||
        rows.some(
          (p, i) =>
            !positive(Number(p.prevClose)) ||
            (i > 0 && Number(p.prevClose) !== Number(rows[i - 1].close)),
        ))
    )
      continue;
    const result = calculateWatchlistReturn(
      entry,
      source,
      rows.map((r) => ({
        date: r.date,
        open: Number(r.open),
        close: Number(r.close),
        dayPercent: null,
      })),
      now,
    );
    if (result.returnPercent === null) continue;
    result.fetchedAt = last.fetchedAt.toISOString();
    result.dailyState = last.date === target ? 'cached' : 'stale';
    if (!best || (result.exitPriceDate ?? '') > (best.exitPriceDate ?? '')) best = result;
  }
  return best;
}
