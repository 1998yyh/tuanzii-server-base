import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { WatchlistPriceSource } from '../watchlist-return';

@Entity('stock_daily_cache_state')
export class DailyCacheState {
  @PrimaryColumn({ type: 'char', length: 6 })
  code: string;

  @Index('IDX_daily_unused')
  @Column({ name: 'unused_since', type: 'datetime', precision: 3, nullable: true })
  unusedSince: Date | null;
}

/** 只保存计算距 B 点涨幅需要的开收盘价。MySQL decimal 读取为字符串。 */
@Entity('stock_watchlist_daily')
export class WatchlistDaily {
  @PrimaryColumn({ type: 'char', length: 6 })
  code: string;

  @PrimaryColumn({ type: 'varchar', length: 24 })
  source: WatchlistPriceSource;

  @PrimaryColumn({ name: 'trade_date', type: 'date' })
  date: string;

  @Column({ name: 'open_price', type: 'decimal', precision: 18, scale: 6 })
  open: string;

  @Column({ name: 'close_price', type: 'decimal', precision: 18, scale: 6 })
  close: string;

  @Column({ name: 'prev_close', type: 'decimal', precision: 18, scale: 6, nullable: true })
  prevClose: string | null;

  // 同源前复权历史只有在复权口径相同的批次内才可比较。
  @Column({ type: 'varchar', length: 36 })
  basis: string;

  @Column({ name: 'fetched_at', type: 'datetime', precision: 3 })
  fetchedAt: Date;
}
