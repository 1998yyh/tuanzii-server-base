import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  calculateWatchlistReturn,
  priceChangePercent,
  shanghaiSession,
  type DailyBar,
  type QuoteSource,
  type ReturnEntry,
  type WatchlistReturn,
} from './watchlist-return';
import { WatchlistStatus } from './entities/watchlist.entity';
import { assertPublicUrl } from '../common/utils/ssrf.util';
import { thsDaily } from './ths-daily';
import { WatchlistDailyStore } from './watchlist-daily.store';
import type { WatchlistDaily } from './entities/watchlist-daily.entity';
import { DailySourcePause, WatchlistDailyAccess } from './watchlist-daily-access';
import {
  cachedWatchlistReturn,
  coversSessions,
  incrementalHistory,
  joinHistory,
  settledPrices,
  targetDate,
  type ClosedPrice,
} from './watchlist-daily-prices';
import { adjacentSession } from './watchlist-trading-days';

export interface StockPerformance {
  code: string;
  date: string;
  dayPercent: number | null;
  sincePercent: number | null;
  dayReason: string | null;
  sinceReason: string | null;
  quoteAsOf: string | null;
  source: QuoteSource;
  adjustment: 'qfq';
  fetchedAt: string;
}

interface EastmoneyHistory {
  rc: number;
  data: { code: string; klines: unknown } | null;
}

interface EastmoneyBatchQuotes {
  rc: number;
  data: { diff?: unknown } | null;
}

interface EastmoneyQuote {
  code: string;
  price: number | null;
  changePercent: number | null;
  quoteTime: string | null;
}

interface TencentResponse {
  code: number;
  data?: Record<string, { qfqday?: unknown; qt?: Record<string, unknown> }>;
}

interface DailyCandidate {
  source: QuoteSource;
  prices: ClosedPrice[];
  row: WatchlistReturn;
}

const TRADING_CACHE_MS = 5 * 60 * 1000;
const OFF_HOURS_CACHE_MS = 6 * 60 * 60 * 1000;
const STALE_RETRY_MS = 60 * 1000;
const FAILURE_CACHE_MS = 5 * 1000;

// 腾讯部分前复权价格保留三位小数，校验时统一四舍五入到分。
function cents(price: number) {
  return Math.round(price * 100 + 1e-8);
}

// 合并同键的在途行情请求；盘中缓存 5 分钟、盘后/休市缓存 6 小时，过期重拉失败时保留上次有效值。
class QuoteCache<T> {
  private readonly items = new Map<string, { expires: number; item: T }>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(
    private readonly hasPrice: (item: T) => boolean,
    private readonly successTtl: (item: T) => number,
    private readonly markStale?: (previous: T, current: T) => T,
  ) {}

  has(key: string): boolean {
    const hit = this.items.get(key);
    return (hit !== undefined && hit.expires > Date.now()) || this.pending.has(key);
  }

  deleteByPrefix(prefix?: string) {
    this.deleteWhere((key) => !prefix || key.startsWith(prefix));
  }

  deleteWhere(matches: (key: string) => boolean) {
    for (const cache of [this.items, this.pending]) {
      for (const key of cache.keys()) if (matches(key)) cache.delete(key);
    }
  }

  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.items.get(key);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.item);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const job = load()
      .then((item) => {
        if (this.pending.get(key) !== job) return item;
        if (!this.hasPrice(item) && hit && this.hasPrice(hit.item)) {
          const fallback = this.markStale ? this.markStale(hit.item, item) : hit.item;
          const ttl = this.hasPrice(fallback) ? STALE_RETRY_MS : FAILURE_CACHE_MS;
          this.items.set(key, { item: fallback, expires: Date.now() + ttl });
          return fallback;
        }
        if (this.items.size >= 1000) this.items.delete(this.items.keys().next().value!);
        this.items.set(key, {
          item,
          expires: Date.now() + (this.hasPrice(item) ? this.successTtl(item) : FAILURE_CACHE_MS),
        });
        return item;
      })
      .finally(() => {
        if (this.pending.get(key) === job) this.pending.delete(key);
      });
    this.pending.set(key, job);
    return job;
  }
}

@Injectable()
export class StockPerformanceService {
  constructor(private readonly daily: WatchlistDailyStore) {}

