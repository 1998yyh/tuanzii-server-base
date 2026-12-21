import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Logger,
  Optional,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeController } from '@nestjs/swagger';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Response } from 'express';
import {
  InternalAgentAuthGuard,
  InternalAgentRequest,
  RequireServiceScope,
  ServiceActor,
} from '../../internal-agent/guards/internal-agent-auth.guard';
import { UserRole } from '../../users/users.entity';
import { YixinMcpTools } from './yixin-mcp.tools';

/**
 * Yixin 内部 MCP Server（Streamable HTTP，无状态模式）：
 * - 路由位于 /api/internal/agent/v1/mcp/yixin，复用公网 Nginx 404 隔离与 RS256 短期服务 JWT 守卫；
 * - 默认仅允许管理员调用，防止其他用户消耗 Yixin 付费额度；
 *   如需放开给指定用户，可通过 YIXIN_ALLOWED_USER_IDS（逗号分隔 UUID 或 *）配置。
 */
@ApiExcludeController()
@UseGuards(InternalAgentAuthGuard)
@RequireServiceScope('mcp:yixin')
@Controller('internal/agent/v1/mcp/yixin')
export class YixinMcpController {
  private readonly logger = new Logger(YixinMcpController.name);
  private readonly allowAllUsers: boolean;
  private readonly allowedUserIds: Set<string>;

  constructor(
    private readonly yixinMcpTools: YixinMcpTools,
    @Optional() config?: ConfigService,
  ) {
    const raw = (
      config?.get<string>('YIXIN_ALLOWED_USER_IDS') ??
      process.env.YIXIN_ALLOWED_USER_IDS ??
      ''
    ).trim();
    this.allowAllUsers = raw === '*';
    this.allowedUserIds = new Set(
      raw && raw !== '*'
        ? raw
            .split(',')
            .map((id) => id.trim())
            .filter(Boolean)
        : [],
    );
  }

  @Post()
  async handlePost(@Req() req: InternalAgentRequest, @Res() res: Response): Promise<void> {
    this.assertActorAllowed(req.serviceActor);

    const abortController = new AbortController();
    const onResponseClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onResponseClose);

    const server = this.yixinMcpTools.createServer(
      {
        actorUserId: req.serviceActor?.id,
        agentId: req.serviceClaims?.agent_id,
        runId: req.serviceClaims?.run_id,
      },
      abortController.signal,
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      this.logger.error(
        `Yixin MCP POST 处理异常: ${error instanceof Error ? error.message : String(error)}`,
      );
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null,
        });
      }
    } finally {
      res.off('close', onResponseClose);
      await server.close().catch(() => undefined);
    }
  }

  @Get()
  async handleGet(@Req() req: InternalAgentRequest, @Res() res: Response): Promise<void> {
    this.assertActorAllowed(req.serviceActor);
    await this.handleStatelessNonPost(req, res);
  }

  @Delete()
  async handleDelete(@Req() req: InternalAgentRequest, @Res() res: Response): Promise<void> {
    this.assertActorAllowed(req.serviceActor);
    await this.handleStatelessNonPost(req, res);
  }

  private async handleStatelessNonPost(req: InternalAgentRequest, res: Response): Promise<void> {
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await transport.handleRequest(req, res);
    } finally {
      await transport.close().catch(() => undefined);
    }
  }

  private assertActorAllowed(actor?: ServiceActor): void {
    if (!actor) {
      throw new ForbiddenException('缺少已认证的操作者身份');
    }
    if (actor.role === UserRole.ADMIN || this.allowAllUsers || this.allowedUserIds.has(actor.id)) {
      return;
    }
    throw new ForbiddenException('当前用户无权使用 Yixin 金融数据服务');
  }
}
