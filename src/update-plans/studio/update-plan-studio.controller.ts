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
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UpdatePlansAdminGuard } from '../guards/update-plans-admin.guard';
import { QueryStudioDto, SaveStudioDto, UndoTurnDto } from '../dto/update-plan-studio.dto';
import { UpdatePlanStudioExceptionFilter } from './studio-errors';
import { UpdatePlanStudioService } from './update-plan-studio.service';

@ApiTags('更新计划')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, UpdatePlansAdminGuard)
@UseFilters(UpdatePlanStudioExceptionFilter)
@Controller('admin/update-plans')
export class UpdatePlanStudioController {
  constructor(private readonly studioService: UpdatePlanStudioService) {}

  @Get(':id/studio')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '读取计划工作区与对话历史' })
  @ApiResponse({ status: 200, description: '工作区状态与消息分页' })
  getStudio(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: QueryStudioDto,
  ) {
    return this.studioService.getStudio(user.id, id, query);
  }

  @Post(':id/studio/save')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '保存草稿、处理待定建议或同步计划字段' })
  @ApiResponse({ status: 200, description: '最新工作区状态' })
  saveStudio(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveStudioDto,
  ) {
    return this.studioService.saveStudio(user.id, id, dto);
  }

  @Get(':id/turns/:clientRequestId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '按请求号查询对话轮次状态与消息' })
  @ApiResponse({ status: 200, description: '轮次已终态' })
  @ApiResponse({ status: 202, description: '轮次仍在处理中' })
  async getTurn(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('clientRequestId', ParseUUIDPipe) clientRequestId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.studioService.getTurn(user.id, id, clientRequestId);
    res.status(result.status === 'running' ? HttpStatus.ACCEPTED : HttpStatus.OK);
    return result;
  }

  @Post(':id/turns/undo')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '撤回最后一轮成功对话并恢复前态' })
  @ApiResponse({ status: 200, description: '恢复后的工作区状态' })
  undoTurn(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UndoTurnDto,
  ) {
    return this.studioService.undoTurn(user.id, id, dto);
  }
}