  private readonly logger = new Logger(StockPerformanceService.name);
  private readonly cache = new QuoteCache<StockPerformance>(
    (item) => item.dayPercent !== null || item.sincePercent !== null,
    () => this.successCacheTtl(),
  );
  private readonly returns = new QuoteCache<WatchlistReturn>(
    (item) => item.returnPercent !== null,
    (item) => (item.dailyState === 'stale' ? STALE_RETRY_MS : this.successCacheTtl()),
    (previous, current) =>
      current.dailyState === 'incomplete' ? current : { ...previous, dailyState: 'stale' },
  );
  private readonly windows = new Map<string, Promise<WatchlistReturn>>();
  private readonly dailyAccess = new WatchlistDailyAccess();
  private readonly quoteCache = new Map<
    string,
    { expires: number; quote: EastmoneyQuote | null }
  >();
  private readonly pendingQuotes = new Map<string, Promise<EastmoneyQuote | null>>();
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  invalidate(date?: string) {
    this.cache.deleteByPrefix(date ? `${date}:` : undefined);
    this.quoteCache.clear();
  }

  invalidateWatchlist(id: string) {
    this.returns.deleteByPrefix(`${id}:`);
  }

  invalidateDaily(code: string) {
    this.returns.deleteWhere((key) => key.split(':', 2)[1] === code);
  }

  private successCacheTtl(): number {
    const china = new Date(Date.now() + 8 * 60 * 60 * 1000);
    const day = china.getUTCDay();
    const clock = china.toISOString().slice(11, 16);
    const isTradingWindow = day >= 1 && day <= 5 && clock >= '09:15' && clock <= '15:05';
    return isTradingWindow ? TRADING_CACHE_MS : OFF_HOURS_CACHE_MS;
  }

