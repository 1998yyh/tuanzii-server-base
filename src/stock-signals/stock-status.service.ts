import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SinaScannerService } from './sina-scanner.service';
import { STOCK_LIST, type StockListItem } from './stock-list.data';
import { MAIN_BOARD_CODE } from './stock-signals.service';
import { scanHistoryToday } from './scan-history-window';

export type SignalKind = 'B' | 'S' | 'OTHER';
export type StockInterval = 'B' | 'S' | 'OTHER' | 'NONE';

export interface StockSignalEventSummary {
  date: string;
  value: string;
  signal: SignalKind;
}

export interface StockSignalEvent extends StockSignalEventSummary {
  /** 距离上一条更早信号的自然日间隔；最早一条为 null */
  spanDays: number | null;
}

export interface StockSignalStatus {
  stock: StockListItem;
  /** 本次区间与天数计算所依据的上海日期（YYYY-MM-DD） */
  asOfDate: string;
  /** 当前所处区间：B（尚未出现 S）、S（已出现 S）、OTHER（非标准信号值）、NONE（无历史事件） */
  interval: StockInterval;
  currentSignal: SignalKind | null;
  currentSignalValue: string | null;
  currentSignalDate: string | null;
  /** 距离当前区间起始信号的自然日数；当日触发为 0，无历史事件为 null */
  daysInInterval: number | null;
  latestBDate: string | null;
  latestSDate: string | null;
  /** 紧邻当前信号之前的一次信号转换 */
  previousEvent: StockSignalEventSummary | null;
  /** 上一次信号转换到当前信号的自然日跨度 */
  previousCycleDays: number | null;
  firstEventDate: string | null;
  totalEvents: number;
  /** 最近最多 20 条历史信号事件（最新在前） */
  recentEvents: StockSignalEvent[];
  source: 'sina';
  fetchedAt: string;
}

const CACHE_TTL_MS = 60_000;
const RECENT_EVENT_LIMIT = 20;
const DAY_MS = 86_400_000;
const FULL_CODE_PATTERN = /^(?:(sh|sz))?(\d{6})$/i;
const PARTIAL_CODE_PATTERN = /^(?:sh|sz)?(\d{1,6})$/i;

export function normalizeStockName(name: string): string {
  return name
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .replace(/^(?:XD|XR|DR)/, '');
}

export function diffCalendarDays(fromDate: string, toDate: string): number {
  const from = Date.parse(`${fromDate}T00:00:00Z`);
  const to = Date.parse(`${toDate}T00:00:00Z`);
  return Math.round((to - from) / DAY_MS);
}

function classifySignal(value: string): SignalKind {
  if (value === '1') return 'B';
  if (value === '0') return 'S';
  return 'OTHER';
}

export function analyzeStockSignalInterval(
  stock: StockListItem,
  signals: Record<string, string>,
  asOfDate: string,
  fetchedAt: string,
): StockSignalStatus {
  const sorted = Object.entries(signals)
    .filter(([date]) => date <= asOfDate)
    .sort(([a], [b]) => a.localeCompare(b));

  const events: StockSignalEvent[] = sorted.map(([date, value], index) => ({
    date,
    value,
    signal: classifySignal(value),
    spanDays: index > 0 ? diffCalendarDays(sorted[index - 1][0], date) : null,
  }));

  const latest = events.at(-1) ?? null;
  const previous = events.length >= 2 ? events[events.length - 2] : null;

  let latestBDate: string | null = null;
  let latestSDate: string | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (!latestBDate && events[i].signal === 'B') latestBDate = events[i].date;
    if (!latestSDate && events[i].signal === 'S') latestSDate = events[i].date;
    if (latestBDate && latestSDate) break;
  }

  return {
    stock,
    asOfDate,
    interval: latest ? latest.signal : 'NONE',
    currentSignal: latest ? latest.signal : null,
    currentSignalValue: latest ? latest.value : null,
    currentSignalDate: latest ? latest.date : null,
    daysInInterval: latest ? diffCalendarDays(latest.date, asOfDate) : null,
    latestBDate,
    latestSDate,
    previousEvent: previous
      ? { date: previous.date, value: previous.value, signal: previous.signal }
      : null,
    previousCycleDays: latest && previous ? diffCalendarDays(previous.date, latest.date) : null,
    firstEventDate: events[0]?.date ?? null,
    totalEvents: events.length,
    recentEvents: events.slice(-RECENT_EVENT_LIMIT).reverse(),
    source: 'sina',
    fetchedAt,
  };
}

interface IndexedStock {
  item: StockListItem;
  rawUpper: string;
  normalized: string;
}

@Injectable()
export class StockStatusService {
  private readonly logger = new Logger(StockStatusService.name);
  private readonly stockMap = new Map(STOCK_LIST.map((s) => [s.code, s]));
  private readonly indexed: IndexedStock[] = STOCK_LIST.map((item) => ({
    item,
    rawUpper: item.name.trim().toUpperCase().replace(/\s+/g, ''),
    normalized: normalizeStockName(item.name),
  }));
  private readonly cache = new Map<string, { expiresAt: number; data: StockSignalStatus }>();
  private readonly pending = new Map<string, Promise<StockSignalStatus>>();

