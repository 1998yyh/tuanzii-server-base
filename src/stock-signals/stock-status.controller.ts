import { Controller, Get, Query } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { QueryStocksDto } from './dto/query-stocks.dto';
import { QueryStockStatusDto } from './dto/query-stock-status.dto';
import { StockStatusService } from './stock-status.service';

@ApiTags('Stock Signals')
@Controller('stock-signals')
export class StockStatusController {
  constructor(private readonly stockStatus: StockStatusService) {}

  @Get('stocks')
  @ApiOperation({ summary: '按名称或代码搜索沪深主板股票清单（公开只读）' })
  @ApiResponse({ status: 200, description: '返回排序后的候选股票列表' })
  @ApiResponse({ status: 400, description: '搜索词为空、超长或 limit 非法' })
  search(@Query() query: QueryStocksDto) {
    return this.stockStatus.search(query.q, query.limit);
  }

  @Get('status')
  @ApiOperation({
    summary: '查询单只股票当前所处的 B/S 信号区间、持续自然日数与近期历史（公开只读）',
  })
  @ApiResponse({ status: 200, description: '返回当前区间状态、持续天数和最近信号记录' })
  @ApiResponse({ status: 400, description: '代码非法、非主板股票或名称匹配多只股票' })
  @ApiResponse({ status: 404, description: '未找到匹配的沪深主板股票' })
  @ApiResponse({ status: 503, description: '新浪信号数据源暂不可用' })
  getStatus(@Query() query: QueryStockStatusDto) {
    return this.stockStatus.getStatus(query.query, query.refresh ?? false);
  }
}
