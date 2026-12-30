import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { setTimeout as delay } from 'node:timers/promises';
import { StockIntradayService } from '../stock-market/stock-intraday.service';
import { WatchlistStatus } from './entities/watchlist.entity';
import { StockPerformanceService } from './stock-performance.service';
import { closeFromIntraday } from './watchlist-daily-prices';
import { WatchlistDailyStore } from './watchlist-daily.store';
import { shanghaiSession, type ReturnEntry } from './watchlist-return';
import { tradingDay } from './watchlist-trading-days';

const zone = { timeZone: 'Asia/Shanghai', waitForCompletion: true };
type CollectionOutcome = 'complete' | 'incomplete' | 'skipped' | 'collected';

@Injectable()
export class WatchlistDailyJobs {
  private readonly logger = new Logger(WatchlistDailyJobs.name);
  private running = false;

  constructor(
    private readonly daily: WatchlistDailyStore,
    private readonly performance: StockPerformanceService,
    private readonly intraday: StockIntradayService,
  ) {}

  @Cron('20 0 * * *', zone)
  async cleanup() {
    const removed = await this.daily.cleanup();
    if (removed) this.logger.log(`观察池日线已清理 ${removed} 只无人关注的股票`);
  }

  // 与信号扫描无关。去重后每只股票串行采集，第二轮只补缺失的前复权区间或分时收盘。
  @Cron('10 15,17 * * 1-5', zone)
  async collect() {
    const { today, closed } = shanghaiSession(new Date());
    if (this.running || !closed || !tradingDay(today)) return;
    this.running = true;
    try {
      const codes = await this.daily.codes();
      const counts = { complete: 0, incomplete: 0, skipped: 0, collected: 0, failed: 0 };
      for (const [i, code] of codes.entries()) {
        if (i) await delay(1000);
        const now = new Date();
        if (shanghaiSession(now).today !== today) break;
        try {
          const outcome = await this.collectCode(code, today, now);
          counts[outcome]++;
        } catch {
          counts.failed++;
        }
      }
      this.logger.log(
        `观察池日线 ${today}：区间完整 ${counts.complete} 只，新增分时收盘 ${counts.collected} 只，` +
          `待补齐 ${counts.incomplete} 只，跳过 ${counts.skipped} 只，任务异常 ${counts.failed} 只`,
      );
    } finally {
      this.running = false;
    }
  }

  private async collectCode(code: string, today: string, now: Date): Promise<CollectionOutcome> {
    const rows = await this.daily.subscriptions(code);
    // 同一股票合并为一个窗口。若全都已触发，最晚只取至最后一个 S。
    let start = today;
    let end = '';
    for (const row of rows) {
      const until = row.status === WatchlistStatus.WATCHING ? today : row.triggeredSignalDate;
      if (!until || until > today || until <= row.entrySignalDate) continue;
      if (row.entrySignalDate < start) start = row.entrySignalDate;
      if (until > end) end = until;
    }
    if (!end) return 'skipped';
    const range: ReturnEntry = {
      id: '',
      code,
      entrySignalDate: start,
      status: end === today ? WatchlistStatus.WATCHING : WatchlistStatus.TRIGGERED,
      triggeredSignalDate: end === today ? null : end,
    };
    const result = await this.performance.dailyReturn(range, now, true);
    if (result.returnPercent !== null && result.dailyState !== 'cached') {
      this.performance.invalidateDaily(code);
    }
    const outcome = result.exitPriceDate === end ? 'complete' : 'incomplete';
    if (end < today) return outcome;
    if (result.exitPriceDate === today) {
      // 当日分时无法事后补取。前复权短暂恢复时，也不中断已开始保存的分时序列。
      if (
        result.adjustment === 'none' ||
        !rows.some((row) => row.status === WatchlistStatus.WATCHING) ||
        !(await this.daily.hasIntradayHistory(code, start, today))
      )
        return outcome;
    }
    const existing = await this.daily.read(code, today, today);
    if (existing.some((row) => row.source === 'eastmoney-trends')) return outcome;
    // 网络请求期间可能已经移出观察池；不再发起后续采集，落库时还会持锁校验。
    const active = await this.daily.subscriptions(code);
    if (
      !active.some(
        (row) =>
          row.entrySignalDate < today &&
          (row.status === WatchlistStatus.WATCHING || row.triggeredSignalDate === today),
      )
    )
      return 'skipped';
    const { quote, issue } = await this.intraday.get(code, 30);
    if (issue || !quote) return outcome;
    const price = closeFromIntraday(quote, new Date());
    if (price?.date !== today) return outcome;
    const saved = await this.daily.save(code, quote.source, [price], new Date(quote.fetchedAt));
    if (saved) this.performance.invalidateDaily(code);
    return saved ? 'collected' : outcome;
  }
}
