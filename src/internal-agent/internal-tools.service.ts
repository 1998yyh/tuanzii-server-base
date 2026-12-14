import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'node:crypto';
import { Repository } from 'typeorm';
import { BusinessToolHandlersService, TrustedActor } from './business-tool-handlers.service';
import { BUSINESS_TOOL_SCHEMA_MAP } from './business-tool-schemas';
import { AgentToolInvocation, ToolInvocationState } from './entities/agent-tool-invocation.entity';
import { InvokeToolDto } from './dto/internal-agent.dto';

const DEFAULT_WRITE_LEASE_MS = 45_000;
const GENERATION_WRITE_LEASE_MS = 150_000;
const MAX_STORED_RESULT_CHARS = 512 * 1024;

const GENERATION_TOOL_NAMES = new Set<string>([
  'canvas_run_generation',
  'canvas_create_config_node',
  'canvas_create_image_prompt_flow',
  'canvas_apply_ops',
]);

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = canonicalize(v);
      }
    }
    return sorted;
  }
  return value;
}

export function hashToolArgs(args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(JSON.stringify(canonicalize(args)))
    .digest('hex');
}

export interface ToolInvokeResponse {
  operationId?: string;
  state: ToolInvocationState;
  replayed: boolean;
  result?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

/**
 * Base 内部业务工具调用与 operationId 幂等回执服务（ADR-011）：
 * - 严格 19+1 工具白名单与 Zod schema 参数校验；
 * - 纯读工具直通执行；写/生成工具强制要求 operationId 并在 agent_tool_invocations 原子认领；
 * - 结果已成返回原回执不重放；同 ID 不同参数 409、跨用户 403；running/unknown 与租约超时绝不自动重执行。
 */
@Injectable()
export class InternalToolsService {
  private readonly logger = new Logger(InternalToolsService.name);

  constructor(
    private readonly handlers: BusinessToolHandlersService,
    @InjectRepository(AgentToolInvocation)
    private readonly invocationRepo: Repository<AgentToolInvocation>,
  ) {}

