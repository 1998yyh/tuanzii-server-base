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
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { UpdatePlansAdminGuard } from '../guards/update-plans-admin.guard';
import { UpdatePlanStudioExceptionFilter } from '../studio/studio-errors';
import {
  AddGitHubRepositoryDto,
  ClearGitHubTokenDto,
  LinkPlanIssueDto,
  LookupIssuesDto,
  PublishPlanIssueDto,
  QueryGitHubPageDto,
  RefreshIssuesDto,
  RemoveGitHubRepositoryDto,
  ResolvePublicationDto,
  SaveGitHubTokenDto,
  SaveProjectsAndDefaultsDto,
  UnlinkPlanIssueDto,
} from './dto/update-plan-github.dto';
import { UpdatePlanGitHubService } from './update-plan-github.service';

@ApiTags('更新计划')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, UpdatePlansAdminGuard)
@UseFilters(UpdatePlanStudioExceptionFilter)
@Controller('admin/update-plan-github')
export class UpdatePlanGitHubController {
  constructor(private readonly githubService: UpdatePlanGitHubService) {}

  @Get('settings')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '读取当前账号 GitHub Token 状态、仓库与自定义项目枚举' })
  getSettings(@CurrentUser() user: { id: string }) {
    return this.githubService.getSettings(user.id);
  }

  @Post('token')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '校验并加密绑定当前账号的 GitHub Token' })
  saveToken(@CurrentUser() user: { id: string }, @Body() dto: SaveGitHubTokenDto) {
    return this.githubService.saveToken(user.id, dto);
  }

  @Post('token/clear')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '清除当前账号已绑定的 GitHub Token（保留自定义项目）' })
  clearToken(@CurrentUser() user: { id: string }, @Body() dto: ClearGitHubTokenDto) {
    return this.githubService.clearToken(user.id, dto);
  }

  @Get('repositories')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '分页列出当前令牌可访问的 GitHub 仓库，不自动关联' })
  listRepositories(@CurrentUser() user: { id: string }, @Query() query: QueryGitHubPageDto) {
    return this.githubService.listRepositories(user.id, query.page ?? 1);
  }

  @Post('repositories')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '实时校验并添加 GitHub 仓库' })
  addRepository(@CurrentUser() user: { id: string }, @Body() dto: AddGitHubRepositoryDto) {
    return this.githubService.addRepository(user.id, dto);
  }

  @Post('repositories/:repositoryId/remove')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '移除已添加的仓库，并清理默认映射与未绑定草稿引用' })
  removeRepository(
    @CurrentUser() user: { id: string },
    @Param('repositoryId') repositoryId: string,
    @Body() dto: RemoveGitHubRepositoryDto,
  ) {
    return this.githubService.removeRepository(user.id, repositoryId, dto);
  }

  @Post('defaults')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '原子保存自定义项目枚举及默认仓库映射' })
  saveProjectsAndDefaults(
    @CurrentUser() user: { id: string },
    @Body() dto: SaveProjectsAndDefaultsDto,
  ) {
    return this.githubService.saveProjectsAndDefaults(user.id, dto);
  }

  @Get('repositories/:repositoryId/labels')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '分页拉取目标仓库已有标签' })
  getRepositoryLabels(
    @CurrentUser() user: { id: string },
    @Param('repositoryId') repositoryId: string,
    @Query() query: QueryGitHubPageDto,
  ) {
    return this.githubService.getRepositoryLabels(user.id, repositoryId, query.page ?? 1);
  }

  @Post('repositories/:repositoryId/lookup')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '按编号、链接或标题查找 Issue' })
  lookupIssues(
    @CurrentUser() user: { id: string },
    @Param('repositoryId') repositoryId: string,
    @Body() dto: LookupIssuesDto,
  ) {
    return this.githubService.lookupIssues(user.id, repositoryId, dto);
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '按绑定 ID 批量刷新远端 Issue 摘要（ETag）' })
  refreshSummaries(@CurrentUser() user: { id: string }, @Body() dto: RefreshIssuesDto) {
    return this.githubService.refreshSummaries(user.id, dto);
  }
}

@ApiTags('更新计划')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, UpdatePlansAdminGuard)
@UseFilters(UpdatePlanStudioExceptionFilter)
@Controller('admin/update-plans')
export class UpdatePlanIssueController {
  constructor(private readonly githubService: UpdatePlanGitHubService) {}

  @Get(':id/issue')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '读取当前关联 Issue 的远端详情与正文' })
  getLinkedIssue(@CurrentUser() user: { id: string }, @Param('id', ParseUUIDPipe) id: string) {
    return this.githubService.getLinkedIssue(user.id, id);
  }

  @Post(':id/issue/link')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '核实已有 Issue 后建立本地关联' })
  linkIssue(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: LinkPlanIssueDto,
  ) {
    return this.githubService.linkIssue(user.id, id, dto);
  }

  @Post(':id/issue/unlink')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '解除当前 Issue 关联并保留对话和草稿' })
  unlinkIssue(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UnlinkPlanIssueDto,
  ) {
    return this.githubService.unlinkIssue(user.id, id, dto);
  }

  @Post(':id/publications')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '人工确认后创建并关联 GitHub Issue' })
  async publishIssue(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PublishPlanIssueDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { statusCode, result } = await this.githubService.publishIssue(user.id, id, dto);
    res.status(statusCode);
    return result;
  }

  @Get(':id/publications/:clientRequestId')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '按请求号查询创建结果' })
  async getPublication(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('clientRequestId', ParseUUIDPipe) clientRequestId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { statusCode, result } = await this.githubService.getPublication(
      user.id,
      id,
      clientRequestId,
    );
    res.status(statusCode);
    return result;
  }

  @Post(':id/publications/:clientRequestId/resolve')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: '核对绑定已有 Issue 或确认风险后解除占用' })
  resolvePublication(
    @CurrentUser() user: { id: string },
    @Param('id', ParseUUIDPipe) id: string,
    @Param('clientRequestId', ParseUUIDPipe) clientRequestId: string,
    @Body() dto: ResolvePublicationDto,
  ) {
    return this.githubService.resolvePublication(user.id, id, clientRequestId, dto);
  }
}
