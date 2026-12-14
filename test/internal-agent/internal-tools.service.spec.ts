import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { InternalToolsService } from 'src/internal-agent/internal-tools.service';
import {
  ALL_BUSINESS_TOOL_NAMES,
  BusinessToolHandlersService,
} from 'src/internal-agent/business-tool-handlers.service';
import {
  AgentToolInvocation,
  ToolInvocationState,
} from 'src/internal-agent/entities/agent-tool-invocation.entity';

describe('InternalToolsService（19+1 工具契约与 operationId 幂等，ADR-011）', () => {
  const actorA = { id: '11111111-1111-4111-8111-111111111111' };
  const actorB = { id: '22222222-2222-4222-8222-222222222222' };
  const projectId = '33333333-3333-4333-8333-333333333333';

  let handlers: {
    isAllowedTool: jest.Mock;
    isWriteTool: jest.Mock;
    invoke: jest.Mock;
  };
  let store: Map<string, AgentToolInvocation>;
  let invocationRepo: {
    findOne: jest.Mock;
    insert: jest.Mock;
    update: jest.Mock;
  };
  let service: InternalToolsService;

  beforeEach(() => {
    store = new Map();
    const realHandlerCheck = new BusinessToolHandlersService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    handlers = {
      isAllowedTool: jest.fn((name: string) => realHandlerCheck.isAllowedTool(name)),
      isWriteTool: jest.fn((name: string) => realHandlerCheck.isWriteTool(name)),
      invoke: jest.fn(async () => JSON.stringify({ success: true, id: 'res-1' })),
    };
    invocationRepo = {
      findOne: jest.fn(async ({ where: { operationId } }: { where: { operationId: string } }) => {
        const row = store.get(operationId);
        return row ? { ...row } : null;
      }),
      insert: jest.fn(async (data: AgentToolInvocation) => {
        if (store.has(data.operationId)) {
          const err = new Error('dup') as Error & { code: string };
          err.code = 'ER_DUP_ENTRY';
          throw err;
        }
        store.set(data.operationId, {
          ...data,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }),
      update: jest.fn(
        async (criteria: { operationId: string }, patch: Partial<AgentToolInvocation>) => {
          const cur = store.get(criteria.operationId);
          if (cur) {
            store.set(criteria.operationId, { ...cur, ...patch, updatedAt: new Date() });
          }
        },
      ),
    };
    service = new InternalToolsService(handlers as never, invocationRepo as never);
  });

  it('工具白名单精确包含 19 个画布业务工具 + write_daily_report，与 Gate 0 快照零漂移', () => {
    const snapshot = JSON.parse(
      readFileSync(
        join(process.cwd(), 'docs/migration/fixtures/tool-schemas.snapshot.json'),
        'utf8',
      ),
    ) as { tools: Array<{ name: string; targetExecution: string }> };

    const expectedBaseTools = snapshot.tools
      .filter((t) => t.targetExecution.startsWith('base_internal_api'))
      .map((t) => t.name)
      .sort();

    expect([...ALL_BUSINESS_TOOL_NAMES].sort()).toEqual(expectedBaseTools);
    expect(ALL_BUSINESS_TOOL_NAMES.size).toBe(20);
  });

  it('拒绝白名单外的工具调用', async () => {
    await expect(service.invokeTool('eval_shell', actorA, { args: {} })).rejects.toThrow(
      BadRequestException,
    );
  });

  it('纯读工具无需 operationId 直接执行', async () => {
    const res = await service.invokeTool('canvas_list_projects', actorA, { args: {} });
    expect(res.state).toBe(ToolInvocationState.SUCCEEDED);
    expect(res.replayed).toBe(false);
    expect(handlers.invoke).toHaveBeenCalledTimes(1);
    expect(store.size).toBe(0);
  });

  it('写工具缺少 operationId 被拒绝', async () => {
    await expect(
      service.invokeTool('canvas_create_text_node', actorA, {
        args: { projectId, text: 'hello' },
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('写工具同 operationId 成功重放直接返回原回执，不重复执行', async () => {
    const first = await service.invokeTool('canvas_create_text_node', actorA, {
      operationId: 'op-1',
      args: { projectId, text: 'hello' },
    });
    expect(first.state).toBe(ToolInvocationState.SUCCEEDED);
    expect(first.replayed).toBe(false);

    const second = await service.invokeTool('canvas_create_text_node', actorA, {
      operationId: 'op-1',
      args: { text: 'hello', projectId }, // 键序不同但规范化摘要一致
    });
    expect(second.state).toBe(ToolInvocationState.SUCCEEDED);
    expect(second.replayed).toBe(true);
    expect(second.result).toBe(first.result);
    expect(handlers.invoke).toHaveBeenCalledTimes(1);
  });

  it('同 operationId 参数不一致返回 409，跨用户复用返回 403', async () => {
    await service.invokeTool('canvas_create_text_node', actorA, {
      operationId: 'op-2',
      args: { projectId, text: 'first' },
    });

    await expect(
      service.invokeTool('canvas_create_text_node', actorA, {
        operationId: 'op-2',
        args: { projectId, text: 'changed' },
      }),
    ).rejects.toThrow(ConflictException);

    await expect(
      service.invokeTool('canvas_create_text_node', actorB, {
        operationId: 'op-2',
        args: { projectId, text: 'first' },
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('running 租约未过期不重执行，租约过期自动转为 unknown 且不重执行', async () => {
    const args = { projectId, text: 'hello' };
    // 先模拟写入一个 running 且租约已过期的记录
    await service.invokeTool('canvas_create_text_node', actorA, {
      operationId: 'op-lease',
      args,
    });
    const row = store.get('op-lease')!;
    row.state = ToolInvocationState.RUNNING;
    row.leaseExpiresAt = new Date(Date.now() + 30_000);
    store.set('op-lease', row);

    const stillRunning = await service.invokeTool('canvas_create_text_node', actorA, {
      operationId: 'op-lease',
      args,
    });
    expect(stillRunning.state).toBe(ToolInvocationState.RUNNING);
    expect(stillRunning.replayed).toBe(true);
    expect(handlers.invoke).toHaveBeenCalledTimes(1);

    // 租约过期 -> 转 unknown
    row.leaseExpiresAt = new Date(Date.now() - 1000);
    store.set('op-lease', row);
    const expired = await service.invokeTool('canvas_create_text_node', actorA, {
      operationId: 'op-lease',
      args,
    });
    expect(expired.state).toBe(ToolInvocationState.UNKNOWN);
    expect(expired.errorCode).toBe('LEASE_EXPIRED');
    expect(handlers.invoke).toHaveBeenCalledTimes(1);
  });

  it('执行抛出未知异常时状态置为 unknown，查询回执支持跨用户隔离', async () => {
    handlers.invoke.mockRejectedValueOnce(new Error('upstream network reset'));
    const res = await service.invokeTool('write_daily_report', actorA, {
      operationId: 'op-uncertain',
      args: { type: 'ai', title: 'AI 日报', content: '正文' },
    });
    expect(res.state).toBe(ToolInvocationState.UNKNOWN);

    const status = await service.getInvocationStatus(actorA, 'op-uncertain');
    expect(status.state).toBe(ToolInvocationState.UNKNOWN);

    await expect(service.getInvocationStatus(actorB, 'op-uncertain')).rejects.toThrow(
      ForbiddenException,
    );
  });
});
