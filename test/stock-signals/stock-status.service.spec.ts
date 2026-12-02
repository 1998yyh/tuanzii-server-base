import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SinaScannerService } from 'src/stock-signals/sina-scanner.service';
import {
  analyzeStockSignalInterval,
  diffCalendarDays,
  normalizeStockName,
  StockStatusService,
} from 'src/stock-signals/stock-status.service';

describe('单股信号区间分析与搜索服务', () => {
  const moutai = { code: '600519', market: 'sh' as const, name: '贵州茅台' };
  const spdb = { code: '600000', market: 'sh' as const, name: '浦发银行' };

  describe('analyzeStockSignalInterval 纯逻辑', () => {
    it('最新为 B（1）时判定处于 B 区间、尚未出现 S，准确计算持续自然日与最近历史', () => {
      const status = analyzeStockSignalInterval(
        moutai,
        {
          '2026-08-17': '0',
          '2026-09-04': '1',
          '2026-09-09': '0',
          '2026-10-12': '1',
        },
        '2026-12-01',
        '2026-12-01T11:00:00.000Z',
      );
      expect(status.interval).toBe('B');
      expect(status.currentSignal).toBe('B');
      expect(status.currentSignalValue).toBe('1');
      expect(status.currentSignalDate).toBe('2026-10-12');
      expect(status.daysInInterval).toBe(50);
      expect(status.latestBDate).toBe('2026-10-12');
      expect(status.latestSDate).toBe('2026-09-09');
      expect(status.previousEvent).toEqual({ date: '2026-09-09', value: '0', signal: 'S' });
      expect(status.previousCycleDays).toBe(33);
      expect(status.firstEventDate).toBe('2026-08-17');
      expect(status.totalEvents).toBe(4);
      expect(status.recentEvents).toEqual([
        { date: '2026-10-12', value: '1', signal: 'B', spanDays: 33 },
        { date: '2026-09-09', value: '0', signal: 'S', spanDays: 5 },
        { date: '2026-09-04', value: '1', signal: 'B', spanDays: 18 },
        { date: '2026-08-17', value: '0', signal: 'S', spanDays: null },
      ]);
    });

    it('最新为 S（0）时判定处于 S 区间，准确计算已 S 天数与上一轮 B→S 跨度', () => {
      const status = analyzeStockSignalInterval(
        spdb,
        {
          '2026-09-16': '0',
          '2026-09-30': '1',
          '2026-11-30': '0',
        },
        '2026-12-01',
        '2026-12-01T11:00:00.000Z',
      );
      expect(status.interval).toBe('S');
      expect(status.currentSignal).toBe('S');
      expect(status.currentSignalDate).toBe('2026-11-30');
      expect(status.daysInInterval).toBe(1);
      expect(status.latestBDate).toBe('2026-09-30');
      expect(status.latestSDate).toBe('2026-11-30');
      expect(status.previousEvent).toEqual({ date: '2026-09-30', value: '1', signal: 'B' });
      expect(status.previousCycleDays).toBe(61);
    });

    it('当日触发信号时 daysInInterval 为 0', () => {
      const status = analyzeStockSignalInterval(
        spdb,
        { '2026-11-20': '1', '2026-12-01': '0' },
        '2026-12-01',
        '2026-12-01T11:00:00.000Z',
      );
      expect(status.interval).toBe('S');
      expect(status.daysInInterval).toBe(0);
    });

    it('最新为特殊信号值 2 时如实返回 OTHER，不伪装成 B 或 S，并保留最近 B/S 日期', () => {
      const status = analyzeStockSignalInterval(
        moutai,
        {
          '2026-04-22': '1',
          '2026-05-20': '0',
          '2026-07-22': '2',
        },
        '2026-07-25',
        '2026-07-25T08:00:00.000Z',
      );
      expect(status.interval).toBe('OTHER');
      expect(status.currentSignal).toBe('OTHER');
      expect(status.currentSignalValue).toBe('2');
      expect(status.currentSignalDate).toBe('2026-07-22');
      expect(status.daysInInterval).toBe(3);
      expect(status.latestBDate).toBe('2026-04-22');
      expect(status.latestSDate).toBe('2026-05-20');
    });

    it('过滤晚于 asOfDate 的未来信号；无可用历史时返回 NONE；recentEvents 最多 20 条', () => {
      const onlyFuture = analyzeStockSignalInterval(
        moutai,
        { '2026-12-02': '1' },
        '2026-12-01',
        '2026-12-01T08:00:00.000Z',
      );
      expect(onlyFuture.interval).toBe('NONE');
      expect(onlyFuture.currentSignalDate).toBeNull();
      expect(onlyFuture.daysInInterval).toBeNull();
      expect(onlyFuture.recentEvents).toEqual([]);

      const many: Record<string, string> = {};
      for (let i = 1; i <= 25; i++) {
        many[`2026-01-${String(i).padStart(2, '0')}`] = i % 2 === 1 ? '1' : '0';
      }
      const capped = analyzeStockSignalInterval(
        moutai,
        many,
        '2026-01-31',
        '2026-01-31T08:00:00.000Z',
      );
      expect(capped.totalEvents).toBe(25);
      expect(capped.firstEventDate).toBe('2026-01-01');
      expect(capped.recentEvents).toHaveLength(20);
      expect(capped.recentEvents[0].date).toBe('2026-01-25');
      expect(capped.recentEvents.at(-1)?.date).toBe('2026-01-06');
    });

    it('工具函数处理跨闰年自然日差值与除权除息前缀', () => {
      expect(diffCalendarDays('2024-02-28', '2024-03-01')).toBe(2);
      expect(diffCalendarDays('2025-02-28', '2025-03-01')).toBe(1);
      expect(normalizeStockName('XD上港集')).toBe('上港集');
      expect(normalizeStockName(' xr 测试 ')).toBe('测试');
    });
  });

  describe('StockStatusService 搜索、解析、缓存与异常', () => {
    let fetchHistory: jest.Mock;
    let service: StockStatusService;

    beforeEach(() => {
      fetchHistory = jest.fn();
      service = new StockStatusService({ fetchHistory } as unknown as SinaScannerService);
    });

    it('搜索按代码精确、名称精确、前缀、包含排序，并支持 sh/sz 前缀与 XD 股票名', () => {
      const byCode = service.search('sh600519', 5);
      expect(byCode.items[0]).toMatchObject({ code: '600519', market: 'sh', name: '贵州茅台' });

      const byName = service.search('茅台', 5);
      expect(byName.items.some((item) => item.code === '600519')).toBe(true);

      const byStrippedXd = service.search('上港集', 5);
      expect(byStrippedXd.items.some((item) => item.code === '600018')).toBe(true);

      const limited = service.search('银行', 3);
      expect(limited.items).toHaveLength(3);
    });

    it('resolveStock 支持 6 位主板代码、带前缀代码、精确/唯一模糊名称，并拒绝非主板/歧义/未知股票', () => {
      expect(service.resolveStock('600519')).toMatchObject({ code: '600519', name: '贵州茅台' });
      expect(service.resolveStock('SH600519')).toMatchObject({ code: '600519', market: 'sh' });
      expect(service.resolveStock('贵州茅台')).toMatchObject({ code: '600519', name: '贵州茅台' });
      expect(service.resolveStock('茅台')).toMatchObject({ code: '600519', name: '贵州茅台' });
      // 未在静态清单中的合法沪深主板代码允许直接查询新浪
      expect(service.resolveStock('605999')).toEqual({ code: '605999', market: 'sh', name: '' });

      expect(() => service.resolveStock('300750')).toThrow(BadRequestException);
      expect(() => service.resolveStock('688981')).toThrow(BadRequestException);
      expect(() => service.resolveStock('sz600519')).toThrow(BadRequestException);
      expect(() => service.resolveStock('6005')).toThrow(BadRequestException);
      expect(() => service.resolveStock('银行')).toThrow(BadRequestException);
      expect(() => service.resolveStock('不存在的股票名称XYZ')).toThrow(NotFoundException);
    });

    it('复用 60 秒内存缓存、合并并发请求、支持强制刷新与跨日自动失效', async () => {
      fetchHistory.mockResolvedValue({
        item: moutai,
        signals: { '2026-09-09': '0', '2026-10-12': '1' },
      });
      const dayOne = new Date('2026-12-01T04:00:00Z');
      const [first, second] = await Promise.all([
        service.getStatus('600519', false, dayOne),
        service.getStatus('贵州茅台', false, dayOne),
      ]);
      expect(fetchHistory).toHaveBeenCalledTimes(1);
      expect(first.interval).toBe('B');
      expect(second.daysInInterval).toBe(50);

      // 命中缓存
      await service.getStatus('600519', false, dayOne);
      expect(fetchHistory).toHaveBeenCalledTimes(1);

      // refresh=true 重新抓取
      fetchHistory.mockResolvedValueOnce({
        item: moutai,
        signals: { '2026-10-12': '1', '2026-12-01': '0' },
      });
      const refreshed = await service.getStatus('600519', true, dayOne);
      expect(fetchHistory).toHaveBeenCalledTimes(2);
      expect(refreshed.interval).toBe('S');
      expect(refreshed.daysInInterval).toBe(0);

      // 次日上海日期不复用前一天缓存
      fetchHistory.mockResolvedValueOnce({
        item: moutai,
        signals: { '2026-10-12': '1', '2026-12-01': '0' },
      });
      const dayTwo = new Date('2026-12-02T04:00:00Z');
      const nextDay = await service.getStatus('600519', false, dayTwo);
      expect(fetchHistory).toHaveBeenCalledTimes(3);
      expect(nextDay.daysInInterval).toBe(1);
    });

    it('新浪取数失败时抛出 503 ServiceUnavailableException', async () => {
      fetchHistory.mockRejectedValueOnce(new Error('HTTP 503'));
      await expect(service.getStatus('600519')).rejects.toThrow(ServiceUnavailableException);
    });
  });
});
