import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Optional,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { errorFields } from '../logs/log-record';
import { logContext } from '../logs/file-logger';
import { User } from '../users/users.entity';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AgentRuntimeControlService } from '../common/runtime/agent-runtime-control.service';
import { ConversationsService } from './conversations.service';
import { CreateConversationDto } from './dto/create-conversation.dto';
import { QueryConversationsDto } from './dto/query-conversations.dto';
import { SendMessageDto } from './dto/send-message.dto';
import { classifyStreamError } from './utils/stream-error';

@ApiTags('Agent 会话')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller()
export class ConversationsController {
  private readonly logger = new Logger(ConversationsController.name);

  constructor(
    private readonly conversationsService: ConversationsService,
    @Optional() private readonly runtimeControl?: AgentRuntimeControlService,
  ) {}

  @Post('agents/:agentId/conversations')
  @ApiOperation({ summary: '创建新会话' })
  @ApiResponse({ status: 201, description: '创建成功' })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  @ApiResponse({ status: 410, description: 'Agent 已停用' })
  async createConversation(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @Body() dto: CreateConversationDto,
  ) {
    this.runtimeControl?.assertWriteEnabled();
    return this.conversationsService.createConversation(user.id, agentId, dto);
  }

  @Get('agents/:agentId/conversations')
  @ApiOperation({ summary: '会话分页列表' })
  @ApiResponse({ status: 200, description: '获取成功' })
  @ApiResponse({ status: 404, description: 'Agent 不存在' })
  async listConversations(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('agentId', ParseUUIDPipe) agentId: string,
    @Query() query: QueryConversationsDto,
  ) {
    return this.conversationsService.listConversations(user.id, agentId, query);
  }

  @Post('conversations/:id/messages')
  @ApiOperation({
    summary: '发送消息（同步 / SSE 流式）',
    description:
      '默认同步等待 Agent 完整执行；带 ?stream=true 时返回 SSE 事件流（text/event-stream）。' +
      '注意：同一会话必须串行发消息，收到响应（同步 200 或 SSE message_end）前禁止发下一条。',
  })
  @ApiQuery({ name: 'stream', required: false, description: '传 true 走 SSE 流式' })
  @ApiResponse({ status: 201, description: '同步模式：完整消息结果' })
  @ApiResponse({ status: 404, description: '会话不存在' })
  @ApiResponse({ status: 410, description: 'Agent 已停用' })
  async sendMessage(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SendMessageDto,
    @Query('stream') stream: string,
    @Res() res: Response,
  ): Promise<void> {
    if (stream === 'true') {
      const releaseRun = this.runtimeControl?.enterStream();
      let conversation;
      try {
        // SSE 模式：先同步校验（抛错走正常 JSON 错误响应），通过后才发响应头。
        // NestJS @Sse() 仅支持 GET，POST 流式需手动设响应头
        conversation = await this.conversationsService.prepareStream(user.id, id);
      } catch (e) {
        releaseRun?.();
        throw e;
      }

      const startedAt = Date.now();
      const runFields = {
        conversationId: id,
        runId: randomUUID(),
        agentId: conversation.agentConfig?.id,
        channelId: conversation.agentConfig?.channelId,
        modelName: conversation.agentConfig?.modelName,
      };
      Object.assign(logContext.getStore() ?? {}, runFields);
      this.logger.log({ ...runFields, event: 'agent.run.started', message: '开始对话执行' });
      let outcome = 'completed';

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.flushHeaders();

      // 客户端断开（close 事件）时中止底层 LangGraph 执行，
      // 避免断线后 LLM 调用 / 工具副作用仍在后台空跑
      const abortController = new AbortController();
      const onClose = () => abortController.abort();
      res.on('close', onClose);

      try {
        for await (const event of this.conversationsService.streamMessages(
          conversation,
          dto.content,
          { signal: abortController.signal },
        )) {
          // 断线中止后不再向已关闭的响应写数据
          if (abortController.signal.aborted) {
            outcome = 'cancelled';
            break;
          }
          try {
            res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`);
          } catch (writeErr) {
            outcome = 'cancelled';
            // 响应已关闭（客户端断线）时 res.write 可能抛错：停止写入，交由 close 路径收尾
            this.logger.warn(
              `会话 ${id} 响应写入失败，停止 SSE 推送: ${(writeErr as Error).message}`,
            );
            break;
          }
        }
      } catch (e) {
        outcome = abortController.signal.aborted ? 'cancelled' : 'failed';
        if (abortController.signal.aborted) {
          // 断线中止导致的异常：客户端已不在，无需（也无法）发送 error 事件
          this.logger.warn(`会话 ${id} 客户端断开，已中止流式执行`);
        } else {
          // 流式执行中的任意异常：响应头已 flush、状态码无法再改，只能以 SSE error 事件透出。
          // 服务端仅记录脱敏错误摘要；前端保持分类 code + 固定中文文案。
          this.logger.error({
            ...runFields,
            ...errorFields(e),
            event: 'agent.run.failed',
            outcome,
            durationMs: Date.now() - startedAt,
          });
          const { code, message } = classifyStreamError(e);
          try {
            res.write(`event: error\ndata: ${JSON.stringify({ code, message })}\n\n`);
          } catch {
            // 响应已关闭则放弃发送 error 事件
          }
        }
      } finally {
        if (outcome === 'completed' && abortController.signal.aborted) outcome = 'cancelled';
        if (outcome !== 'failed')
          this.logger.log({
            ...runFields,
            event: `agent.run.${outcome}`,
            outcome,
            message: outcome === 'cancelled' ? '对话已中止' : '对话执行完成',
            durationMs: Date.now() - startedAt,
          });
        res.removeListener('close', onClose);
        res.end();
        releaseRun?.();
      }
      return;
    }

    // 同步模式
    const releaseSync = this.runtimeControl?.enterSyncRun();
    try {
      const result = await this.conversationsService.sendMessage(user.id, id, dto.content);
      res.status(HttpStatus.CREATED).json(result);
    } finally {
      releaseSync?.();
    }
  }

  @Get('conversations/:id/messages')
  @ApiOperation({ summary: '获取消息历史（倒序分页，最新在前）' })
  @ApiResponse({ status: 200, description: '获取成功' })
  @ApiResponse({ status: 404, description: '会话不存在' })
  async listMessages(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
    @Query() query: QueryConversationsDto,
  ) {
    return this.conversationsService.listMessages(user.id, id, query);
  }

  @Delete('conversations/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: '删除会话', description: '级联删除消息与 LangGraph checkpoint' })
  @ApiResponse({ status: 204, description: '删除成功' })
  @ApiResponse({ status: 404, description: '会话不存在' })
  async removeConversation(
    @CurrentUser() user: Omit<User, 'password'>,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<void> {
    this.runtimeControl?.assertWriteEnabled();
    return this.conversationsService.removeConversation(user.id, id);
  }
}
