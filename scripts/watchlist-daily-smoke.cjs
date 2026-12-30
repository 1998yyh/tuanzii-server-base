/* 用法见 docs/plans/2026-12-30-watchlist-daily-cache-impl.md。仅限本机临时 MySQL 空库。 */
require('ts-node/register/transpile-only');
require('tsconfig-paths/register');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { DataSource } = require('typeorm');
const { StockWatchlist } = require('../src/stock-signals/entities/watchlist.entity');
const {
  DailyCacheState,
  WatchlistDaily,
} = require('../src/stock-signals/entities/watchlist-daily.entity');
const { WatchlistDailyStore } = require('../src/stock-signals/watchlist-daily.store');
const { WatchlistService } = require('../src/stock-signals/watchlist.service');
const { StockPerformanceService } = require('../src/stock-signals/stock-performance.service');
const { parseIntraday } = require('../src/stock-market/intraday-source');
const { closeFromIntraday } = require('../src/stock-signals/watchlist-daily-prices');

const port = Number(process.argv[2]);
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535, '请显式传入本机临时 MySQL 端口');
const db = new DataSource({
  type: 'mysql',
  host: '127.0.0.1',
  port,
  username: 'root',
  password: '',
  database: 'xunshi_daily_test',
  entities: [StockWatchlist, DailyCacheState, WatchlistDaily],
  synchronize: false,
  multipleStatements: true,
});
const sql = (name) => readFileSync(resolve(__dirname, '../docs/plans', name), 'utf8');
const code = '600519';
const start = '2026-12-03';
const end = '2026-12-08';
const data = (userId, ticker = code) => ({
  userId,
  code: ticker,
  entrySignalDate: start,
  name: '测试股票',
  market: 'sh',
});
const daily = new WatchlistDailyStore(db);
const watch = db.getRepository(StockWatchlist);
const state = () => db.getRepository(DailyCacheState).findOneBy({ code });
const read = () => daily.read(code, start, end);
const add = (user) => daily.changeMembership([code], (repo) => repo.save(repo.create(data(user))));
const service = new WatchlistService(watch, undefined, undefined, daily);
const remove = (row) => service.remove(row.userId, row.id);
const prices = [
  { date: '2026-12-04', open: 10, close: 11 },
  { date: '2026-12-07', open: 11, close: 12 },
  { date: end, open: 12, close: 13 },
];
const time = new Date(end + 'T15:10:00.000+08:00');
const expire = (days) =>
  db.query(
    'UPDATE stock_daily_cache_state SET unused_since=UTC_TIMESTAMP(3)-INTERVAL ? DAY WHERE code=?',
    [days, code],
  );

