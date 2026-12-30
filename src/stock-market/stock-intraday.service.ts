import { Injectable, Logger } from '@nestjs/common';
import { fetchIntraday, IntradaySourceError, type IntradayQuote } from './intraday-source';
import type { IntradayQueryDto } from './dto/market.dto';

const MAX_STOCKS = 500;
const MAX_ACTIVE = 2;
const MAX_STARTS_PER_SECOND = 2;
const MAX_RETAIN_MS = 24 * 60 * 60 * 1000;

export interface IntradayResponse {
  code: string;
  quote: IntradayQuote | null;
  issue: 'busy' | 'blocked' | 'rate-limited' | 'unavailable' | null;
  /** null 表示禁止自动重试，0 表示可按用户选择的间隔更新。 */
  retryAfterSeconds: number | null;
}

function remember<T>(map: Map<string, T>, key: string, value: T) {
  map.delete(key);
  if (map.size >= MAX_STOCKS) map.delete(map.keys().next().value!);
  map.set(key, value);
}

function retryDelay(value: string | null, now: number): number {
  if (!value) return 0;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : 0;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 0;
}

/** 单进程共享。只在读请求到来时加载，不定时扫描，也不缓存登录或观察池信息。 */
@Injectable()
export class StockIntradayService {
  private readonly logger = new Logger(StockIntradayService.name);
  private readonly cache = new Map<string, IntradayQuote>();
  private readonly pending = new Map<string, Promise<IntradayResponse>>();
  private readonly failures = new Map<string, { count: number; until: number }>();
  private starts: number[] = [];
  private blocked = false;
  private limitedUntil = 0;
  private rateLimitFailures = 0;

  async get(code: string, interval: IntradayQueryDto['interval'] = 10): Promise<IntradayResponse> {
    const now = Date.now();
    const cached = this.cache.get(code);
    if (cached && now - Date.parse(cached.fetchedAt) >= MAX_RETAIN_MS) this.cache.delete(code);
    const quote = this.cache.get(code) ?? null;
    const failure = this.failures.get(code);
    const paused = this.sourcePause(code, quote, now);
    if (paused) return paused;
    if (failure && failure.until > now) {
      return {
        code,
        quote,
        issue: 'unavailable',
        retryAfterSeconds: Math.ceil((failure.until - now) / 1000),
      };
    }

    const pending = this.pending.get(code);
    if (pending) return pending;
    if (!failure && quote && now - Date.parse(quote.fetchedAt) < interval * 1000) {
      remember(this.cache, code, quote);
      return { code, quote, issue: null, retryAfterSeconds: 0 };
    }

    // 不排长队。快速切股或关闭弹窗后，不留待发的过期行情请求。
    this.starts = this.starts.filter((time) => now - time < 1000);
    if (this.pending.size >= MAX_ACTIVE || this.starts.length >= MAX_STARTS_PER_SECOND) {
      return { code, quote, issue: 'busy', retryAfterSeconds: 1 };
    }
    this.starts.push(now);
    const job = this.refresh(code, quote).finally(() => this.pending.delete(code));
    this.pending.set(code, job);
    return job;
  }

  private sourcePause(
    code: string,
    quote: IntradayQuote | null,
    now: number,
  ): IntradayResponse | null {
    if (this.blocked) return { code, quote, issue: 'blocked', retryAfterSeconds: null };
    if (this.limitedUntil > now) {
      return {
        code,
        quote,
        issue: 'rate-limited',
        retryAfterSeconds: Math.ceil((this.limitedUntil - now) / 1000),
      };
    }
    return null;
  }

  private async refresh(code: string, previous: IntradayQuote | null): Promise<IntradayResponse> {
    try {
      const quote = await fetchIntraday(code);
      if (
        previous &&
        (quote.date < previous.date ||
          (quote.date === previous.date &&
            (quote.points.at(-1)!.time < previous.points.at(-1)!.time ||
              (previous.asOf && quote.asOf && quote.asOf < previous.asOf))))
      ) {
        throw new Error('上游分时行情时间倒退');
      }
      remember(this.cache, code, quote);
      this.failures.delete(code);
      const paused = this.sourcePause(code, quote, Date.now());
      if (!paused) this.rateLimitFailures = 0;
      return (
        paused ?? {
          code,
          quote,
          issue: null,
          retryAfterSeconds: 0,
        }
      );
    } catch (error) {
      const now = Date.now();
      if (error instanceof IntradaySourceError && error.status === 403) {
        this.blocked = true;
        this.logger.warn('分时行情源返回 403，已停止本实例分时出站请求，请排查授权后重启');
      } else {
        const limited = error instanceof IntradaySourceError && error.status === 429;
        // 每一轮限流只累计一次。换股票不能重置整个数据源的退避时间。
        if (limited && now >= this.limitedUntil) {
          this.rateLimitFailures = Math.min(this.rateLimitFailures + 1, 6);
        }
        const count = Math.min((this.failures.get(code)?.count ?? 0) + 1, 6);
        const penalty = limited ? Math.max(count, this.rateLimitFailures) : count;
        const delay = Math.min(10_000 * 2 ** (penalty - 1), 300_000);
        const after = error instanceof IntradaySourceError ? retryDelay(error.retryAfter, now) : 0;
        const until = now + Math.max(delay, after);
        remember(this.failures, code, { count, until });
        if (limited) {
          this.limitedUntil = Math.max(this.limitedUntil, until);
          this.logger.warn('分时行情源返回 429，已暂停所有股票的分时请求');
        }
      }
      const paused = this.sourcePause(code, previous, now);
      if (paused) return paused;
      const until = this.failures.get(code)!.until;
      return {
        code,
        quote: previous,
        issue: 'unavailable',
        retryAfterSeconds: Math.ceil((until - now) / 1000),
      };
    }
  }
}
