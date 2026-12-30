import type { StockIntradayService } from 'src/stock-market/stock-intraday.service';
import { StockPerformanceService } from 'src/stock-signals/stock-performance.service';
import { WatchlistDailyJobs } from 'src/stock-signals/watchlist-daily.jobs';
import { WatchlistStatus, type StockWatchlist } from 'src/stock-signals/entities/watchlist.entity';
import { closeTime, emptyDailyStore, history, intraday, watch } from './watchlist-daily.fixture';

jest.mock('src/common/utils/ssrf.util', () => ({ assertPublicUrl: jest.fn() }));
jest.mock('node:timers/promises', () => ({ setTimeout: jest.fn().mockResolvedValue(undefined) }));

describe('观察池收盘采集', () => {
  let daily: ReturnType<typeof emptyDailyStore>;
  let jobs: WatchlistDailyJobs;
  let performance: StockPerformanceService;
  let get: jest.SpyInstance;
  let trend: jest.Mock;
  const current = watch as StockWatchlist;
  const ended = {
    ...current,
    status: WatchlistStatus.TRIGGERED,
    triggeredSignalDate: '2026-12-07',
  };
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(closeTime);
    get = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('历史中断'));
    trend = jest.fn().mockResolvedValue({ quote: intraday(), issue: null });
    daily = emptyDailyStore();
    daily.save.mockResolvedValue(1);
    performance = new StockPerformanceService(daily);
    jobs = new WatchlistDailyJobs(daily, performance, {
      get: trend,
    } as unknown as StockIntradayService);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });
  it('多个用户同一只股票合并为最早 B 至今，三源不可用仍从当天开始积累，任务不重入', async () => {
    daily.subscriptions.mockResolvedValue([ended, { ...current, entrySignalDate: '2026-12-07' }]);
    const invalidate = jest.spyOn(performance, 'invalidateDaily');
    await Promise.all([jobs.collect(), jobs.collect()]);
    expect(daily.codes).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[0][0].searchParams.get('beg')).toBe('20261203');
    expect(trend).toHaveBeenCalledTimes(1);
    expect(trend).toHaveBeenCalledWith(watch.code, 30);
    expect(daily.save).toHaveBeenCalledWith(
      watch.code,
      'eastmoney-trends',
      [{ date: '2026-12-08', open: 12, close: 13, prevClose: 12 }],
      closeTime,
    );
    expect(invalidate).toHaveBeenCalledWith(watch.code);
  });
  it('全部触发时只补至最后一个 S，不采集以后的分时', async () => {
    daily.subscriptions.mockResolvedValue([ended, { ...ended, triggeredSignalDate: '2026-12-04' }]);
    await jobs.collect();
    expect(get.mock.calls[0][0].searchParams.get('end')).toBe('20261207');
    expect(trend).not.toHaveBeenCalled();
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('今日触发 S 的股票仍需保存当日收盘，后续重试已保存的分时不再抓取', async () => {
    daily.subscriptions.mockResolvedValue([{ ...ended, triggeredSignalDate: '2026-12-08' }]);
    await jobs.collect();
    daily.read.mockResolvedValue(history('eastmoney-trends').slice(-1));
    jest.setSystemTime(new Date('2026-12-08T17:10:00+08:00'));
    await jobs.collect();
    expect(trend).toHaveBeenCalledTimes(1);
    expect(daily.save).toHaveBeenCalledTimes(1);
  });
  it('完整前复权区间和已移出的股票不请求外部接口', async () => {
    daily.read.mockResolvedValue(history());
    await jobs.collect();
    daily.subscriptions.mockResolvedValue([]);
    daily.read.mockResolvedValue([]);
    await jobs.collect();
    expect(get).not.toHaveBeenCalled();
    expect(trend).not.toHaveBeenCalled();
  });
  it('日线短暂恢复仍继续存分时，已保存的当日分时只收集一次', async () => {
    daily.read
      .mockResolvedValueOnce(history())
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(history())
      .mockResolvedValueOnce(history('eastmoney-trends').slice(-1));
    daily.hasIntradayHistory.mockResolvedValue(true);
    await jobs.collect();
    await jobs.collect();
    expect(get).not.toHaveBeenCalled();
    expect(trend).toHaveBeenCalledTimes(1);
    expect(daily.save).toHaveBeenCalledTimes(1);
  });
  it('收盘刚过便读到的当日日线会在定时任务再次核对', async () => {
    const rows = history();
    rows[2].fetchedAt = new Date('2026-12-08T15:00:01+08:00');
    daily.read.mockResolvedValue(rows);
    await jobs.collect();
    expect(get).toHaveBeenCalledTimes(3);
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('中途移除最后一名订阅者后停止后续请求', async () => {
    daily.subscriptions.mockResolvedValueOnce([current]).mockResolvedValue([]);
    await jobs.collect();
    expect(get).toHaveBeenCalledTimes(3);
    expect(trend).not.toHaveBeenCalled();
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('分时处于限流或数据不完整时拒绝落库', async () => {
    trend
      .mockResolvedValueOnce({ quote: intraday(), issue: 'rate-limited' })
      .mockResolvedValueOnce({ quote: { ...intraday(), asOf: null }, issue: null });
    await jobs.collect();
    await jobs.collect();
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('单只股票异常不影响后续采集', async () => {
    daily.codes.mockResolvedValue(['000001', watch.code]);
    daily.subscriptions.mockRejectedValueOnce(new Error('连接中断'));
    await jobs.collect();
    expect(trend).toHaveBeenCalledWith(watch.code, 30);
    expect(daily.save).toHaveBeenCalledTimes(1);
  });
  it('盘中和已知休市日不采集，清理每日可独立执行', async () => {
    for (const time of ['2026-12-08T14:59:59', '2026-12-06T15:10:00', '2026-10-01T15:10:00']) {
      jest.setSystemTime(new Date(time + '+08:00'));
      await jobs.collect();
    }
    expect(daily.codes).not.toHaveBeenCalled();
    await jobs.cleanup();
    expect(daily.cleanup).toHaveBeenCalledTimes(1);
  });
});
