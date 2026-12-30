import { Test } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StockMarketModule } from 'src/stock-market/stock-market.module';
import { StockIntradayService } from 'src/stock-market/stock-intraday.service';
import { StockSignalsModule } from 'src/stock-signals/stock-signals.module';
import { WatchlistDailyJobs } from 'src/stock-signals/watchlist-daily.jobs';
import { WatchlistDailyStore } from 'src/stock-signals/watchlist-daily.store';

it('观察池收盘任务与分时查询共享同一行情实例和出站限额', async () => {
  const mod = await Test.createTestingModule({
    imports: [
      TypeOrmModule.forRoot({
        type: 'mysql',
        manualInitialization: true,
        synchronize: false,
        autoLoadEntities: true,
      }),
      StockMarketModule,
      StockSignalsModule,
    ],
  }).compile();
  try {
    expect(mod.get(WatchlistDailyStore)).toBeInstanceOf(WatchlistDailyStore);
    expect(mod.get(WatchlistDailyJobs)['intraday']).toBe(mod.get(StockIntradayService));
  } finally {
    await mod.close();
  }
});
