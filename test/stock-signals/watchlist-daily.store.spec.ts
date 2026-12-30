import type { DataSource } from 'typeorm';
import { DailyCacheState, WatchlistDaily } from 'src/stock-signals/entities/watchlist-daily.entity';
import { WatchlistDailyStore } from 'src/stock-signals/watchlist-daily.store';
import { adjacentSession } from 'src/stock-signals/watchlist-trading-days';
import { closeTime, history, watch } from './watchlist-daily.fixture';

function fixture() {
  const repo = { remove: jest.fn() };
  const manager = {
    getRepository: jest.fn(() => repo),
    query: jest.fn().mockResolvedValue({ affectedRows: 0 }),
    upsert: jest.fn().mockResolvedValue(undefined),
    findOne: jest.fn().mockResolvedValue({ code: watch.code, unusedSince: null }),
    existsBy: jest.fn().mockResolvedValue(true),
    findBy: jest.fn().mockResolvedValue([]),
  };
  const db = {
    transaction: jest.fn((_level, run) => run(manager)),
    getRepository: jest.fn(() => ({
      find: jest.fn().mockResolvedValue([]),
      existsBy: manager.existsBy,
    })),
    query: jest.fn().mockResolvedValue({ affectedRows: 0 }),
  };
  return { db, manager, repo, store: new WatchlistDailyStore(db as unknown as DataSource) };
}

describe('日线持久化的事务边界', () => {
  it('多只股票去重后按代码固定顺序加锁，个人变更与最后一次移除判断在同一事务', async () => {
    const { db, manager, repo, store } = fixture();
    await store.changeMembership(['600519', '000001', '600519'], async (transactionRepo) => {
      expect(transactionRepo).toBe(repo);
      expect(manager.upsert).toHaveBeenCalledWith(
        DailyCacheState,
        [
          { code: '000001', unusedSince: null },
          { code: '600519', unusedSince: null },
        ],
        ['code'],
      );
      expect(manager.query).not.toHaveBeenCalled();
    });
    expect(db.transaction).toHaveBeenCalledWith('READ COMMITTED', expect.any(Function));
    expect(manager.query).toHaveBeenCalledWith(expect.stringContaining('NOT EXISTS'), [
      ['000001', '600519'],
    ]);
  });

  it.each([null, { unusedSince: closeTime }, { unusedSince: null }])(
    '状态失效或已无人关注时，迟到的响应不得写入 %j',
    async (state) => {
      const { manager, store } = fixture();
      manager.findOne.mockResolvedValue(state);
      manager.existsBy.mockResolvedValue(false);
      expect(
        await store.save(
          watch.code,
          'eastmoney',
          [{ date: '2026-12-08', open: 12, close: 13 }],
          closeTime,
        ),
      ).toBe(0);
      expect(manager.findOne).toHaveBeenCalledWith(DailyCacheState, {
        where: { code: watch.code },
        lock: { mode: 'pessimistic_write' },
      });
      expect(manager.upsert).not.toHaveBeenCalled();
    },
  );

  it('相同前复权价格只写增量。旧快照不覆盖较新价格，复权修订重写同批次全部行', async () => {
    const { manager, store } = fixture();
    const rows = history();
    const prices = rows.map((row) => ({
      date: row.date,
      open: Number(row.open),
      close: Number(row.close),
    }));
    manager.findBy.mockResolvedValue(rows.slice(0, 2));
    expect(await store.save(watch.code, 'eastmoney', prices, closeTime)).toBe(1);
    expect(manager.upsert).toHaveBeenCalledWith(
      WatchlistDaily,
      [
        expect.objectContaining({
          date: rows[2].date,
          basis: rows[0].basis,
          open: '12',
          close: '13',
        }),
      ],
      ['code', 'source', 'date'],
    );
    manager.findBy.mockResolvedValue(rows);
    manager.upsert.mockClear();
    prices[0].open = 9;
    expect(
      await store.save(watch.code, 'eastmoney', prices, new Date(closeTime.getTime() - 1)),
    ).toBe(0);
    expect(manager.upsert).not.toHaveBeenCalled();
    expect(
      await store.save(watch.code, 'eastmoney', prices, new Date(closeTime.getTime() + 1)),
    ).toBe(3);
    const updated: WatchlistDaily[] = manager.upsert.mock.calls[0][1];
    expect(new Set(updated.map((row) => row.basis)).size).toBe(1);
    expect(updated[0].basis).not.toBe(rows[0].basis);
  });

  it('超过 500 天的回补在同一事务内分批保存', async () => {
    const { db, manager, store } = fixture();
    let date = '2024-01-03';
    const prices = Array.from({ length: 501 }, () => {
      date = adjacentSession(date);
      return { date, open: 10, close: 11 };
    });
    expect(await store.save(watch.code, 'tencent', prices, closeTime)).toBe(501);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(manager.upsert.mock.calls.map((call) => call[1].length)).toEqual([500, 1]);
    expect(manager.upsert.mock.calls[0][1][0].basis).toBe(manager.upsert.mock.calls[1][1][0].basis);
  });

  it('清理先复核引用，并在最终删除语句再次检查使用状态和 30 天期限', async () => {
    const { db, store } = fixture();
    db.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ affectedRows: 1 })
      .mockResolvedValueOnce({ affectedRows: 2 });
    expect(await store.cleanup()).toBe(2);
    const [seed, reconcile, purge] = db.query.mock.calls.map(([sql]) => sql);
    expect(seed).toContain('SELECT DISTINCT code FROM stock_watchlist');
    expect(reconcile).toContain('COALESCE(s.unused_since, UTC_TIMESTAMP(3))');
    expect(purge).toContain('LEFT JOIN stock_watchlist');
    expect(purge).toContain('INTERVAL 30 DAY AND w.id IS NULL');
  });
});
