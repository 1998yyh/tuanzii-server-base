import { Module } from '@nestjs/common';
import { StockMarketController } from './stock-market.controller';
import { StockMarketService } from './stock-market.service';
import { StockIntradayService } from './stock-intraday.service';

@Module({
  controllers: [StockMarketController],
  providers: [StockMarketService, StockIntradayService],
  exports: [StockMarketService, StockIntradayService],
})
export class StockMarketModule {}