  constructor(private readonly scanner: SinaScannerService) {}

  search(query: string, limit = 15): { items: StockListItem[] } {
    const trimmed = query.trim();
    if (!trimmed) return { items: [] };
    const rawUpper = trimmed.toUpperCase().replace(/\s+/g, '');
    const normalizedQuery = normalizeStockName(trimmed);
    const codeMatch = rawUpper.match(PARTIAL_CODE_PATTERN);
    const codeQuery = codeMatch?.[1] ?? '';

    const ranked: Array<{ tier: number; item: StockListItem }> = [];
    for (const entry of this.indexed) {
      let tier = 0;
      if (codeQuery && entry.item.code === codeQuery) {
        tier = 1;
      } else if (
        entry.rawUpper === rawUpper ||
        (normalizedQuery.length > 0 && entry.normalized === normalizedQuery)
      ) {
        tier = 2;
      } else if (codeQuery && entry.item.code.startsWith(codeQuery)) {
        tier = 3;
      } else if (
        entry.rawUpper.startsWith(rawUpper) ||
        (normalizedQuery.length > 0 && entry.normalized.startsWith(normalizedQuery))
      ) {
        tier = 4;
      } else if (
        (codeQuery && entry.item.code.includes(codeQuery)) ||
        entry.rawUpper.includes(rawUpper) ||
        (normalizedQuery.length > 0 && entry.normalized.includes(normalizedQuery))
      ) {
        tier = 5;
      }
      if (tier > 0) ranked.push({ tier, item: entry.item });
    }

    ranked.sort((a, b) => a.tier - b.tier || a.item.code.localeCompare(b.item.code));
    return { items: ranked.slice(0, limit).map((entry) => entry.item) };
  }

  resolveStock(rawQuery: string): StockListItem {
    const trimmed = rawQuery.trim();
    if (!trimmed) {
      throw new BadRequestException('请输入股票名称或代码');
    }

    const fullCode = trimmed.match(FULL_CODE_PATTERN);
    if (fullCode) {
      const prefix = fullCode[1]?.toLowerCase() as 'sh' | 'sz' | undefined;
      const code = fullCode[2];
      if (!MAIN_BOARD_CODE.test(code)) {
        throw new BadRequestException(
          '目前仅支持沪深主板股票查询（600/601/603/605/000/001/002/003）',
        );
      }
      const expectedMarket: 'sh' | 'sz' = code.startsWith('6') ? 'sh' : 'sz';
      if (prefix && prefix !== expectedMarket) {
        throw new BadRequestException('股票代码与市场前缀不匹配');
      }
      return this.stockMap.get(code) ?? { code, market: expectedMarket, name: '' };
    }

    if (/^(?:sh|sz)?\d+$/i.test(trimmed)) {
      throw new BadRequestException('请输入完整的 6 位股票代码，或从搜索候选中选择股票');
    }

    const rawUpper = trimmed.toUpperCase().replace(/\s+/g, '');
    const normalizedQuery = normalizeStockName(trimmed);
    const exact = this.indexed.filter(
      (entry) =>
        entry.rawUpper === rawUpper ||
        (normalizedQuery.length > 0 && entry.normalized === normalizedQuery),
    );
    if (exact.length === 1) return exact[0].item;

    const candidates = this.search(trimmed, 6).items;
    if (candidates.length === 1) return candidates[0];
    if (candidates.length > 1) {
      const examples = candidates
        .slice(0, 3)
        .map((item) => `${item.name}(${item.code})`)
        .join('、');
      throw new BadRequestException(`匹配到多只股票（如 ${examples}），请从候选列表中选择具体股票`);
    }

    throw new NotFoundException('未找到匹配的沪深主板股票，请检查名称或输入 6 位代码');
  }

  async getStatus(query: string, refresh = false, now = new Date()): Promise<StockSignalStatus> {
    const stock = this.resolveStock(query);
    const asOfDate = scanHistoryToday(now);
    const cacheKey = `${stock.code}:${asOfDate}`;

    if (!refresh) {
      const cached = this.cache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) return cached.data;
    }

    const pendingKey = refresh ? `${cacheKey}:refresh` : cacheKey;
    const inflight = this.pending.get(pendingKey);
    if (inflight) return inflight;

    const job = this.fetchAndAnalyze(stock, asOfDate, cacheKey).finally(() => {
      this.pending.delete(pendingKey);
    });
    this.pending.set(pendingKey, job);
    return job;
  }

  private async fetchAndAnalyze(
    stock: StockListItem,
    asOfDate: string,
    cacheKey: string,
  ): Promise<StockSignalStatus> {
    try {
      const { signals } = await this.scanner.fetchHistory(stock);
      const status = analyzeStockSignalInterval(stock, signals, asOfDate, new Date().toISOString());
      this.cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, data: status });
      return status;
    } catch (error) {
      this.logger.warn(
        `单股区间查询失败 ${stock.market}${stock.code}: ${(error as Error).message}`,
      );
      throw new ServiceUnavailableException('新浪信号数据源暂不可用，请稍后重试');
    }
  }
}
