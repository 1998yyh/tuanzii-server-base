import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { Between, DataSource, type Repository } from 'typeorm';
import { randomUUID } from 'node:crypto';
import { DailyCacheState, WatchlistDaily } from './entities/watchlist-daily.entity';
import { StockWatchlist } from './entities/watchlist.entity';
import { coversSessions, type ClosedPrice } from './watchlist-daily-prices';
import type { WatchlistPriceSource } from './watchlist-return';

@Injectable()
export class WatchlistDailyStore {
  constructor(@InjectDataSource() private readonly db: DataSource) {}

  /** 先按代码顺序锁定公共状态行，再修改个人清单。网络取数一律在事务以外。 */
  async changeMembership<T>(
    codes: string[],
    change: (repo: Repository<StockWatchlist>) => Promise<T>,
  ): Promise<T> {
    const keys = [...new Set(codes)].sort();
    return this.db.transaction('READ COMMITTED', async (manager) => {
      await manager.upsert(
        DailyCacheState,
        keys.map((code) => ({ code, unusedSince: null })),
        ['code'],
      );
      const result = await change(manager.getRepository(StockWatchlist));
      await manager.query(
        `UPDATE stock_daily_cache_state s SET s.unused_since = UTC_TIMESTAMP(3)
         WHERE s.code IN (?) AND NOT EXISTS (SELECT 1 FROM stock_watchlist w WHERE w.code = s.code)`,
        [keys],
      );
      return result;
    });
  }

  async codes() {
    const rows: { code: string }[] = await this.db.query(
      'SELECT DISTINCT code FROM stock_watchlist ORDER BY code',
    );
    return rows.map((row) => row.code);
  }

  subscriptions(code: string) {
    return this.db.getRepository(StockWatchlist).find({
      where: { code },
      select: { code: true, entrySignalDate: true, status: true, triggeredSignalDate: true },
    });
  }

  read(code: string, start: string, end: string) {
    return this.db.getRepository(WatchlistDaily).find({
      where: { code, date: Between(start, end) },
      order: { date: 'ASC' },
    });
  }

  hasIntradayHistory(code: string, start: string, end: string) {
    return this.db.getRepository(WatchlistDaily).existsBy({
      code,
      source: 'eastmoney-trends',
      date: Between(start, end),
    });
  }

  /** 同源价格按日增量写入。重叠期价格变化时整体更换复权批次，旧批次不能拼到新价格上。 */
  async save(code: string, source: WatchlistPriceSource, prices: ClosedPrice[], fetchedAt: Date) {
    if (!prices.length) return 0;
    return this.db.transaction('READ COMMITTED', async (manager) => {
      const state = await manager.findOne(DailyCacheState, {
        where: { code },
        lock: { mode: 'pessimistic_write' },
      });
      // 最后一名用户可能在上游响应前移除，迟到结果不得重新激活该代码。
      if (!state || state.unusedSince || !(await manager.existsBy(StockWatchlist, { code })))
        return 0;
      const existing = await manager.findBy(WatchlistDaily, {
        code,
        source,
        date: Between(prices[0].date, prices.at(-1)!.date),
      });
      if (existing.some((row) => row.fetchedAt > fetchedAt)) return 0;
      const byDate = new Map(existing.map((row) => [row.date, row]));
      const changed = (price: ClosedPrice) => {
        const row = byDate.get(price.date);
        return (
          !row ||
          Number(row.open) !== price.open ||
          Number(row.close) !== price.close ||
          Number(row.prevClose) !== (price.prevClose ?? 0)
        );
      };
      const raw = source === 'eastmoney-trends';
      // 仅有缺口两侧价格不能证明缺口里的旧行属于同一复权批次。
      // 有缺口的响应只补新行，不改写或借用已有批次。
      const discontinuous =
        !raw && prices.length > 1 && !coversSessions(prices[0].date, prices.slice(1));
      const replace =
        !raw &&
        (new Set(existing.map((row) => row.basis)).size > 1 ||
          prices.some((price) => byDate.has(price.date) && changed(price)));
      const basis = raw
        ? 'raw'
        : replace || discontinuous
          ? randomUUID()
          : (existing[0]?.basis ?? randomUUID());
      const updates = prices
        .filter((price) => (discontinuous ? !byDate.has(price.date) : replace || changed(price)))
        .map((price) => ({
          code,
          source,
          basis,
          fetchedAt,
          date: price.date,
          open: String(price.open),
          close: String(price.close),
          prevClose: price.prevClose === undefined ? null : String(price.prevClose),
        }));
      for (let i = 0; i < updates.length; i += 500) {
        await manager.upsert(WatchlistDaily, updates.slice(i, i + 500), ['code', 'source', 'date']);
      }
      return updates.length;
    });
  }

  async cleanup() {
    // 兼容旧版本写入和非观察池流程删除账号的情况，不依赖进程内计数。
    await this.db.query(
      'INSERT IGNORE INTO stock_daily_cache_state (code) SELECT DISTINCT code FROM stock_watchlist',
    );
    await this.db.query(
      `UPDATE stock_daily_cache_state s LEFT JOIN stock_watchlist w ON w.code = s.code
       SET s.unused_since = IF(w.id IS NULL, COALESCE(s.unused_since, UTC_TIMESTAMP(3)), NULL)
       WHERE (w.id IS NULL) <> (s.unused_since IS NOT NULL)`,
    );
    // 删除时重新校验引用，外键级联只清除对应股票的共享价格。
    const result: { affectedRows: number } = await this.db.query(
      `DELETE s FROM stock_daily_cache_state s
       LEFT JOIN stock_watchlist w ON w.code = s.code
       WHERE s.unused_since <= UTC_TIMESTAMP(3) - INTERVAL 30 DAY AND w.id IS NULL`,
    );
    return result.affectedRows;
  }
}
