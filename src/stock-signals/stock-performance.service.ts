import { BadRequestException, Injectable } from '@nestjs/common';
import {
  calculateWatchlistReturn,
  priceChangePercent,
  shanghaiSession,
  type DailyBar,
  type ReturnEntry,
  type WatchlistReturn,
} from './watchlist-return';
import { WatchlistStatus } from './entities/watchlist.entity';
import { assertPublicUrl } from '../common/utils/ssrf.util';

export interface StockPerformance {
  code: string;
  date: string;
  dayPercent: number | null;
  sincePercent: number | null;
  dayReason: string | null;
  sinceReason: string | null;
  quoteAsOf: string | null;
  source: 'eastmoney' | 'tencent';
  adjustment: 'qfq';
  fetchedAt: string;
}

interface EastmoneyHistory {
  rc: number;
  data: { code: string; klines: unknown } | null;
}

interface EastmoneyQuotes {
  rc: number;
  data: Record<string, unknown> | null;
}

interface TencentResponse {
  code: number;
  data?: Record<string, { qfqday?: unknown; qt?: Record<string, unknown> }>;
}

// 合并同键的在途行情请求；短缓存避免同时打开多个页面时重复占用上游配额。
class QuoteCache<T> {
  private readonly items = new Map<string, { expires: number; item: T }>();
  private readonly pending = new Map<string, Promise<T>>();

  constructor(private readonly hasPrice: (item: T) => boolean) {}

  get(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.items.get(key);
    if (hit && hit.expires > Date.now()) return Promise.resolve(hit.item);
    const pending = this.pending.get(key);
    if (pending) return pending;
    const job = load()
      .then((item) => {
        if (this.items.size >= 1000) this.items.delete(this.items.keys().next().value!);
        this.items.set(key, { item, expires: Date.now() + (this.hasPrice(item) ? 30000 : 5000) });
        return item;
      })
      .finally(() => this.pending.delete(key));
    this.pending.set(key, job);
    return job;
  }
}