  async get(date: string, codes: string[]) {
    const parsed = new Date(`${date}T00:00:00Z`);
    const today = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== date ||
      date > today
    ) {
      throw new BadRequestException('请选择今天或之前的有效日期');
    }
    const unique = [...new Set(codes)];
    const missing = unique.filter((code) => !this.cache.has(`${date}:${code}`));
    const quotes = missing.length
      ? await this.loadEastmoneyQuotes(missing)
      : new Map<string, EastmoneyQuote | null>();
    return {
      items: await Promise.all(
        unique.map((code) => this.cached(date, code, quotes.get(code) ?? null)),
      ),
    };
  }

  private cached(
    date: string,
    code: string,
    quote: EastmoneyQuote | null,
  ): Promise<StockPerformance> {
    return this.cache.get(`${date}:${code}`, () =>
      this.limited(() => this.load(date, code, quote)),
    );
  }

  async getWatchlistReturns(entries: ReturnEntry[]) {
    const now = new Date();
    const items = await Promise.all(
      entries.map((entry) => {
        const key = `${entry.id}:${this.windowKey(entry, now)}`;
        return this.returns.get(key, () => this.dailyReturn(entry, now));
      }),
    );
    return { items };
  }

  private windowKey(entry: ReturnEntry, now: Date) {
    const { today, opened, closed } = shanghaiSession(now);
    return [
      entry.code,
      entry.entrySignalDate,
      entry.status,
      entry.triggeredSignalDate,
      today,
      opened,
      closed,
    ].join(':');
  }

  // 只合并相同股票、相同区间的取价。在途任务里不保留个人条目 id。
  async dailyReturn(entry: ReturnEntry, now: Date, backfill = false) {
    const key = this.windowKey(entry, now);
    let request = this.windows.get(key);
    if (request && backfill) {
      const shared = await request;
      if (!this.needsRecheck(shared, now)) return { ...shared, id: entry.id };
      request = this.windows.get(key);
    }
    if (!request) {
      const { code, entrySignalDate, status, triggeredSignalDate } = entry;
      const range = { code, entrySignalDate, status, triggeredSignalDate, id: '' };
      request = this.limited(() => this.loadWatchlistReturn(range, now, backfill)).finally(() =>
        this.windows.delete(key),
      );
      this.windows.set(key, request);
    }
    return { ...(await request), id: entry.id };
  }

  private needsRecheck(row: WatchlistReturn, now: Date) {
    const { today } = shanghaiSession(now);
    return (
      row.dailyState === 'cached' &&
      (row.adjustment === 'none' ||
        (row.exitPriceDate === today &&
          Date.parse(row.fetchedAt) < Date.parse(today + 'T15:10:00+08:00')))
    );
  }

  private async loadWatchlistReturn(
    entry: ReturnEntry,
    now: Date,
    backfill: boolean,
  ): Promise<WatchlistReturn> {
    const { today, opened, closed } = shanghaiSession(now);
    const end = entry.status === WatchlistStatus.TRIGGERED ? entry.triggeredSignalDate : today;
    const target = targetDate(entry, now);
    const missing = calculateWatchlistReturn(entry, 'eastmoney', null, now);
    if (
      !end ||
      !target ||
      end <= entry.entrySignalDate ||
      end > today ||
      missing.reason !== '行情暂不可用'
    )
      return missing;

    const firstToday = adjacentSession(entry.entrySignalDate) === today;
    if (target <= entry.entrySignalDate && !(firstToday && opened && !closed)) {
      return { ...missing, reason: '待次日开盘' };
    }

    let cached: WatchlistReturn | null = null;
    let stored: WatchlistDaily[] = [];
    if (target > entry.entrySignalDate) {
      try {
        stored = await this.daily.read(entry.code, entry.entrySignalDate, target);
        cached = cachedWatchlistReturn(entry, stored, now);
        if (cached?.dailyState === 'cached' && (!backfill || !this.needsRecheck(cached, now)))
          return cached;
      } catch {
        this.logger.warn('观察池日线缓存读取失败，尝试在线行情');
      }
    }

    const candidate = await this.dailyCandidate(entry, now, end, target, stored);
    const { row, prices, source } = candidate;
    if (prices.length) {
      try {
        await this.daily.save(entry.code, source, prices, now);
      } catch {
        this.logger.warn('观察池日线写入失败，保留本次行情结果');
      }
    }
    if (cached && (cached.exitPriceDate ?? '') > (row.exitPriceDate ?? '')) return cached;
    if (row.returnPercent !== null) {
      return row.exitPriceDate === target ? row : { ...row, dailyState: 'stale' };
    }
    if (firstToday && opened && !closed) return { ...row, reason: '待今日收盘' };
    if (
      stored.some((r) => r.date > entry.entrySignalDate) ||
      prices.length ||
      row.reason !== '行情暂不可用'
    ) {
      return {
        ...row,
        reason: row.reason === '无S日收盘价' ? row.reason : '历史日线待补齐',
        dailyState: 'incomplete',
      };
    }
    return row;
  }

  private async dailyCandidate(
    entry: ReturnEntry,
    now: Date,
    end: string,
    target: string,
    stored: WatchlistDaily[],
  ): Promise<DailyCandidate> {
    const { today } = shanghaiSession(now);
    const assess = (source: QuoteSource, bars: DailyBar[] | null): DailyCandidate => {
      const prices = settledPrices(
        bars?.filter((bar) => bar.date > entry.entrySignalDate) ?? [],
        target,
      );
      let row = calculateWatchlistReturn(entry, source, bars, now);
      if (
        (row.entryPriceDate !== null &&
          row.entryPriceDate !== adjacentSession(entry.entrySignalDate)) ||
        (row.returnPercent !== null &&
          (!coversSessions(entry.entrySignalDate, prices) ||
            prices.at(-1)?.date !== row.exitPriceDate ||
            prices[0].date !== row.entryPriceDate))
      ) {
        row = { ...calculateWatchlistReturn(entry, source, null, now), reason: '历史日线待补齐' };
      }
      return { source, row, prices };
    };
    const fromSource = async (source: 'eastmoney' | 'tencent') => {
      try {
        // 腾讯显式传入今天会漏掉当天日线。历史 S 日仍限定截止日期。
        const load = async (start: string) => {
          if (source === 'eastmoney')
            return this.eastmoneyBars(entry.code, start, end, 10000, this.dailyAccess);
          const stock = await this.tencentHistory(
            this.tencentSymbol(entry.code),
            start,
            end === today ? '' : end,
            this.dailyAccess,
          );
          return this.dailyBars(stock.qfqday);
        };
        const limit = source === 'eastmoney' ? 10000 : 640;
        const previous = incrementalHistory(stored, source, entry.entrySignalDate, target);
        if (previous.length) {
          const recent = await load(previous.at(-2)!.date);
          if (!recent.length) throw new Error('日线增量窗口为空');
          const combined = joinHistory(previous, recent);
          if (combined && (recent.length < limit || recent.at(-1)!.date >= target))
            return assess(source, combined);
          // 复权价发生变化或窗口截断，重新取整个区间，不把新旧价格拼起来。
        }
        const bars = await load(entry.entrySignalDate);
        if (
          !bars.length ||
          (bars.length >= limit &&
            (bars[0].date > entry.entrySignalDate || bars[bars.length - 1].date < end))
        ) {
          throw new Error('行情窗口缺少区间端点');
        }
        return assess(source, bars);
      } catch {
        return assess(source, null);
      }
    };
    const primary = await fromSource('eastmoney');
    if (primary.row.exitPriceDate === target) return primary;
    const backup = await fromSource('tencent');
    if (backup.row.exitPriceDate === target) return backup;
    const better = (a: DailyCandidate, b: DailyCandidate) => {
      if (a.row.exitPriceDate !== b.row.exitPriceDate)
        return (a.row.exitPriceDate ?? '') > (b.row.exitPriceDate ?? '') ? a : b;
      if (a.row.reason === '行情暂不可用' && b.row.reason !== '行情暂不可用') return b;
      return !a.prices.length && b.prices.length ? b : a;
    };
    const best = better(primary, backup);
    try {
      const bars = await thsDaily(
        entry.code,
        entry.entrySignalDate,
        end,
        now,
        'watchlist',
        this.dailyAccess,
      );
      const third = assess('ths', bars);
      if (third.row.entryOpenPrice !== null) {
        for (const { row } of [primary, backup]) {
          if (
            row.entryOpenPrice !== null &&
            (row.entryPriceDate !== third.row.entryPriceDate ||
              cents(row.entryOpenPrice) !== cents(third.row.entryOpenPrice))
          )
            return best;
        }
      }
      return better(best, third);
    } catch {
      return best;
    }
  }

  private async limited<T>(action: () => Promise<T>): Promise<T> {
    if (this.active >= 4) await new Promise<void>((resolve) => this.waiting.push(resolve));
    else this.active++;
    try {
      return await action();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async load(
    date: string,
    code: string,
    quote: EastmoneyQuote | null,
  ): Promise<StockPerformance> {
    const primary = await this.loadEastmoney(date, code, quote);
    if (this.coverage(primary) === 2) return primary;
    const backup = await this.loadTencent(date, code);
    // 整只股票选择一个来源；备用没有更完整时保留东财有效的部分数据。
    const best = this.coverage(backup) > this.coverage(primary) ? backup : primary;
    const now = new Date();
    const { today, closed } = shanghaiSession(now);
    // 同花顺只用于已收盘日线，不用盘中快照替代实时报价。
    if (!closed || this.coverage(best) === 2) return best;
    try {
      const bars = await thsDaily(code, date, today, now, 'performance');
      const [previous, baseline] = bars;
      const latest = bars.at(-1);
      if (!previous || baseline?.date !== date || latest?.date !== today) return best;
      const closeTime = new Date(today + 'T15:00:00+08:00').toISOString();
      if (
        quote?.quoteTime &&
        quote.quoteTime >= closeTime &&
        quote.price !== null &&
        cents(quote.price) !== cents(latest.close)
      )
        return best;
      return {
        code,
        date,
        source: 'ths',
        adjustment: 'qfq',
        dayPercent: priceChangePercent(baseline.close, previous.close),
        sincePercent: priceChangePercent(latest.close, baseline.close),
        dayReason: null,
        sinceReason: null,
        quoteAsOf: closeTime,
        fetchedAt: now.toISOString(),
      };
    } catch {
      return best;
    }
  }

  private coverage(item: StockPerformance): number {
    const day = item.dayPercent !== null;
    const since = item.sincePercent !== null || (day && item.sinceReason === '基准日未收盘');
    return Number(day) + Number(since);
  }

  private async loadEastmoneyQuotes(codes: string[]): Promise<Map<string, EastmoneyQuote | null>> {
    const result = new Map<string, EastmoneyQuote | null>();
    const waitList: Array<[string, Promise<EastmoneyQuote | null>]> = [];
    const toFetch: string[] = [];
    const now = Date.now();

    for (const code of codes) {
      const hit = this.quoteCache.get(code);
      if (hit && hit.expires > now) {
        result.set(code, hit.quote);
        continue;
      }
      const pending = this.pendingQuotes.get(code);
      if (pending) {
        waitList.push([code, pending]);
        continue;
      }
      toFetch.push(code);
    }

    if (toFetch.length) {
      const batchPromise = this.limited(() => this.fetchEastmoneyQuotes(toFetch));
      for (const code of toFetch) {
        const previous = this.quoteCache.get(code)?.quote ?? null;
        const entryPromise = batchPromise
          .then((map) => {
            const fetched = map.get(code) ?? null;
            const hasValidQuote =
              fetched !== null && fetched.price !== null && fetched.quoteTime !== null;
            if (
              !hasValidQuote &&
              previous &&
              previous.price !== null &&
              previous.quoteTime !== null
            ) {
              this.quoteCache.set(code, { quote: previous, expires: Date.now() + STALE_RETRY_MS });
              return previous;
            }
            if (this.quoteCache.size >= 1000) {
              this.quoteCache.delete(this.quoteCache.keys().next().value!);
            }
            this.quoteCache.set(code, {
              quote: fetched,
              expires: Date.now() + (hasValidQuote ? this.successCacheTtl() : FAILURE_CACHE_MS),
            });
            return fetched;
          })
          .finally(() => this.pendingQuotes.delete(code));
        this.pendingQuotes.set(code, entryPromise);
        waitList.push([code, entryPromise]);
      }
    }

    if (waitList.length) {
      const resolved = await Promise.all(waitList.map(([, promise]) => promise));
      waitList.forEach(([code], index) => {
        result.set(code, resolved[index]);
      });
    }
    return result;
  }

  private async fetchEastmoneyQuotes(codes: string[]): Promise<Map<string, EastmoneyQuote>> {
    const map = new Map<string, EastmoneyQuote>();
    const secids = codes.map((code) => `${code.startsWith('6') ? 1 : 0}.${code}`);
    const expected = new Set(secids);
    const quoteUrl = new URL('https://push2.eastmoney.com/api/qt/ulist.np/get');
    quoteUrl.search = new URLSearchParams({
      fltt: '2',
      invt: '2',
      fields: 'f2,f3,f12,f13,f124',
      secids: secids.join(','),
    }).toString();
    try {
      const body = (await this.json(quoteUrl)) as EastmoneyBatchQuotes;
      if (body.rc !== 0 || !Array.isArray(body.data?.diff)) return map;
      for (const raw of body.data.diff) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        const code =
          typeof row.f12 === 'string' || typeof row.f12 === 'number' ? String(row.f12) : '';
        if (!code) continue;
        const market = row.f13 !== undefined ? Number(row.f13) : code.startsWith('6') ? 1 : 0;
        if (!expected.has(`${market}.${code}`)) continue;
        map.set(code, {
          code,
          price: this.price(row.f2),
          changePercent: this.number(row.f3),
          quoteTime: this.quoteTime(row.f124),
        });
      }
    } catch (error) {
      this.logger.warn(
        `东方财富批量报价请求失败 (${codes.length} 只): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return map;
  }

  private async loadEastmoney(
    date: string,
    code: string,
    quote: EastmoneyQuote | null,
  ): Promise<StockPerformance> {
    const item: StockPerformance = {
      code,
      date,
      dayPercent: null,
      sincePercent: null,
      dayReason: '行情暂不可用',
      sinceReason: '行情暂不可用',
      quoteAsOf: null,
      source: 'eastmoney',
      adjustment: 'qfq',
      fetchedAt: new Date().toISOString(),
    };
    try {
      const start = new Date(`${date}T00:00:00Z`);
      start.setUTCDate(start.getUTCDate() - 45);
      const quoteTime = quote?.quoteTime ?? null;
      const price = quote?.price ?? null;
      item.quoteAsOf = quoteTime;
      const quoteDate = quoteTime
        ? new Date(new Date(quoteTime).getTime() + 8 * 3600000).toISOString().slice(0, 10)
        : null;
      const now = new Date(Date.now() + 8 * 3600000);
      const today = now.toISOString().slice(0, 10);
      const quoteClock = quoteTime
        ? new Date(new Date(quoteTime).getTime() + 8 * 3600000).toISOString().slice(11, 16)
        : '';
      const unclosed =
        date === today &&
        (now.toISOString().slice(11, 16) < '15:00' || quoteDate !== date || quoteClock < '15:00');
      if (date === today) {
        const day = quoteDate === date ? (quote?.changePercent ?? null) : null;
        if (day !== null && price !== null) {
          item.dayPercent = day;
          item.dayReason = null;
        } else item.dayReason = '无当日报价';
        if (unclosed) item.sinceReason = '基准日未收盘';
      }
      const bars = await this.eastmoneyBars(code, start.toISOString().slice(0, 10));
      const index = bars.findIndex((bar) => bar.date === date);
      if (index < 0) {
        if (date !== today || item.dayPercent === null) item.dayReason = '无该日行情';
        item.sinceReason = unclosed ? '基准日未收盘' : '无基准日收盘价';
        return item;
      }
      const baseline = bars[index];
      const closedByClock = now.toISOString().slice(11, 16) >= '15:00';
      if (date !== today) {
        if (baseline.dayPercent !== null) {
          item.dayPercent = baseline.dayPercent;
          item.dayReason = null;
        } else item.dayReason = '缺少当日涨幅';
      } else if (quote === null && closedByClock && baseline.dayPercent !== null) {
        // 盘后实时报价接口偶发缺失时，直接用东财今日收盘日线 f59 兜底，避免返回“无当日报价”。
        item.dayPercent = baseline.dayPercent;
        item.dayReason = null;
      }

      if (unclosed) {
        if (date === today && quote === null && closedByClock && item.dayPercent !== null) {
          item.sincePercent = 0;
          item.sinceReason = null;
        } else {
          item.sinceReason = '基准日未收盘';
        }
      } else if (!quoteTime || !quoteDate || quoteDate < date || price === null)
        item.sinceReason = '无有效最新报价';
      else {
        item.sincePercent = priceChangePercent(price, baseline.close);
        item.sinceReason = null;
      }
      item.fetchedAt = new Date().toISOString();
      return item;
    } catch (error) {
      this.logger.warn(
        `东方财富行情加载失败 (${code} @ ${date}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return item;
    }
  }

  private async loadTencent(date: string, code: string): Promise<StockPerformance> {
    const item: StockPerformance = {
      code,
      date,
      dayPercent: null,
      sincePercent: null,
      dayReason: '行情暂不可用',
      sinceReason: '行情暂不可用',
      quoteAsOf: null,
      source: 'tencent',
      adjustment: 'qfq',
      fetchedAt: new Date().toISOString(),
    };
    try {
      const symbol = this.tencentSymbol(code);
      const start = new Date(`${date}T00:00:00Z`);
      start.setUTCDate(start.getUTCDate() - 45);
      const stock = await this.tencentHistory(symbol, start.toISOString().slice(0, 10));
      const quote = stock.qt?.[symbol];
      const quoteTime =
        Array.isArray(quote) && quote[2] === code ? this.tencentQuoteTime(quote[30]) : null;
      const price = Array.isArray(quote) ? this.price(quote[3]) : null;
      item.quoteAsOf = quoteTime;
      const quoteDate = quoteTime
        ? new Date(new Date(quoteTime).getTime() + 8 * 3600000).toISOString().slice(0, 10)
        : null;
      const now = new Date(Date.now() + 8 * 3600000);
      const today = now.toISOString().slice(0, 10);
      const quoteClock = quoteTime
        ? new Date(new Date(quoteTime).getTime() + 8 * 3600000).toISOString().slice(11, 16)
        : '';
      const unclosed =
        date === today &&
        (now.toISOString().slice(11, 16) < '15:00' || quoteDate !== date || quoteClock < '15:00');
      if (date === today) {
        const percent = quoteDate === date && Array.isArray(quote) ? this.number(quote[32]) : null;
        if (percent !== null && price !== null) {
          item.dayPercent = percent;
          item.dayReason = null;
        } else item.dayReason = '无当日报价';
        if (unclosed) item.sinceReason = '基准日未收盘';
      }
      // 不回退到未复权 day，不能把两种价格口径混算。
      const bars = this.dailyBars(stock.qfqday);
      const index = bars.findIndex((bar) => bar.date === date);
      if (index < 0) {
        if (date !== today || item.dayPercent === null) item.dayReason = '无该日行情';
        item.sinceReason = unclosed ? '基准日未收盘' : '无基准日收盘价';
        return item;
      }
      const baseline = bars[index];
      if (date !== today) {
        if (index > 0) {
          item.dayPercent = priceChangePercent(baseline.close, bars[index - 1].close);
          item.dayReason = null;
        } else item.dayReason = '缺少前一交易日价格';
      }

      if (unclosed) item.sinceReason = '基准日未收盘';
      else if (!quoteTime || !quoteDate || quoteDate < date || price === null)
        item.sinceReason = '无有效最新报价';
      else {
        item.sincePercent = priceChangePercent(price, baseline.close);
        item.sinceReason = null;
      }
      item.fetchedAt = new Date().toISOString();
      return item;
    } catch (error) {
      this.logger.warn(
        `腾讯备用行情加载失败 (${code} @ ${date}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return item;
    }
  }

  private number(value: unknown): number | null {
    if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim() === '')
      return null;
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }

  private price(value: unknown) {
    const valueOf = this.number(value);
    return valueOf !== null && valueOf > 0 ? valueOf : null;
  }

  private tencentSymbol(code: string) {
    return `${code.startsWith('6') ? 'sh' : 'sz'}${code}`;
  }

  private async tencentHistory(
    symbol: string,
    start: string,
    end = '',
    access?: WatchlistDailyAccess,
  ) {
    const url = new URL('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get');
    url.searchParams.set('param', `${symbol},day,${start},${end},640,qfq`);
    const body = (await (access
      ? access.run('tencent', () => this.json(url))
      : this.json(url))) as TencentResponse;
    const stock = body.data?.[symbol];
    if (body.code !== 0 || !stock || !Array.isArray(stock.qfqday)) throw new Error('无前复权日线');
    return stock;
  }

  private async eastmoneyBars(
    code: string,
    start: string,
    end = '2050-01-01',
    limit = 1200,
    access?: WatchlistDailyAccess,
  ) {
    const url = new URL('https://push2his.eastmoney.com/api/qt/stock/kline/get');
    url.search = new URLSearchParams({
      secid: `${code.startsWith('6') ? 1 : 0}.${code}`,
      fields1: 'f1,f2,f3',
      fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59',
      klt: '101',
      fqt: '1',
      beg: start.replace(/-/g, ''),
      end: end.replace(/-/g, ''),
      lmt: String(limit),
    }).toString();
    const history = (await (access
      ? access.run('eastmoney', () => this.json(url))
      : this.json(url))) as EastmoneyHistory;
    if (history.rc !== 0 || history.data?.code !== code || !Array.isArray(history.data.klines))
      throw new Error('无前复权日线');
    return this.dailyBars(
      history.data.klines.map((line: unknown) => {
        if (typeof line !== 'string') throw new Error('日线格式无效');
        return line.split(',');
      }),
      true,
    );
  }

  private dailyBars(rows: unknown, eastmoney = false): DailyBar[] {
    if (!Array.isArray(rows)) throw new Error('日线格式无效');
    let previous = '';
    return rows.map((row: unknown) => {
      if (!Array.isArray(row)) throw new Error('日线格式无效');
      const date: unknown = row[0];
      const close = this.price(row[2]);
      if (
        typeof date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
        date <= previous ||
        new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) !== date ||
        close === null
      )
        throw new Error('日线数据无效');
      previous = date;
      return {
        date,
        open: this.price(row[1]),
        close,
        volume: row.length > 5 ? this.number(row[5]) : undefined,
        dayPercent: eastmoney ? this.number(row[8]) : null,
      };
    });
  }

  private quoteTime(value: unknown): string | null {
    const seconds = this.number(value);
    if (seconds === null || seconds <= 0) return null;
    const parsed = new Date(seconds * 1000);
    if (!Number.isFinite(parsed.getTime()) || parsed.getTime() > Date.now() + 60000) return null;
    return parsed.toISOString();
  }

  private tencentQuoteTime(value: unknown): string | null {
    if (typeof value !== 'string' || !/^\d{14}$/.test(value)) return null;
    const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    const parsed = new Date(
      `${date}T${value.slice(8, 10)}:${value.slice(10, 12)}:${value.slice(12)}+08:00`,
    );
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.getTime() > Date.now() + 60000 ||
      new Date(parsed.getTime() + 8 * 3600000).toISOString().slice(0, 10) !== date
    )
      return null;
    return parsed.toISOString();
  }
  private async json(url: URL): Promise<unknown> {
    await assertPublicUrl(url.href);
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        'User-Agent': 'Mozilla/5.0',
        Referer:
          url.hostname === 'web.ifzq.gtimg.cn'
            ? 'https://gu.qq.com/'
            : 'https://quote.eastmoney.com/',
      },
    });
    if (!response.ok) {
      await response.body?.cancel();
      DailySourcePause.check(response);
      throw new Error('行情请求失败');
    }
    return response.json();
  }
}
