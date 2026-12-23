import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { UpdatePlansAdminGuard } from './guards/update-plans-admin.guard';
import { UpdatePlansService } from './update-plans.service';
import {
  CreateUpdatePlanDto,
  QueryUpdatePlansBoardDto,
  QueryUpdatePlansDto,
  UpdateUpdatePlanDto,
} from './dto/update-plans.dto';

@ApiTags('更新计划')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, UpdatePlansAdminGuard)
@Controller('admin/update-plans')
export class UpdatePlansController {
  constructor(private readonly updatePlansService: UpdatePlansService) {}

  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '查询更新计划清单或加载看板某列下一页' })
  @ApiResponse({ status: 200, description: '清单结果' })
  list(@CurrentUser() user: { id: string }, @Query() query: QueryUpdatePlansDto) {
    return this.updatePlansService.list(user.id, query);
  }

  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '创建更新计划（支持 clientRequestId 幂等重放）' })
  @ApiResponse({ status: 201, description: '创建成功' })
  @ApiResponse({ status: 200, description: '同请求号同内容安全重放' })
  @ApiResponse({ status: 409, description: '同请求号但内容不同' })
  async create(
    @CurrentUser() user: { id: string },
    @Body() dto: CreateUpdatePlanDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.updatePlansService.create(user.id, dto);
    res.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return result.plan;
  }

  @Get('board')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '按状态分列加载看板首屏' })
  @ApiResponse({ status: 200, description: '看板分列数据' })
  board(@CurrentUser() user: { id: string }, @Query() query: QueryUpdatePlansBoardDto) {
    return this.updatePlansService.getBoard(user.id, query);
  }

  @Get(':id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '查询更新计划详情' })
  @ApiResponse({ status: 200, description: '计划详情' })
  @ApiResponse({ status: 404, description: '记录不存在或不属于当前账号' })
  findOne(@CurrentUser() user: { id: string }, @Param('id', ParseUUIDPipe) id: string) {
    return this.updatePlansService.findOne(user.id, id);
  }

  @Post(':id/update')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '编辑、变更状态、归档或恢复更新计划' })
  @ApiResponse({ status: 200, description: '更新成功' })
  @ApiResponse({ status: 404, description: '记录不存在或不属于当前账号' })
  @ApiResponse({ status: 409, description: '修订号冲突' })
  update(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUpdatePlanDto,
  ) {
    return this.updatePlansService.update(user.id, id, dto);
  }
}