@Injectable()
export class StockPerformanceService {
  private readonly cache = new QuoteCache<StockPerformance>(
    (item) => item.dayPercent !== null || item.sincePercent !== null,
  );
  private readonly returns = new QuoteCache<WatchlistReturn>((item) => item.returnPercent !== null);
  private active = 0;
  private readonly waiting: Array<() => void> = [];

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
    return { items: await Promise.all([...new Set(codes)].map((code) => this.cached(date, code))) };
  }

  private cached(date: string, code: string): Promise<StockPerformance> {
    return this.cache.get(`${date}:${code}`, () => this.limited(() => this.load(date, code)));
  }

  async getWatchlistReturns(entries: ReturnEntry[]) {
    const now = new Date();
    const { today, opened, closed } = shanghaiSession(now);
    const items = await Promise.all(
      entries.map((entry) => {
        const key = [
          entry.id,
          entry.code,
          entry.entrySignalDate,
          entry.status,
          entry.triggeredSignalDate,
          today,
          opened,
          closed,
        ].join(':');
        return this.returns.get(key, () =>
          this.limited(() => this.loadWatchlistReturn(entry, now)),
        );
      }),
    );
    return { items };
  }

  private async loadWatchlistReturn(entry: ReturnEntry, now: Date) {
    const { today, closed } = shanghaiSession(now);
    const end = entry.status === WatchlistStatus.TRIGGERED ? entry.triggeredSignalDate : today;
    const missing = calculateWatchlistReturn(entry, 'eastmoney', null, now);
    if (!end || end <= entry.entrySignalDate || end > today || missing.reason !== '行情暂不可用')
      return missing;

    const fromSource = async (source: WatchlistReturn['source']) => {
      try {
        const symbol = this.tencentSymbol(entry.code);
        const bars =
          source === 'eastmoney'
            ? await this.eastmoneyBars(entry.code, entry.entrySignalDate, end, 10000)
            : this.dailyBars(
                (await this.tencentHistory(symbol, entry.entrySignalDate, end)).qfqday,
              );
        // 接口只返回区间末尾的带限长日线时，首行不能冒充 B 后首个交易日。
        const limit = source === 'eastmoney' ? 10000 : 640;
        if (
          !bars.length ||
          (bars.length >= limit &&
            (bars[0].date > entry.entrySignalDate || bars[bars.length - 1].date < end))
        )
          throw new Error('行情窗口缺少区间端点');
        return calculateWatchlistReturn(entry, source, bars, now);
      } catch {
        return calculateWatchlistReturn(entry, source, null, now);
      }
    };
    const primary = await fromSource('eastmoney');
    if (
      primary.returnPercent !== null &&
      (entry.status === WatchlistStatus.TRIGGERED || !closed || primary.exitPriceDate === today)
    )
      return primary;
    const backup = await fromSource('tencent');
    if (
      backup.returnPercent !== null &&
      (primary.returnPercent === null || backup.exitPriceDate! > primary.exitPriceDate!)
    )
      return backup;
    return primary.reason === '行情暂不可用' && backup.reason !== '行情暂不可用' ? backup : primary;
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

  private async load(date: string, code: string): Promise<StockPerformance> {
    const primary = await this.loadEastmoney(date, code);
    if (this.coverage(primary) === 2) return primary;
    const backup = await this.loadTencent(date, code);
    // 整只股票选择一个来源；备用没有更完整时保留东财有效的部分数据。
    return this.coverage(backup) > this.coverage(primary) ? backup : primary;
  }

  private coverage(item: StockPerformance): number {
    const day = item.dayPercent !== null;
    const since = item.sincePercent !== null || (day && item.sinceReason === '基准日未收盘');
    return Number(day) + Number(since);
  }

  private async loadEastmoney(date: string, code: string): Promise<StockPerformance> {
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
      const market = code.startsWith('6') ? 1 : 0;
      const start = new Date(`${date}T00:00:00Z`);
      start.setUTCDate(start.getUTCDate() - 45);
      const quoteUrl = new URL('https://push2.eastmoney.com/api/qt/stock/get');
      quoteUrl.search = new URLSearchParams({
        fltt: '2',
        invt: '2',
        fields: 'f43,f57,f86,f170',
        secid: `${market}.${code}`,
      }).toString();
      let quote: Record<string, unknown> | undefined;
      try {
        const body = (await this.json(quoteUrl)) as EastmoneyQuotes;
        if (body.rc === 0 && body.data?.f57 === code) quote = body.data;
      } catch {
        /* 历史涨幅仍可独立展示，不混用其他来源。 */
      }
      const quoteTime = this.quoteTime(quote?.f86);
      const price = this.price(quote?.f43);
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
        const day = quoteDate === date ? this.number(quote?.f170) : null;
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
      if (date !== today) {
        if (baseline.dayPercent !== null) {
          item.dayPercent = baseline.dayPercent;
          item.dayReason = null;
        } else item.dayReason = '缺少当日涨幅';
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
    } catch {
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
    } catch {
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

  private async tencentHistory(symbol: string, start: string, end = '') {
    const url = new URL('https://web.ifzq.gtimg.cn/appstock/app/fqkline/get');
    url.searchParams.set('param', `${symbol},day,${start},${end},640,qfq`);
    const body = (await this.json(url)) as TencentResponse;
    const stock = body.data?.[symbol];
    if (body.code !== 0 || !stock || !Array.isArray(stock.qfqday)) throw new Error('无前复权日线');
    return stock;
  }

  private async eastmoneyBars(code: string, start: string, end = '2050-01-01', limit = 1200) {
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
    const history = (await this.json(url)) as EastmoneyHistory;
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
    if (!response.ok) throw new Error('行情请求失败');
    return response.json();
  }
}
