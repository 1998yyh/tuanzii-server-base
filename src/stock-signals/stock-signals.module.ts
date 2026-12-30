import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { StockMarketModule } from '../stock-market/stock-market.module';
import { DailyCacheState, WatchlistDaily } from './entities/watchlist-daily.entity';
import { WatchlistDailyJobs } from './watchlist-daily.jobs';
import { WatchlistDailyStore } from './watchlist-daily.store';
import { StockSignalScanRun } from './entities/scan-run.entity';
import { StockSignal } from './entities/stock-signal.entity';
import { StockWatchlist } from './entities/watchlist.entity';
import { StockSignalsController } from './stock-signals.controller';
import { StockSignalsService } from './stock-signals.service';
import { SinaScannerService } from './sina-scanner.service';
import { WatchlistController } from './watchlist.controller';
import { WatchlistService } from './watchlist.service';
import { WatchlistCronService } from './watchlist-cron.service';
import { StockSectorsController } from './stock-sectors.controller';
import { StockSectorsService } from './stock-sectors.service';
import { StockPerformanceController } from './stock-performance.controller';
import { StockPerformanceService } from './stock-performance.service';
import { StockScanRetentionService } from './stock-scan-retention.service';
import { StockStatusController } from './stock-status.controller';
import { StockStatusService } from './stock-status.service';

@Module({
  imports: [
    StockMarketModule,
    TypeOrmModule.forFeature([
      StockSignalScanRun,
      StockSignal,
      StockWatchlist,
      DailyCacheState,
      WatchlistDaily,
    ]),
  ],
  controllers: [
    StockSignalsController,
    WatchlistController,
    StockSectorsController,
    StockPerformanceController,
    StockStatusController,
  ],
  providers: [
    StockSignalsService,
    SinaScannerService,
    WatchlistService,
    WatchlistCronService,
    WatchlistDailyStore,
    WatchlistDailyJobs,
    StockSectorsService,
    StockPerformanceService,
    StockScanRetentionService,
    StockStatusService,
  ],
})
export class StockSignalsModule {}