async function main() {
  await db.initialize();
  assert.deepEqual(await db.query('SHOW TABLES'), [], '拒绝在非空库运行');
  // 只复用旧观察池建表语句，跳过中文注释和不相干的 stock_signals 索引。
  const baseline = sql('2026-08-25-stock-watchlist.sql').match(
    /CREATE TABLE IF NOT EXISTS stock_watchlist \([\s\S]*?\);/,
  );
  assert.ok(baseline);
  await db.query(baseline[0]);
  const old = await watch.save(watch.create(data('legacy')));
  const migration = sql('2026-12-30-watchlist-daily-cache.sql');
  await db.query(migration);
  await db.query(migration);
  assert.equal((await state()).unusedSince, null);
  assert.deepEqual(await daily.codes(), [code]);
  assert.equal(
    (await db.query("SHOW INDEX FROM stock_watchlist WHERE Key_name='IDX_watchlist_code'")).length,
    1,
  );
  console.log('✓ 存量观察池、迁移幂等、股票代码索引');

  const second = await add('other');
  assert.equal((await daily.subscriptions(code)).length, 2);
  assert.equal(await daily.save(code, 'eastmoney', prices.slice(0, 2), time), 2);
  const original = (await read())[0];
  assert.equal(await daily.save(code, 'eastmoney', prices, time), 1);
  assert.equal(await daily.save(code, 'eastmoney', prices, time), 0);
  const firstRead = await read();
  assert.equal(firstRead.length, 3);
  assert.equal(firstRead[2].basis, original.basis);
  assert.equal(firstRead[2].fetchedAt.toISOString(), time.toISOString());
  const adjusted = prices.map((p) => ({ ...p, open: p.open - 1, close: p.close - 1 }));
  const newer = new Date(time.getTime() + 1000);
  assert.equal(await daily.save(code, 'eastmoney', adjusted, newer), 3);
  assert.equal(await daily.save(code, 'eastmoney', prices, time), 0);
  assert.notEqual((await read())[0].basis, original.basis);
  assert.equal(
    await daily.save(code, 'eastmoney-trends', [{ ...prices[2], prevClose: 12 }], time),
    1,
  );
  assert.equal((await read()).length, 4);
  assert.equal(await daily.hasIntradayHistory(code, start, end), true);
  const performance = new StockPerformanceService(new WatchlistDailyStore(db));
  // 固定交易日窗口，若未命中缓存则立即失败，禁止出站请求。
  performance.dailyCandidate = () => {
    throw new Error('完整缓存不应触发上游请求');
  };
  const result = await performance.dailyReturn(
    { ...old, status: 'watching', triggeredSignalDate: null },
    time,
  );
  assert.equal(result.dailyState, 'cached');
  assert.equal(result.returnPercent, 33.33);
  assert.equal(result.id, old.id);
  console.log('✓ 同源增量、复权批次、旧响应保护、分时隔离、重建服务后复用');

  await assert.rejects(service.remove('other', old.id), { status: 404 });
  assert.equal((await daily.subscriptions(code)).length, 2);
  await remove(old);
  assert.equal((await state()).unusedSince, null);
  assert.equal((await read()).length, 4);
  await remove(second);
  assert.deepEqual(await daily.codes(), []);
  assert.ok((await state()).unusedSince instanceof Date);
  assert.equal(await daily.save(code, 'tencent', prices, newer), 0);
  await expire(29);
  const unused = (await state()).unusedSince.toISOString();
  assert.equal(await daily.cleanup(), 0);
  assert.equal((await state()).unusedSince.toISOString(), unused);
  const again = await add('rejoin');
  assert.equal((await state()).unusedSince, null);
  assert.equal((await read()).length, 4);
  await expire(31);
  assert.equal(await daily.cleanup(), 0);
  assert.equal((await state()).unusedSince, null);
  await remove(again);
  await expire(30);
  assert.equal(await daily.cleanup(), 1);
  assert.equal(await state(), null);
  assert.deepEqual(await read(), []);
  assert.equal(await daily.save(code, 'tencent', prices, newer), 0);
  assert.equal(await state(), null);
  console.log('✓ 两人依次移除、迟到写入、29 天保留、重加、到期复核与 30 天级联清理');

  await assert.rejects(
    daily.changeMembership([code], async (repo) => {
      await repo.save(repo.create(data('abort')));
      throw new Error('模拟事务回滚');
    }),
    /模拟事务回滚/,
  );
  assert.equal(await state(), null);
  assert.equal(await watch.count(), 0);
  const observer = await add('trends-only');
  for (const { date, open, close } of prices) {
    const at = new Date(date + 'T15:10:00+08:00');
    const trends = [];
    for (let minute = 570; minute <= 900; minute++) {
      if (minute > 690 && minute < 781) continue;
      const label = new Date(minute * 60000).toISOString().slice(11, 16);
      const current = minute === 900 ? close : open;
      trends.push(`${date} ${label},${open},${current},${current},${open},10,100,${open}`);
    }
    const quote = parseIntraday(
      code,
      {
        rc: 0,
        data: { code, market: 1, time: at.getTime() / 1000, preClose: open, trends },
      },
      at.getTime(),
    );
    const price = closeFromIntraday(quote, at);
    assert.ok(price);
    assert.equal(await daily.save(code, quote.source, [price], at), 1);
  }
  const fromTrends = await performance.dailyReturn(
    { ...observer, status: 'watching', triggeredSignalDate: null },
    time,
  );
  assert.equal(fromTrends.source, 'eastmoney-trends');
  assert.equal(fromTrends.adjustment, 'none');
  assert.equal(fromTrends.returnPercent, 30);
  assert.equal((await read()).length, 3);
  await remove(observer);
  await expire(30);
  assert.equal(await daily.cleanup(), 1);
  console.log('✓ 历史源离线时，连续三个交易日从完整分时解析、入库并计算未复权涨幅');

  const [a, b] = await Promise.all([add('a'), add('b')]);
  assert.equal(await daily.save(code, 'tencent', [prices[1]], time), 1);
  assert.equal(await daily.save(code, 'tencent', [prices[0], prices[2]], newer), 2);
  const split = await read();
  assert.notEqual(split[0].basis, split[1].basis);
  assert.equal(await daily.save(code, 'tencent', prices, newer), 3);
  assert.equal(new Set((await read()).map((row) => row.basis)).size, 1);
  console.log('✓ 缺口两侧价格独立保存，完整区间恢复后统一复权批次');
  await Promise.all([remove(a), remove(b)]);
  assert.ok((await state()).unusedSince instanceof Date);
  await expire(31);
  let release, locked;
  const wait = new Promise((r) => {
    release = r;
  });
  const ready = new Promise((r) => {
    locked = r;
  });
  const joining = daily.changeMembership([code], async (repo) => {
    locked();
    await wait;
    return repo.save(repo.create(data('late')));
  });
  await ready;
  const cleaning = daily.cleanup();
  release();
  await joining;
  assert.equal(await cleaning, 0);
  assert.equal((await state()).unusedSince, null);
  await watch.delete({ userId: 'late' });
  await daily.cleanup();
  assert.ok((await state()).unusedSince instanceof Date);
  console.log('✓ 事务回滚、并发增删、清理与重新加入并发、旧路径删除后补记时间');

  const peer = '600000';
  const [first] = await daily.changeMembership([code, peer], (repo) =>
    repo.save(repo.create([data('batch'), data('batch', peer)])),
  );
  assert.deepEqual(await daily.codes(), [peer, code]);
  assert.equal(await daily.save(peer, 'eastmoney', prices, newer), 3);
  await remove(first);
  await expire(31);
  assert.equal(await daily.cleanup(), 1);
  assert.deepEqual(await daily.codes(), [peer]);
  assert.equal((await daily.read(peer, start, end)).length, 3);
  console.log('✓ 批量入池、按代码清理仅删除到期股票的价格');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (db.isInitialized) await db.destroy();
  });
