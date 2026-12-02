import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { StockStatusController } from 'src/stock-signals/stock-status.controller';
import { StockStatusService } from 'src/stock-signals/stock-status.service';

describe('单股信号区间与股票搜索 HTTP 契约', () => {
  let app: INestApplication;
  let base: string;
  const search = jest.fn().mockReturnValue({
    items: [{ code: '600519', market: 'sh', name: '贵州茅台' }],
  });
  const getStatus = jest.fn().mockResolvedValue({
    stock: { code: '600519', market: 'sh', name: '贵州茅台' },
    asOfDate: '2026-12-01',
    interval: 'B',
    currentSignal: 'B',
    currentSignalValue: '1',
    currentSignalDate: '2026-10-12',
    daysInInterval: 50,
    latestBDate: '2026-10-12',
    latestSDate: '2026-09-09',
    previousEvent: { date: '2026-09-09', value: '0', signal: 'S' },
    previousCycleDays: 33,
    firstEventDate: '2023-06-13',
    totalEvents: 40,
    recentEvents: [],
    source: 'sina',
    fetchedAt: '2026-12-01T11:00:00.000Z',
  });

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [StockStatusController],
      providers: [{ provide: StockStatusService, useValue: { search, getStatus } }],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.listen(0, '127.0.0.1');
    base = await app.getUrl();
  });

  beforeEach(() => {
    search.mockClear();
    getStatus.mockClear();
  });

  afterAll(async () => app.close());

  it('GET /api/stock-signals/stocks 公开可查并传递裁剪后的 q 与 limit', async () => {
    const res = await fetch(
      `${base}/api/stock-signals/stocks?q=${encodeURIComponent('  茅台  ')}&limit=8`,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      items: [{ code: '600519', market: 'sh', name: '贵州茅台' }],
    });
    expect(search).toHaveBeenCalledWith('茅台', 8);
  });

  it('GET /api/stock-signals/status 公开可查并解析 refresh 布尔值', async () => {
    const res = await fetch(`${base}/api/stock-signals/status?query=600519&refresh=true`);
    expect(res.status).toBe(200);
    expect((await res.json()).interval).toBe('B');
    expect(getStatus).toHaveBeenCalledWith('600519', true);

    const defaultRefresh = await fetch(
      `${base}/api/stock-signals/status?query=${encodeURIComponent('贵州茅台')}`,
    );
    expect(defaultRefresh.status).toBe(200);
    expect(getStatus).toHaveBeenCalledWith('贵州茅台', false);
  });

  it.each([
    '/api/stock-signals/stocks',
    '/api/stock-signals/stocks?q=%20%20',
    '/api/stock-signals/stocks?q=600519&limit=0',
    '/api/stock-signals/stocks?q=600519&limit=50',
    '/api/stock-signals/stocks?q=600519&extra=1',
    '/api/stock-signals/status',
    '/api/stock-signals/status?query=%20',
    '/api/stock-signals/status?query=600519&refresh=maybe',
    '/api/stock-signals/status?query=600519&unknown=1',
  ])('非法参数返回 400：%s', async (path) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(400);
  });
});
