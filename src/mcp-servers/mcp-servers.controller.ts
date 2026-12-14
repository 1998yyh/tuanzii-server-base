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
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { User, UserRole } from '../users/users.entity';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AgentRuntimeControlService } from '../common/runtime/agent-runtime-control.service';
import { McpServersService } from './mcp-servers.service';
import { CreateMcpServerDto } from './dto/create-mcp-server.dto';
import { UpdateMcpServerDto } from './dto/update-mcp-server.dto';
import { QueryMcpServerDto } from './dto/query-mcp-server.dto';

@ApiTags('MCP Server')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('mcp-servers')
export class McpServersController {
  constructor(
    private readonly mcpServersService: McpServersService,
    @Optional() private readonly runtimeControl?: AgentRuntimeControlService,
  ) {}

  @Get()
  @ApiOperation({
    summary: '全局 MCP Server 列表',
    description: '只返回启用中的 server，env/headers 不回显',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  async findAll(@Query() query: QueryMcpServerDto) {
    return this.mcpServersService.findAllActive(query);
  }

  @Get('management')
  @ApiOperation({
    summary: '管理全部 MCP 服务（含停用）',
    description: '仅管理员，env / headers 仍不回显',
  })
  @ApiResponse({ status: 200, description: '获取成功' })
  @ApiResponse({ status: 403, description: '仅管理员可访问' })
  async management(@CurrentUser() user: Omit<User, 'password'>, @Query() query: QueryMcpServerDto) {
    if (user.role !== UserRole.ADMIN) throw new ForbiddenException('仅管理员可访问管理列表');
    return this.mcpServersService.findAllActive(query, true);
  }

  @Post()
  @ApiOperation({ summary: '创建 MCP Server', description: 'stdio 类型仅管理员可创建' })
  @ApiResponse({ status: 201, description: '创建成功' })
  @ApiResponse({ status: 403, description: '非管理员创建 stdio 类型' })
  @ApiResponse({ status: 409, description: '名称已存在' })
  async create(@CurrentUser() user: Omit<User, 'password'>, @Body() dto: CreateMcpServerDto) {
    this.runtimeControl?.assertWriteEnabled();
    return this.mcpServersService.create(user, dto);
  }

  @Patch(':id')
  @ApiOperation({
    summary: '更新 MCP Server',
    description: '仅创建者或管理员；env/headers 不传则保持原值；isActive=false 停用、true 重新启用',
  })
  @ApiResponse({ status: 200, description: '更新成功' })
  @ApiResponse({ status: 403, description: '非创建者且非管理员' })
  @ApiResponse({ status: 404, description: 'MCP Server 不存在' })
  async update(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateMcpServerDto,
  ) {
    this.runtimeControl?.assertWriteEnabled();
    return this.mcpServersService.update(user, id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({
    summary: '删除 MCP Server',
    description: '仅创建者或管理员；关联关系自动级联清理',
  })
  @ApiResponse({ status: 204, description: '删除成功' })
  @ApiResponse({ status: 404, description: 'MCP Server 不存在' })
  async remove(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    this.runtimeControl?.assertWriteEnabled();
    return this.mcpServersService.remove(user, id);
  }
}
