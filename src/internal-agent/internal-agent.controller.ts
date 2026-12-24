import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { AgentRuntimeControlService } from '../common/runtime/agent-runtime-control.service';
import { ResearchEvidenceService } from '../stock-research/research-evidence.service';
import { validateContext } from '../stock-research/research-context';
import { UserRole } from '../users/users.entity';
import { FinishTurnDto, SubmitTurnDto } from '../update-plans/dto/update-plan-studio.dto';
import {
  StudioHttpException,
  UpdatePlanStudioExceptionFilter,
} from '../update-plans/studio/studio-errors';
import { UpdatePlanStudioService } from '../update-plans/studio/update-plan-studio.service';
import {
  InternalAgentAuthGuard,
  InternalAgentRequest,
  RequireServiceScope,
} from './guards/internal-agent-auth.guard';
import { InternalIdentityService } from './internal-identity.service';
import { InternalChannelsService } from './internal-channels.service';
import { InternalToolsService } from './internal-tools.service';
import { BusinessToolHandlersService } from './business-tool-handlers.service';
import {
  ChannelsMetadataDto,
  CheckSessionDto,
  InvokeToolDto,
  QueryRolesDto,
  ReleaseChannelRefDto,
  ResearchEvidenceDto,
  ReserveChannelRefDto,
  ResolveChatChannelDto,
  UpdateChannelRefMetadataDto,
  UpdateMaintenanceFlagsDto,
  ValidateChatChannelDto,
  VerifySessionDto,
} from './dto/internal-agent.dto';

/**
 * Agent → Base 私网内部服务接口（前缀 /api/internal/agent/v1）。
 * 仅允许持有合法短期 RS256 服务 JWT 的 Agent 服务经私网调用；公网 Nginx 一律 return 404。
 */
@ApiExcludeController()
@UseGuards(InternalAgentAuthGuard)
@Controller('internal/agent/v1')
export class InternalAgentController {
  constructor(
    private readonly identityService: InternalIdentityService,
    private readonly channelsService: InternalChannelsService,
    private readonly toolsService: InternalToolsService,
    private readonly businessHandlers: BusinessToolHandlersService,
    private readonly researchEvidence: ResearchEvidenceService,
    private readonly runtimeControl: AgentRuntimeControlService,
    private readonly updatePlanStudio: UpdatePlanStudioService,
  ) {}

  // ── 身份与双模式会话验证（ADR-010）────────────────────────────

  @Post('identity/verify-session')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('identity:verify')
  verifySession(@Body() dto: VerifySessionDto) {
    return this.identityService.verifySession(dto);
  }

  @Post('identity/check-session')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('identity:verify')
  checkSession(@Body() dto: CheckSessionDto) {
    return this.identityService.checkSession(dto);
  }

  @Get('identity/actor')
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('identity:read')
  getActor(@Req() req: InternalAgentRequest) {
    return this.identityService.getActor(req.serviceActor!);
  }

  @Post('identity/roles')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('identity:roles')
  getRoles(@Body() dto: QueryRolesDto) {
    return this.identityService.getRoles(dto.ids);
  }

  @Get('identity/seed-admin')
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('identity:seed')
  getSeedAdmin() {
    return this.identityService.getSeedAdmin();
  }

  // ── AI 渠道与版本化引用保护（ADR-012）──────────────────────────

  @Post('channels/metadata')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('channels:read')
  getChannelsMetadata(@Req() req: InternalAgentRequest, @Body() dto: ChannelsMetadataDto) {
    return this.channelsService.getMetadata(req.serviceActor!.id, dto.channelIds);
  }

  @Post('channels/validate-chat')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('channels:validate')
  validateChatChannel(@Req() req: InternalAgentRequest, @Body() dto: ValidateChatChannelDto) {
    return this.channelsService.validateChat(req.serviceActor!.id, dto.channelId, dto.modelName);
  }

  @Post('channels/resolve-chat')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('channels:resolve')
  resolveChatChannel(@Req() req: InternalAgentRequest, @Body() dto: ResolveChatChannelDto) {
    return this.channelsService.resolveChat(
      req.serviceActor!.id,
      dto.channelId,
      dto.modelName,
      req.serviceClaims?.agent_id,
      req.serviceClaims?.run_id,
    );
  }

  @Post('channels/references/reserve')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('channels:reference')
  reserveChannelRef(@Req() req: InternalAgentRequest, @Body() dto: ReserveChannelRefDto) {
    return this.channelsService.reserveReference(req.serviceActor!.id, dto);
  }

