import {
  Body,
  Controller,
  ForbiddenException,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { User, UserRole } from '../users/users.entity';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AgentRuntimeControlService } from '../common/runtime/agent-runtime-control.service';
import { AgentsService } from './agents.service';
import { CreateAgentDto } from './dto/create-agent.dto';
import { UpdateAgentDto } from './dto/update-agent.dto';
import { QueryAgentsDto } from './dto/query-agents.dto';
import { AgentResponseDto } from './dto/agent-response.dto';
import { UpdateAgentMcpServersDto } from './dto/update-agent-mcp-servers.dto';
import { UpdateAgentSkillsDto } from './dto/update-agent-skills.dto';

@ApiTags('Agent')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('agents')
export class AgentsController {
  constructor(
    private readonly agentsService: AgentsService,
    @Optional() private readonly runtimeControl?: AgentRuntimeControlService,
  ) {}

  @Post()
  @ApiOperation({ summary: '创建 Agent' })
  @ApiResponse({ status: 201, description: '创建成功', type: AgentResponseDto })
  @ApiResponse({ status: 401, description: '未授权' })
  async create(
    @CurrentUser() user: Omit<User, 'password'>,
    @Body() dto: CreateAgentDto,
  ): Promise<AgentResponseDto> {
    this.runtimeControl?.assertWriteEnabled();
    return this.agentsService.create(user, dto);
  }

  @Get()
  @ApiOperation({ summary: 'Agent 分页列表', description: '只返回当前用户的启用中 Agent' })
  @ApiResponse({ status: 200, description: '获取成功' })
  async findAll(@CurrentUser() user: Omit<User, 'password'>, @Query() query: QueryAgentsDto) {
    return this.agentsService.findAll(user.id, query);
  }

  @Get('management')
  @ApiOperation({
    summary: '管理当前账号的全部 Agent（含停用）',
    description: '仅管理员；保持 userId 隔离，不读取其他账号配置',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  @ApiResponse({ status: 403, description: '仅管理员可访问' })
  async management(@CurrentUser() user: Omit<User, 'password'>, @Query() query: QueryAgentsDto) {
    if (user.role !== UserRole.ADMIN) throw new ForbiddenException('仅管理员可访问管理列表');
    return this.agentsService.findAll(user.id, query, true);
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Agent 详情',
    description: '渠道信息只返回展示字段，API Key 密文不出现在响应中',
  })
  @ApiResponse({ status: 200, description: '获取成功', type: AgentResponseDto })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  async findOne(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<AgentResponseDto> {
    return this.agentsService.findOne(user.id, id);
  }

  @Patch(':id')
  @ApiOperation({
    summary: '更新 Agent 配置',
    description: '部分更新；channelId/modelName 传其一时按合并后组合校验',
  })
  @ApiResponse({ status: 200, description: '更新成功', type: AgentResponseDto })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  async update(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAgentDto,
  ): Promise<AgentResponseDto> {
    this.runtimeControl?.assertWriteEnabled();
    return this.agentsService.update(user, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: '删除 Agent（软删除）',
    description: '置 is_active=false 并写入 deleted_at，从列表移除但保留数据库记录',
  })
  @ApiResponse({ status: 204, description: '删除成功' })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  async remove(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    this.runtimeControl?.assertWriteEnabled();
    return this.agentsService.remove(user.id, id);
  }

  @Get(':id/mcp-servers')
  @ApiOperation({ summary: 'Agent 已关联的 MCP Server 列表' })
  @ApiResponse({ status: 200, description: '获取成功' })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  async getMcpServers(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.agentsService.getMcpServers(user.id, id);
  }

  @Put(':id/mcp-servers')
  @ApiOperation({
    summary: '整体替换 Agent 关联的 MCP Server',
    description: 'stdio 类型仅管理员可关联；传空数组清空关联',
  })
  @ApiResponse({ status: 200, description: '更新成功' })
  @ApiResponse({ status: 403, description: '非管理员关联 stdio 类型' })
  @ApiResponse({ status: 404, description: 'Agent 或 MCP Server 不存在' })
  async updateMcpServers(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAgentMcpServersDto,
  ) {
    this.runtimeControl?.assertWriteEnabled();
    return this.agentsService.updateMcpServers(user, id, dto.mcpServerIds);
  }

  @Get(':id/skills')
  @ApiOperation({ summary: 'Agent 已关联的 Skill 列表' })
  @ApiResponse({ status: 200, description: '获取成功' })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  async getSkills(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.agentsService.getSkills(user.id, id);
  }

  @Put(':id/skills')
  @ApiOperation({ summary: '整体替换 Agent 关联的 Skill', description: '传空数组清空关联' })
  @ApiResponse({ status: 200, description: '更新成功' })
  @ApiResponse({ status: 404, description: 'Agent 或 Skill 不存在' })
  async updateSkills(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAgentSkillsDto,
  ) {
    this.runtimeControl?.assertWriteEnabled();
    return this.agentsService.updateSkills(user, id, dto.skillIds);
  }
}
