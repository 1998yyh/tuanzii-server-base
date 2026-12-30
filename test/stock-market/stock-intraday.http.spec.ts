import {
  type ExecutionContext,
  type INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from 'src/common/guards/jwt-auth.guard';
import { StockMarketModule } from 'src/stock-market/stock-market.module';
import { StockIntradayService } from 'src/stock-market/stock-intraday.service';

describe('分时行情 HTTP 契约', () => {
  let app: INestApplication;
  let url: string;
  const get = jest.fn((code: string, interval: number) => ({ code, interval }));

  beforeAll(async () => {
    const module = await Test.createTestingModule({ imports: [StockMarketModule] })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          if (!context.switchToHttp().getRequest().headers.authorization)
            throw new UnauthorizedException();
          return true;
        },
      })
      .overrideProvider(StockIntradayService)
      .useValue({ get })
      .compile();
    app = module.createNestApplication();
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }),
    );
    await app.listen(0, '127.0.0.1');
    url = (await app.getUrl()) + '/api/stock-market/intraday?';
  });

  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    get.mockClear();
  });

  it('继承行情模块登录鉴权', async () => {
    expect((await fetch(url + 'code=600519')).status).toBe(401);
    expect(get).not.toHaveBeenCalled();
  });

  it.each(['', '&interval=5', '&interval=10', '&interval=30'])(
    '接收合法间隔 %s，默认十秒',
    async (suffix) => {
      const result = await fetch(url + 'code=000001' + suffix, {
        headers: { Authorization: 'test' },
      });
      expect(result.status).toBe(200);
      expect(result.headers.get('cache-control')).toBe('private, no-store');
      expect(get).toHaveBeenCalledWith('000001', suffix ? Number(suffix.split('=')[1]) : 10);
    },
  );

  it.each([
    '',
    'code=999999',
    'code=60051',
    'code=sh600519',
    'code=600519&interval=1',
    'code=600519&interval=',
    'code=600519&interval=10&interval=5',
    'code=600519&url=unexpected',
  ])('拒绝无效查询 %s', async (query) => {
    const result = await fetch(url + query, { headers: { Authorization: 'test' } });
    expect(result.status).toBe(400);
    expect(get).not.toHaveBeenCalled();
  });
});
