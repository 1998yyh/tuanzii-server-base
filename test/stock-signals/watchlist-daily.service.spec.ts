import { StockPerformanceService } from 'src/stock-signals/stock-performance.service';
import { WatchlistStatus } from 'src/stock-signals/entities/watchlist.entity';
import { closeTime, emptyDailyStore, history, watch } from './watchlist-daily.fixture';

jest.mock('src/common/utils/ssrf.util', () => ({ assertPublicUrl: jest.fn() }));

function success(klines: string[]) {
  return { ok: true, json: async () => ({ rc: 0, data: { code: watch.code, klines } }) };
}

describe('观察池日线复用、补齐和缓存失效', () => {
  let daily: ReturnType<typeof emptyDailyStore>;
  let performance: StockPerformanceService;
  let get: jest.SpyInstance;
  const run = async (id = 'first') =>
    (await performance.getWatchlistReturns([{ ...watch, id }])).items[0];
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(closeTime);
    daily = emptyDailyStore();
    performance = new StockPerformanceService(daily);
    get = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('行情中断'));
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('完整数据跨账户和进程复用，按条目返回对应 id，移除只清本人', async () => {
    daily.read.mockResolvedValue(history());
    const [a, b] = await Promise.all([run(), run('other')]);
    expect(a).toMatchObject({ id: 'first', dailyState: 'cached', returnPercent: 30 });
    expect(b).toEqual({ ...a, id: 'other' });
    expect(daily.read).toHaveBeenCalledTimes(1);
    performance.invalidateWatchlist('first');
    await run('other');
    expect(daily.read).toHaveBeenCalledTimes(1);
    await run();
    performance = new StockPerformanceService(daily);
    await run('new');
    expect(daily.read).toHaveBeenCalledTimes(3);
    expect(get).not.toHaveBeenCalled();
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('用户移除时仍在查询的结果不能重新填充个人缓存', async () => {
    let release!: () => void;
    daily.read.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(history());
        }),
    );
    const pending = run();
    performance.invalidateWatchlist(watch.id);
    release();
    await pending;
    daily.read.mockResolvedValue(history());
    await run();
    expect(daily.read).toHaveBeenCalledTimes(2);
  });
  it('跨用户合并取价，仅落已收盘的日线，盘中不保存今天的快照', async () => {
    jest.setSystemTime(new Date('2026-12-08T11:10:00+08:00'));
    get.mockResolvedValue(
      success(['2026-12-03,9,10', '2026-12-04,10,11', '2026-12-07,11,12', '2026-12-08,12,13']),
    );
    const [a, b] = await Promise.all([run(), run('other')]);
    expect(a.returnPercent).toBe(20);
    expect(b.id).toBe('other');
    expect(get).toHaveBeenCalledTimes(1);
    expect(daily.save).toHaveBeenCalledTimes(1);
    expect(daily.save).toHaveBeenCalledWith(
      watch.code,
      'eastmoney',
      [
        { date: '2026-12-04', open: 10, close: 11 },
        { date: '2026-12-07', open: 11, close: 12 },
      ],
      new Date(),
    );
  });
  it('日线中断时，昨天的 B 等待今日收盘，历史缺口和上游异常分别展示', async () => {
    jest.setSystemTime(new Date('2026-12-08T11:10:00+08:00'));
    const result = await performance.getWatchlistReturns([
      { ...watch, entrySignalDate: '2026-12-07' },
    ]);
    expect(result.items[0]).toMatchObject({ reason: '待今日收盘', returnPercent: null });
    expect(await run()).toMatchObject({ reason: '行情暂不可用', returnPercent: null });
    daily.read.mockResolvedValue(history().slice(1, 2));
    expect(await run('partial')).toMatchObject({
      dailyState: 'incomplete',
      reason: '历史日线待补齐',
      returnPercent: null,
    });
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('明确为零成交的日线不能存成有效价格或顺延买入日', async () => {
    get.mockResolvedValueOnce(
      success([
        '2026-12-04,10,11,11,10,0',
        '2026-12-07,11,12,12,11,500',
        '2026-12-08,12,13,13,12,300',
      ]),
    );
    expect(await run()).toMatchObject({ dailyState: 'incomplete', returnPercent: null });
    expect(daily.save.mock.calls[0][2].map((row) => row.date)).toEqual([
      '2026-12-07',
      '2026-12-08',
    ]);
  });
  it('交易日中间缺失时不返回涨幅，恢复后可补齐', async () => {
    get.mockResolvedValueOnce(success(['2026-12-04,10,11', '2026-12-08,12,13']));
    expect(await run()).toMatchObject({ dailyState: 'incomplete', returnPercent: null });
    jest.advanceTimersByTime(5100);
    get.mockResolvedValueOnce(
      success(['2026-12-04,10,11', '2026-12-07,11,12', '2026-12-08,12,13']),
    );
    expect(await run()).toMatchObject({
      source: 'eastmoney',
      adjustment: 'qfq',
      returnPercent: 30,
    });
    expect(daily.save).toHaveBeenCalledTimes(2);
  });
  it('盘后断源保留昨日可核对的涨幅，S 日缺价不能代用，恢复后立即失效旧缓存', async () => {
    daily.read.mockResolvedValue(history().slice(0, 2));
    expect(await run()).toMatchObject({
      returnPercent: 20,
      dailyState: 'stale',
      exitPriceDate: '2026-12-07',
    });
    expect(
      (
        await performance.getWatchlistReturns([
          {
            ...watch,
            status: WatchlistStatus.TRIGGERED,
            triggeredSignalDate: '2026-12-08',
          },
        ])
      ).items[0],
    ).toMatchObject({ returnPercent: null, dailyState: 'incomplete' });
    daily.read.mockResolvedValue(history());
    performance.invalidateDaily(watch.code);
    expect(await run()).toMatchObject({ returnPercent: 30, dailyState: 'cached' });
    expect(daily.save).not.toHaveBeenCalled();
  });
  it('页面查询恰逢收盘任务时只查询一次，后台任务不使用个人 ID', async () => {
    get.mockResolvedValueOnce(
      success(['2026-12-04,10,11', '2026-12-07,11,12', '2026-12-08,12,13']),
    );
    const [user, job] = await Promise.all([
      run(),
      performance.dailyReturn({ ...watch, id: '' }, closeTime, true),
    ]);
    expect(job).toEqual({ ...user, id: '' });
    expect(daily.read).toHaveBeenCalledTimes(1);
    expect(daily.save).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
  });
  it('过期后确认价格口径已不一致时，不返回旧的内存结果', async () => {
    daily.read.mockResolvedValue(history());
    expect((await run()).returnPercent).toBe(30);
    jest.advanceTimersByTime(6 * 3600000 + 1);
    const split = history();
    split[1].basis = 'another';
    daily.read.mockResolvedValue(split);
    expect(await run()).toMatchObject({ returnPercent: null, dailyState: 'incomplete' });
  });
  it('已缓存的原始收盘允许后台重试前复权，个人查询不反复请求', async () => {
    daily.read.mockResolvedValue(history('eastmoney-trends'));
    expect(await run()).toMatchObject({ source: 'eastmoney-trends', adjustment: 'none' });
    expect(get).not.toHaveBeenCalled();
    get.mockResolvedValueOnce(
      success(['2026-12-04,10,11', '2026-12-07,11,12', '2026-12-08,12,13']),
    );
    expect(await performance.dailyReturn(watch, closeTime, true)).toMatchObject({
      source: 'eastmoney',
      adjustment: 'qfq',
    });
    expect(daily.save).toHaveBeenCalledTimes(1);
  });
  it('增量窗口核对两个交易日，复权变化后必须重拉全段并采用全段的新开盘价', async () => {
    jest.setSystemTime(new Date('2026-12-09T15:10:00+08:00'));
    daily.read.mockResolvedValue(history());
    get.mockResolvedValueOnce(
      success(['2026-12-07,11,12', '2026-12-08,12,13', '2026-12-09,13,14']),
    );
    expect(await run()).toMatchObject({ returnPercent: 40, entryOpenPrice: 10 });
    expect(get.mock.calls[0][0].searchParams.get('beg')).toBe('20261207');
    get
      .mockResolvedValueOnce(success(['2026-12-07,10,11', '2026-12-08,11,12', '2026-12-09,13,14']))
      .mockResolvedValueOnce(
        success(['2026-12-04,9,10', '2026-12-07,10,11', '2026-12-08,11,12', '2026-12-09,13,14']),
      );
    expect(await run('other')).toMatchObject({
      entryOpenPrice: 9,
      exitClosePrice: 14,
      returnPercent: 55.56,
    });
    expect(get.mock.calls[2][0].searchParams.get('beg')).toBe('20261203');
    expect(daily.save.mock.calls[1][2][0]).toMatchObject({ date: '2026-12-04', open: 9 });
  });
  it('读写缓存失败时可以保留当天获取的完整有效价格', async () => {
    daily.read.mockRejectedValue(new Error('read'));
    daily.save.mockRejectedValue(new Error('write'));
    get.mockResolvedValueOnce(
      success(['2026-12-04,10,11', '2026-12-07,11,12', '2026-12-08,12,13']),
    );
    expect(await run()).toMatchObject({ source: 'eastmoney', returnPercent: 30 });
  });
  it('日线 403 与 429 遵循上游退避时间，独立恢复', async () => {
    get.mockImplementation(async (url: URL) => {
      if (url.hostname === 'web.ifzq.gtimg.cn') throw new Error('网络异常');
      return new Response(
        '',
        url.hostname === 'push2his.eastmoney.com'
          ? { status: 429, headers: { 'Retry-After': '120' } }
          : { status: 403 },
      );
    });
    await run();
    expect(get).toHaveBeenCalledTimes(3);
    jest.advanceTimersByTime(61000);
    await run('other');
    expect(get).toHaveBeenCalledTimes(4);
    expect(get.mock.calls[3][0].hostname).toBe('web.ifzq.gtimg.cn');
    jest.advanceTimersByTime(60000);
    await run('retry');
    expect(get.mock.calls.slice(4).map(([url]) => url.hostname)).toEqual([
      'push2his.eastmoney.com',
      'web.ifzq.gtimg.cn',
    ]);
  });
});