  @Post('channels/references/release')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('channels:reference')
  releaseChannelRef(@Req() req: InternalAgentRequest, @Body() dto: ReleaseChannelRefDto) {
    return this.channelsService.releaseReference(req.serviceActor!.id, dto);
  }

  @Patch('channels/references/:agentId/metadata')
  @RequireServiceScope('channels:reference')
  updateChannelRefMetadata(
    @Req() req: InternalAgentRequest,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @Body() dto: UpdateChannelRefMetadataDto,
  ) {
    return this.channelsService.updateReferenceMetadata(
      req.serviceActor!.id,
      agentId,
      dto.agentName,
    );
  }

  // ── 业务工具调用与幂等回执（ADR-011）───────────────────────────

  @Post('tools/:name/invoke')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('tools:read', 'tools:write')
  invokeTool(
    @Req() req: InternalAgentRequest,
    @Param('name') name: string,
    @Body() dto: InvokeToolDto,
  ) {
    if (this.businessHandlers.isWriteTool(name) && req.serviceClaims?.scope !== 'tools:write') {
      throw new ForbiddenException(`写/生成工具 ${name} 需要 tools:write 权限`);
    }
    return this.toolsService.invokeTool(name, req.serviceActor!, dto, req.serviceClaims?.agent_id);
  }

  @Get('tool-invocations/:operationId')
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('tools:status')
  getToolInvocation(@Req() req: InternalAgentRequest, @Param('operationId') operationId: string) {
    return this.toolsService.getInvocationStatus(req.serviceActor!, operationId);
  }

  // ── 股票复盘证据（保留观察池与提醒原路由不变）───────────────────

  @Post('research/evidence')
  @HttpCode(HttpStatus.OK)
  @RequireServiceScope('research:evidence')
  snapshotResearchEvidence(@Req() req: InternalAgentRequest, @Body() dto: ResearchEvidenceDto) {
    const context = validateContext(dto.context as never);
    return this.researchEvidence.snapshot(req.serviceActor!.id, context);
  }

  // ── 维护开关热切换与排空状态（ADR-012）────────────────────────

  @Get('maintenance/state')
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('maintenance:control')
  getMaintenanceState() {
    return this.runtimeControl.getStatus();
  }

  @Patch('maintenance/state')
  @Header('Cache-Control', 'no-store')
  @RequireServiceScope('maintenance:control')
  updateMaintenanceState(@Body() dto: UpdateMaintenanceFlagsDto) {
    return this.runtimeControl.updateFlags(dto);
  }

  // ── 更新计划多轮对话工作区（Agent 独占执行权与结算）────────────

  @Post('update-plans/:id/turns/begin')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseFilters(UpdatePlanStudioExceptionFilter)
  @RequireServiceScope('update-plans:turn')
  beginUpdatePlanTurn(
    @Req() req: InternalAgentRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SubmitTurnDto,
  ) {
    const { actorId, runId } = this.assertAdminPlanTurnContext(req);
    return this.updatePlanStudio.beginTurn(actorId, id, runId, dto);
  }

  @Post('update-plans/:id/turns/:turnId/finish')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @UseFilters(UpdatePlanStudioExceptionFilter)
  @RequireServiceScope('update-plans:turn')
  finishUpdatePlanTurn(
    @Req() req: InternalAgentRequest,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('turnId', ParseUUIDPipe) turnId: string,
    @Body() dto: FinishTurnDto,
  ) {
    const { actorId, runId } = this.assertAdminPlanTurnContext(req);
    return this.updatePlanStudio.finishTurn(actorId, id, turnId, runId, dto);
  }

  private assertAdminPlanTurnContext(req: InternalAgentRequest): {
    actorId: string;
    runId: string;
  } {
    const actor = req.serviceActor;
    if (!actor || actor.role !== UserRole.ADMIN) {
      throw new StudioHttpException(
        HttpStatus.FORBIDDEN,
        'FORBIDDEN',
        '仅管理员可操作更新计划对话',
      );
    }
    const runId = req.serviceClaims?.run_id;
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (!runId || !uuidRe.test(runId)) {
      throw new StudioHttpException(
        HttpStatus.UNAUTHORIZED,
        'UNAUTHORIZED',
        '内部服务认证令牌缺少合法的 run_id',
      );
    }
    return { actorId: actor.id, runId };
  }
}