  async invokeTool(
    toolName: string,
    actor: TrustedActor,
    dto: InvokeToolDto,
    agentId?: string,
  ): Promise<ToolInvokeResponse> {
    if (!this.handlers.isAllowedTool(toolName)) {
      throw new BadRequestException(`不支持的业务工具: ${toolName}`);
    }

    const schema = BUSINESS_TOOL_SCHEMA_MAP.get(toolName);
    if (!schema) {
      throw new BadRequestException(`工具 ${toolName} 缺少参数校验定义`);
    }

    const parsed = schema.safeParse(dto.args ?? {});
    if (!parsed.success) {
      throw new BadRequestException(
        `工具 ${toolName} 参数校验失败: ${parsed.error.issues.map((i) => i.message).join('; ')}`,
      );
    }
    const validatedArgs = parsed.data as Record<string, unknown>;

    // 纯读工具不写幂等表，直接执行
    if (!this.handlers.isWriteTool(toolName)) {
      const result = await this.handlers.invoke(toolName, actor, validatedArgs);
      return {
        state: ToolInvocationState.SUCCEEDED,
        replayed: false,
        result,
      };
    }

    // 写/生成工具强制要求 operationId
    const operationId = dto.operationId?.trim();
    if (!operationId) {
      throw new BadRequestException(`写/生成工具 ${toolName} 必须提供 operationId`);
    }

    const argsHash = hashToolArgs(validatedArgs);
    const claimResult = await this.claimOperation(
      operationId,
      actor.id,
      agentId ?? null,
      toolName,
      argsHash,
    );
    if (claimResult.existing) {
      return claimResult.existing;
    }

    try {
      const rawResult = await this.handlers.invoke(toolName, actor, validatedArgs);
      const boundedResult =
        rawResult.length > MAX_STORED_RESULT_CHARS
          ? rawResult.slice(0, MAX_STORED_RESULT_CHARS)
          : rawResult;

      await this.invocationRepo.update(
        { operationId },
        {
          state: ToolInvocationState.SUCCEEDED,
          resultJson: boundedResult,
          errorCode: null,
          errorMessage: null,
        },
      );
      return {
        operationId,
        state: ToolInvocationState.SUCCEEDED,
        replayed: false,
        result: boundedResult,
      };
    } catch (error) {
      if (error instanceof HttpException) {
        const errorCode = `HTTP_${error.getStatus()}`;
        const errorMessage = error.message.slice(0, 500);
        await this.invocationRepo.update(
          { operationId },
          {
            state: ToolInvocationState.FAILED,
            errorCode,
            errorMessage,
          },
        );
        throw error;
      }

      this.logger.error(
        `内部工具 ${toolName} (operationId=${operationId}) 执行异常，状态置为 unknown: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      const errorMessage = '工具执行结果不确定，请先核对状态，禁止自动重试';
      await this.invocationRepo.update(
        { operationId },
        {
          state: ToolInvocationState.UNKNOWN,
          errorCode: 'EXECUTION_UNCERTAIN',
          errorMessage,
        },
      );
      return {
        operationId,
        state: ToolInvocationState.UNKNOWN,
        replayed: false,
        errorCode: 'EXECUTION_UNCERTAIN',
        errorMessage,
      };
    }
  }

  async getInvocationStatus(actor: TrustedActor, operationId: string) {
    const row = await this.invocationRepo.findOne({ where: { operationId } });
    if (!row) {
      throw new NotFoundException(`操作回执 #${operationId} 不存在`);
    }
    if (row.actorUserId !== actor.id) {
      throw new ForbiddenException('无权查询其他用户的操作回执');
    }

    const effective = await this.expireLeaseIfNeeded(row);
    return {
      operationId: effective.operationId,
      toolName: effective.toolName,
      state: effective.state,
      result: effective.resultJson,
      errorCode: effective.errorCode,
      errorMessage: effective.errorMessage,
      leaseExpiresAt: effective.leaseExpiresAt,
      createdAt: effective.createdAt,
      updatedAt: effective.updatedAt,
    };
  }

  private async claimOperation(
    operationId: string,
    actorUserId: string,
    agentId: string | null,
    toolName: string,
    argsHash: string,
  ): Promise<{ claimed: boolean; existing?: ToolInvokeResponse }> {
    const existing = await this.invocationRepo.findOne({ where: { operationId } });
    if (existing) {
      return {
        claimed: false,
        existing: await this.handleExistingInvocation(existing, actorUserId, toolName, argsHash),
      };
    }

    const leaseMs = GENERATION_TOOL_NAMES.has(toolName)
      ? GENERATION_WRITE_LEASE_MS
      : DEFAULT_WRITE_LEASE_MS;

    try {
      await this.invocationRepo.insert({
        operationId,
        actorUserId,
        agentId,
        toolName,
        argsHash,
        state: ToolInvocationState.RUNNING,
        leaseExpiresAt: new Date(Date.now() + leaseMs),
        resultJson: null,
        errorCode: null,
        errorMessage: null,
      });
      return { claimed: true };
    } catch (error) {
      const code =
        (error as { code?: string; driverError?: { code?: string } })?.code ??
        (error as { driverError?: { code?: string } })?.driverError?.code;
      if (code === 'ER_DUP_ENTRY') {
        const raced = await this.invocationRepo.findOne({ where: { operationId } });
        if (raced) {
          return {
            claimed: false,
            existing: await this.handleExistingInvocation(raced, actorUserId, toolName, argsHash),
          };
        }
      }
      throw error;
    }
  }

  private async handleExistingInvocation(
    existing: AgentToolInvocation,
    actorUserId: string,
    toolName: string,
    argsHash: string,
  ): Promise<ToolInvokeResponse> {
    if (existing.actorUserId !== actorUserId) {
      throw new ForbiddenException('无权复用其他用户的 operationId');
    }
    if (existing.toolName !== toolName || existing.argsHash !== argsHash) {
      throw new ConflictException('operationId 已存在但工具名或参数摘要不一致');
    }

    const effective = await this.expireLeaseIfNeeded(existing);
    return {
      operationId: effective.operationId,
      state: effective.state,
      replayed: true,
      result: effective.resultJson,
      errorCode: effective.errorCode,
      errorMessage: effective.errorMessage,
    };
  }

  private async expireLeaseIfNeeded(row: AgentToolInvocation): Promise<AgentToolInvocation> {
    if (row.state === ToolInvocationState.RUNNING && row.leaseExpiresAt.getTime() <= Date.now()) {
      const errorCode = 'LEASE_EXPIRED';
      const errorMessage = '工具执行租约已过期，状态不明，禁止自动重试';
      await this.invocationRepo.update(
        { operationId: row.operationId, state: ToolInvocationState.RUNNING },
        { state: ToolInvocationState.UNKNOWN, errorCode, errorMessage },
      );
      row.state = ToolInvocationState.UNKNOWN;
      row.errorCode = errorCode;
      row.errorMessage = errorMessage;
    }
    return row;
  }
}
