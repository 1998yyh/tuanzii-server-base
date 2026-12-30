import {
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
  type ExecutionContext,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { In } from 'typeorm';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { WatchlistController } from 'src/stock-signals/watchlist.controller';
import { WatchlistService } from 'src/stock-signals/watchlist.service';
import { WatchlistDailyStore } from 'src/stock-signals/watchlist-daily.store';
import { StockPerformanceService } from 'src/stock-signals/stock-performance.service';
import { StockSignalsService } from 'src/stock-signals/stock-signals.service';
import { StockSignal } from 'src/stock-signals/entities/stock-signal.entity';
import { StockWatchlist } from 'src/stock-signals/entities/watchlist.entity';

describe('观察池涨幅 HTTP 与归属条件', () => {
  let app: INestApplication, url: string;
  const own = '11111111-1111-4111-8111-111111111111',
    other = '22222222-2222-4222-8222-222222222222';
  const row = { id: own, code: '600519' };
  const findBy = jest.fn().mockResolvedValue([row]);
  const getWatchlistReturns = jest.fn(async (items) => ({ items }));
  const invalidateWatchlist = jest.fn();
  const remove = jest.fn();
  const findOne = jest.fn();
  const changeMembership = jest.fn((_codes, change) => change({ remove }));
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [WatchlistController],
      providers: [
        WatchlistService,
        { provide: WatchlistDailyStore, useValue: { changeMembership } },
        { provide: getRepositoryToken(StockWatchlist), useValue: { findBy, findOne } },
        { provide: getRepositoryToken(StockSignal), useValue: {} },
        { provide: StockSignalsService, useValue: {} },
        {
          provide: StockPerformanceService,
          useValue: { getWatchlistReturns, invalidateWatchlist },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(ctx: ExecutionContext) {
          const req = ctx.switchToHttp().getRequest();
          if (req.headers.authorization !== 'Bearer test-user') throw new UnauthorizedException();
          req.user = { id: 'user-a' };
          return true;
        },
      })
      .compile();
    app = mod.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.listen(0, '127.0.0.1');
    url = (await app.getUrl()) + '/api/stock-watchlist/returns';
  });
  afterAll(async () => app.close());
  beforeEach(() => jest.clearAllMocks());
  const get = (query: string) =>
    fetch(url + query, { headers: { Authorization: 'Bearer test-user' } });
  it('删除仅在确认本人持有且成功移出后清除对应条目的缓存', async () => {
    const del = (id: string) =>
      fetch(url.replace(/returns$/, id), {
        method: 'DELETE',
        headers: { Authorization: 'Bearer test-user' },
      });
    findOne
      .mockResolvedValueOnce({ ...row, id: other, userId: 'user-b' })
      .mockResolvedValueOnce({ ...row, userId: 'user-a' });
    expect((await del(other)).status).toBe(404);
    expect(changeMembership).not.toHaveBeenCalled();
    expect(invalidateWatchlist).not.toHaveBeenCalled();
    expect((await del(own)).status).toBe(204);
    expect(changeMembership).toHaveBeenCalledWith([row.code], expect.any(Function));
    expect(remove).toHaveBeenCalledTimes(1);
    expect(invalidateWatchlist).toHaveBeenCalledWith(own);
  });
  it('未登录请求不查询条目和行情', async () => {
    expect((await fetch(url + '?ids=' + own)).status).toBe(401);
    expect(findBy).not.toHaveBeenCalled();
    expect(getWatchlistReturns).not.toHaveBeenCalled();
  });
  it('按登录用户和请求 ID 一起查库，只对命中的条目计算', async () => {
    const response = await get('?ids=' + own + ',' + other);
    expect(response.status).toBe(200);
    expect(findBy).toHaveBeenCalledWith({ userId: 'user-a', id: In([own, other]) });
    expect(getWatchlistReturns).toHaveBeenCalledWith([row]);
    expect(await response.json()).toEqual({ items: [row] });
  });
  it.each([
    '',
    '?ids=',
    '?ids=x',
    '?ids=' + own + '&userId=user-b',
    '?ids=' + Array(51).fill(own).join(','),
  ])('非法查询返回 400：%s', async (query) => {
    expect((await get(query)).status).toBe(400);
    expect(findBy).not.toHaveBeenCalled();
  });
});
