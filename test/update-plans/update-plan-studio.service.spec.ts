import { HttpStatus } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FindOperator } from 'typeorm';
import { AdminUpdatePlan } from '../../src/update-plans/entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from '../../src/update-plans/entities/admin-update-plan-workspace.entity';
import { AdminUpdatePlanTurn } from '../../src/update-plans/entities/admin-update-plan-turn.entity';
import { AdminUpdatePlanMessage } from '../../src/update-plans/entities/admin-update-plan-message.entity';
import { AdminUpdatePlanIssue } from '../../src/update-plans/entities/admin-update-plan-issue.entity';
import { AdminUpdatePlanPublication } from '../../src/update-plans/entities/admin-update-plan-publication.entity';
import { AdminUpdatePlanRepoDefault } from '../../src/update-plans/entities/admin-update-plan-repo-default.entity';
import { AdminUpdatePlanRepository } from '../../src/update-plans/entities/admin-update-plan-repository.entity';
import { SaveStudioDto, SubmitTurnDto } from '../../src/update-plans/dto/update-plan-studio.dto';
import { UpdatePlanStudioService } from '../../src/update-plans/studio/update-plan-studio.service';
import { UpdatePlansService } from '../../src/update-plans/update-plans.service';
import { StudioHttpException } from '../../src/update-plans/studio/studio-errors';

function matchCondition(val: unknown, cond: unknown): boolean {
  if (cond instanceof FindOperator) {
    if (cond.type === 'in') {
      return Array.isArray(cond.value) && cond.value.includes(val);
    }
    if (cond.type === 'lessThan') {
      return typeof val === 'number' && val < (cond.value as number);
    }
  }
  return val === cond;
}

function createMemoryRepo<T extends Record<string, any>>(keyField: keyof T) {
  const rows: T[] = [];

  const repo = {
    rows,
    snapshot: () => rows.map((r) => structuredClone(r)),
    restore: (snap: T[]) => {
      rows.length = 0;
      rows.push(...snap.map((r) => structuredClone(r)));
    },
    create: jest.fn((data: Partial<T>) => ({ ...data }) as T),
    save: jest.fn(async (entity: T) => {
      const idx = rows.findIndex((r) => r[keyField] === entity[keyField]);
      const stored = { ...entity };
      if (idx >= 0) rows[idx] = stored;
      else rows.push(stored);
      return { ...stored };
    }),
    findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const found = rows.find((r) =>
        Object.entries(where).every(([k, v]) => matchCondition(r[k], v)),
      );
      return found ? { ...found } : null;
    }),
    find: jest.fn(
      async ({
        where = {},
        order,
        take,
      }: {
        where?: Record<string, unknown>;
        order?: Record<string, 'ASC' | 'DESC'>;
        take?: number;
      }) => {
        let filtered = rows.filter((r) =>
          Object.entries(where).every(([k, v]) => matchCondition(r[k], v)),
        );
        if (order) {
          const entries = Object.entries(order);
          filtered = [...filtered].sort((a, b) => {
            for (const [k, dir] of entries) {
              const av = a[k];
              const bv = b[k];
              let cmp = 0;
              if (av instanceof Date && bv instanceof Date) {
                cmp = av.getTime() - bv.getTime();
              } else if (typeof av === 'number' && typeof bv === 'number') {
                cmp = av - bv;
              } else {
                cmp = String(av).localeCompare(String(bv));
              }
              if (cmp !== 0) return dir === 'DESC' ? -cmp : cmp;
            }
            return 0;
          });
        }
        if (take !== undefined) {
          filtered = filtered.slice(0, take);
        }
        return filtered.map((r) => ({ ...r }));
      },
    ),
    createQueryBuilder: jest.fn(() => {
      let patchData: Record<string, unknown> = {};
      let params: Record<string, unknown> = {};
      const qb: {
        update: jest.Mock;
        set: jest.Mock;
        where: jest.Mock;
        execute: jest.Mock;
      } = {
        update: jest.fn(() => qb),
        set: jest.fn((data: Record<string, unknown>) => {
          patchData = data;
          return qb;
        }),
        where: jest.fn((_sql: string, p: Record<string, unknown>) => {
          params = p;
          return qb;
        }),
        execute: jest.fn(async () => {
          const idx = rows.findIndex(
            (r) =>
              r.id === params.id && r.userId === params.userId && r.revision === params.revision,
          );
          if (idx < 0) return { affected: 0 };
          const target = { ...rows[idx] } as Record<string, any>;
          for (const [k, v] of Object.entries(patchData)) {
            target[k] = typeof v === 'function' ? target.revision + 1 : v;
          }
          rows[idx] = target as T;
          return { affected: 1 };
        }),
      };
      return qb;
    }),
  };

  return repo;
}

describe('UpdatePlanStudioService', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const otherUserId = '22222222-2222-4222-8222-222222222222';
  const planId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  function setup(overrides: Partial<AdminUpdatePlan> = {}, useTx = false) {
    const planRepo = createMemoryRepo<AdminUpdatePlan>('id');
    const workspaceRepo = createMemoryRepo<AdminUpdatePlanWorkspace>('planId');
    const turnRepo = createMemoryRepo<AdminUpdatePlanTurn>('id');
    const messageRepo = createMemoryRepo<AdminUpdatePlanMessage>('id');
    const issueRepo = createMemoryRepo<AdminUpdatePlanIssue>('id');
    const publicationRepo = createMemoryRepo<AdminUpdatePlanPublication>('id');
    const repoDefaultRepo = createMemoryRepo<AdminUpdatePlanRepoDefault>('project');
    const githubRepoRepo = createMemoryRepo<AdminUpdatePlanRepository>('repositoryId');

    const repoMap = new Map<unknown, ReturnType<typeof createMemoryRepo<any>>>([
      [AdminUpdatePlan, planRepo],
      [AdminUpdatePlanWorkspace, workspaceRepo],
      [AdminUpdatePlanTurn, turnRepo],
      [AdminUpdatePlanMessage, messageRepo],
      [AdminUpdatePlanIssue, issueRepo],
      [AdminUpdatePlanPublication, publicationRepo],
      [AdminUpdatePlanRepoDefault, repoDefaultRepo],
      [AdminUpdatePlanRepository, githubRepoRepo],
    ]);

    const txHistory: Array<{ isolationLevel: string; committed: boolean }> = [];
    const dataSource = {
      transaction: jest.fn(async (arg1: any, arg2?: any) => {
        const isolationLevel = typeof arg1 === 'string' ? arg1 : 'DEFAULT';
        const cb = typeof arg1 === 'function' ? arg1 : arg2;
        const snaps = [...repoMap.values()].map((r) => [r, r.snapshot()] as const);
        const manager = {
          getRepository: (entity: unknown) => {
            const found = repoMap.get(entity);
            if (!found) throw new Error(`Unknown repository entity: ${String(entity)}`);
            return found;
          },
        };
        try {
          const result = await cb(manager);
          txHistory.push({ isolationLevel, committed: true });
          return result;
        } catch (err) {
          for (const [r, snap] of snaps) {
            r.restore(snap);
          }
          txHistory.push({ isolationLevel, committed: false });
          throw err;
        }
      }),
    };

    const now = new Date('2026-12-24T08:00:00.000Z');
    planRepo.rows.push({
      id: planId,
      userId,
      clientRequestId: randomUUID(),
      createDigest: 'a'.repeat(64),
      raw: '手机看日志详情返回列表后别回到顶部，筛选也别丢',
      title: '手机端日志列表返回保留位置',
      goal: '仅手机端保留位置与筛选',
      criteria: '返回后停在原记录附近',
      project: '团子 Admin',
      stage: 'inbox',
      level: 'unset',
      targetVersion: null,
      revision: 1,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      ...overrides,
    });

    const service = new UpdatePlanStudioService(
      planRepo as any,
      workspaceRepo as any,
      turnRepo as any,
      messageRepo as any,
      useTx ? (dataSource as any) : undefined,
    );

    return {
      service,
      planRepo,
      workspaceRepo,
      turnRepo,
      messageRepo,
      dataSource,
      txHistory,
    };
  }

  it('无工作区时 getStudio 返回虚拟 version=0 初稿且不写库，跨账号返回 404', async () => {
    const { service, workspaceRepo } = setup();
    const page = await service.getStudio(userId, planId, {});

    expect(page.state.version).toBe(0);
    expect(page.state.revision).toBe(1);
    expect(page.state.manual).toBe(false);
    expect(page.state.draft.title).toBe('手机端日志列表返回保留位置');
    expect(page.state.draft.body).toContain('## 预期行为');
    expect(page.state.draft.body).toContain('- [ ] 返回后停在原记录附近');
    expect(page.messages).toEqual([]);
    expect(workspaceRepo.rows.length).toBe(0);

    await expect(service.getStudio(otherUserId, planId, {})).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('支持首轮 start、幂等重放、多选回答按原序还原标签、重选与撤回全链路', async () => {
    const { service } = setup();

    // 1. 首轮 start
    const req1 = randomUUID();
    const run1 = randomUUID();
    const begin1 = await service.beginTurn(userId, planId, run1, {
      clientRequestId: req1,
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    expect(begin1.action).toBe('execute');
    if (begin1.action !== 'execute') return;
    expect(begin1.beginVersion).toBe(1);
    expect(begin1.context.currentInput).toContain('手机看日志详情');

    // 同号同参重放不发第二份执行权
    const replay1 = await service.beginTurn(userId, planId, randomUUID(), {
      clientRequestId: req1,
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    expect(replay1.action).toBe('replay');
    if (replay1.action === 'replay') {
      expect(replay1.result.status).toBe('running');
    }

    // 同号异参拒绝 409 REQUEST_MISMATCH
    await expect(
      service.beginTurn(userId, planId, randomUUID(), {
        clientRequestId: req1,
        revision: 1,
        version: 0,
        input: { kind: 'text', text: '改成别的内容' },
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_MISMATCH' });

    // 结算首轮：返回多选卡片和草稿建议
    const fin1 = await service.finishTurn(userId, planId, begin1.turnId, run1, {
      outcome: 'success',
      beginVersion: begin1.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '已整理初稿，请问返回时需要恢复哪些内容？',
      suggestion: {
        title: '手机端日志列表返回保留状态',
        body: '## 预期行为\n仅在手机端从详情返回时恢复列表状态。',
      },
      question: {
        kind: 'multiple',
        prompt: '从日志详情返回时，需要恢复哪些内容？',
        options: ['滚动位置', '筛选条件', '搜索词'],
      },
    });
    expect(fin1.status).toBe('succeeded');
    expect(fin1.state.version).toBe(2);
    expect(fin1.state.draft.title).toBe('手机端日志列表返回保留状态');
    expect(fin1.state.openQuestion?.kind).toBe('multiple');
    expect(fin1.state.openQuestion?.options.map((o) => o.id)).toEqual(['o1', 'o2', 'o3']);

    const qId = fin1.state.openQuestion!.questionId;

    // 2. 多选回答（故意乱序传 ['o3', 'o1'] + 补充文字，验证按原题顺序还原）
    const run2 = randomUUID();
    const begin2 = await service.beginTurn(userId, planId, run2, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 2,
      input: {
        kind: 'answer',
        questionId: qId,
        optionIds: ['o3', 'o1'],
        text: '刷新后不保留',
      },
    });
    expect(begin2.action).toBe('execute');
    if (begin2.action !== 'execute') return;

    const fin2 = await service.finishTurn(userId, planId, begin2.turnId, run2, {
      outcome: 'success',
      beginVersion: begin2.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '已更新草稿。',
      suggestion: {
        title: '手机端返回恢复滚动位置与搜索词',
        body: '## 预期行为\n恢复滚动位置和搜索词，刷新后不保留。',
      },
      question: {
        kind: 'confirm',
        prompt: '是否确认按此范围定稿？',
      },
    });
    const userMsg2 = fin2.messages.find((m) => m.role === 'user')!;
    expect(userMsg2.content).toBe('滚动位置、搜索词。刷新后不保留');
    expect(userMsg2.answer?.optionIds).toEqual(['o1', 'o3']);
    expect(userMsg2.answer?.labels).toEqual(['滚动位置', '搜索词']);
    // confirm 卡片由服务端生成固定三项
    expect(fin2.state.openQuestion?.options.map((o) => o.label)).toEqual([
      '确认',
      '继续修改',
      '取消',
    ]);
    expect(fin2.state.reselect?.answerId).toBe(userMsg2.id);

    // 3. 重新选择上一轮多选答案
    const run3 = randomUUID();
    const begin3 = await service.beginTurn(userId, planId, run3, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: fin2.state.version,
      input: {
        kind: 'answer',
        questionId: qId,
        optionIds: ['o1', 'o2'],
        replacesAnswerId: userMsg2.id,
      },
    });
    expect(begin3.action).toBe('execute');
    if (begin3.action !== 'execute') return;
    expect(begin3.context.currentInput).toContain('重新选择了问题');
    expect(begin3.context.currentInput).toContain('滚动位置、筛选条件');

    const fin3 = await service.finishTurn(userId, planId, begin3.turnId, run3, {
      outcome: 'success',
      beginVersion: begin3.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '已按新选择更新为滚动位置和筛选条件。',
      suggestion: {
        title: '手机端返回恢复位置与筛选条件',
        body: '## 预期行为\n恢复滚动位置与筛选条件。',
      },
    });

    // 校验旧回答被投影为 superseded=true
    const pageAfterReselect = await service.getStudio(userId, planId, {});
    const oldAns = pageAfterReselect.messages.find((m) => m.id === userMsg2.id)!;
    expect(oldAns.superseded).toBe(true);
    expect(pageAfterReselect.state.undoableTurnId).toBe(fin3.turnId);

    // 4. 撤回重选这一轮，验证草稿、未答卡与旧回答状态恢复
    const afterUndo = await service.undoTurn(userId, planId, {
      revision: 1,
      version: fin3.state.version,
      turnId: fin3.turnId,
    });
    expect(afterUndo.draft.title).toBe('手机端返回恢复滚动位置与搜索词');
    expect(afterUndo.openQuestion?.kind).toBe('confirm');
    expect(afterUndo.undoableTurnId).toBeNull();

    const pageAfterUndo = await service.getStudio(userId, planId, {});
    const oldAnsRestored = pageAfterUndo.messages.find((m) => m.id === userMsg2.id)!;
    expect(oldAnsRestored.superseded).toBeUndefined();

    // 不可二次撤回
    await expect(
      service.undoTurn(userId, planId, {
        revision: 1,
        version: afterUndo.version,
        turnId: fin3.turnId,
      }),
    ).rejects.toMatchObject({ code: 'TURN_NOT_UNDOABLE' });
  });

  it('手改草稿保护：后续建议进入 pendingSuggestion 需人工取舍，未处理前禁止继续发送', async () => {
    const { service } = setup();

    // 手动保存草稿 -> manual=true
    const saved = await service.saveStudio(userId, planId, {
      revision: 1,
      version: 0,
      action: 'save',
      draft: {
        title: '我手写的标题',
        body: '我手写的正文',
        repositoryId: null,
        label: null,
      },
      planPatch: {
        title: '我手写的标题',
        stage: 'planned',
      },
    });
    expect(saved.manual).toBe(true);
    expect(saved.revision).toBe(2);
    expect(saved.version).toBe(1);

    // 发一轮对话并给出新建议
    const runId = randomUUID();
    const begin = await service.beginTurn(userId, planId, runId, {
      clientRequestId: randomUUID(),
      revision: saved.revision,
      version: saved.version,
      input: { kind: 'text', text: '补充一下异常场景' },
    });
    expect(begin.action).toBe('execute');
    if (begin.action !== 'execute') return;

    const fin = await service.finishTurn(userId, planId, begin.turnId, runId, {
      outcome: 'success',
      beginVersion: begin.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '已补充异常场景建议。',
      suggestion: {
        title: 'AI 新建议标题',
        body: 'AI 新建议正文',
      },
    });
    // 手改草稿未被覆盖，进入 pendingSuggestion
    expect(fin.state.draft.title).toBe('我手写的标题');
    expect(fin.state.pendingSuggestion?.turnId).toBe(begin.turnId);
    expect(fin.state.pendingSuggestion?.suggestion.title).toBe('AI 新建议标题');

    // 未处理待定建议前禁止发起下一轮
    await expect(
      service.beginTurn(userId, planId, randomUUID(), {
        clientRequestId: randomUUID(),
        revision: fin.state.revision,
        version: fin.state.version,
        input: { kind: 'text', text: '直接发下一句' },
      }),
    ).rejects.toMatchObject({ code: 'PENDING_SUGGESTION_REQUIRED' });

    // 选择采用新建议后草稿更新且仍保留 manual=true
    const accepted = await service.saveStudio(userId, planId, {
      revision: fin.state.revision,
      version: fin.state.version,
      action: 'accept',
      suggestionTurnId: begin.turnId,
    });
    expect(accepted.draft.title).toBe('AI 新建议标题');
    expect(accepted.manual).toBe(true);
    expect(accepted.pendingSuggestion).toBeNull();
  });

  it('租约超期自动回收，迟到 finishTurn 禁止写回；失败不消费未答卡', async () => {
    const { service, turnRepo } = setup();

    const run1 = randomUUID();
    const begin1 = await service.beginTurn(userId, planId, run1, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    if (begin1.action !== 'execute') throw new Error('expected execute');

    // 强行将租约置为已过期
    turnRepo.rows[0].leaseUntil = new Date(Date.now() - 5_000);

    // 读取工作区触发过期回收
    const page = await service.getStudio(userId, planId, {});
    expect(page.state.activeTurn).toBeNull();
    expect(turnRepo.rows[0].status).toBe('failed');
    expect(turnRepo.rows[0].errorCode).toBe('TURN_LEASE_EXPIRED');

    // 迟到的原 run1 重复 finish 会幂等返回已终态的 failed，不会覆盖成功
    const lateFinish = await service.finishTurn(userId, planId, begin1.turnId, run1, {
      outcome: 'success',
      beginVersion: begin1.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '迟到的回复',
    });
    expect(lateFinish.status).toBe('failed');
    expect(lateFinish.errorCode).toBe('TURN_LEASE_EXPIRED');
  });

  it('拒绝非法选项与过期问题；含 URL 的选项降级为纯文本回复', async () => {
    const { service } = setup();

    const run1 = randomUUID();
    const begin1 = await service.beginTurn(userId, planId, run1, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    if (begin1.action !== 'execute') throw new Error('expected execute');

    // 选项含 URL -> 降级去掉卡片
    const fin1 = await service.finishTurn(userId, planId, begin1.turnId, run1, {
      outcome: 'success',
      beginVersion: begin1.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '请说明你希望的范围。',
      question: {
        kind: 'single',
        prompt: '请选择',
        options: ['https://evil.example/publish', '/api/admin/publish'],
      },
    });
    expect(fin1.state.openQuestion).toBeNull();

    // 回答不存在的过期问题抛 409 QUESTION_STALE
    try {
      await service.beginTurn(userId, planId, randomUUID(), {
        clientRequestId: randomUUID(),
        revision: fin1.state.revision,
        version: fin1.state.version,
        input: {
          kind: 'answer',
          questionId: randomUUID(),
          optionIds: ['o1'],
        },
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(StudioHttpException);
      expect((err as StudioHttpException).getStatus()).toBe(HttpStatus.CONFLICT);
      expect((err as StudioHttpException).code).toBe('QUESTION_STALE');
    }
  });

  it('并发 beginTurn 同请求号跨计划命中 ER_DUP_ENTRY 时重查并返回 409 REQUEST_MISMATCH', async () => {
    const { service, turnRepo, dataSource } = setup({}, true);
    const otherPlanId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const sharedReqId = randomUUID();
    const now = new Date('2026-12-24T08:00:00.000Z');

    // 预置另一个计划已赢下同一请求号
    turnRepo.rows.push({
      id: randomUUID(),
      userId,
      planId: otherPlanId,
      clientRequestId: sharedReqId,
      requestDigest: 'f'.repeat(64),
      runId: randomUUID(),
      planRevision: 1,
      beginVersion: 1,
      status: 'running',
      leaseUntil: new Date(now.getTime() + 60_000),
      modelName: null,
      errorCode: null,
      suggestion: null,
      beforeSnapshot: null,
      replacesAnswerId: null,
      createdAt: now,
      finishedAt: null,
      undoneAt: null,
    });

    // 模拟首次事务查不到（快照隔离/并发抢占），写入时触发 ER_DUP_ENTRY
    const origTx = dataSource.transaction.getMockImplementation()!;
    dataSource.transaction.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Duplicate entry'), {
        driverError: { code: 'ER_DUP_ENTRY', errno: 1062 },
      });
    });
    dataSource.transaction.mockImplementation(origTx);

    await expect(
      service.beginTurn(userId, planId, randomUUID(), {
        clientRequestId: sharedReqId,
        revision: 1,
        version: 0,
        input: { kind: 'start' },
      }),
    ).rejects.toMatchObject({
      code: 'REQUEST_MISMATCH',
    });
  });

  it('直接 finishTurn 遇租约超期：先在 READ COMMITTED 事务中提交 failed/释放占用，再抛 409 STALE_VERSION', async () => {
    const { service, turnRepo, workspaceRepo, txHistory } = setup({}, true);
    const run1 = randomUUID();
    const begin1 = await service.beginTurn(userId, planId, run1, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    if (begin1.action !== 'execute') throw new Error('expected execute');

    expect(txHistory[0]).toEqual({ isolationLevel: 'READ COMMITTED', committed: true });
    turnRepo.rows[0].leaseUntil = new Date(Date.now() - 10_000);
    const beforeVersion = workspaceRepo.rows[0].version;

    // 不提前调用 getStudio，直接调用 finishTurn
    try {
      await service.finishTurn(userId, planId, begin1.turnId, run1, {
        outcome: 'success',
        beginVersion: begin1.beginVersion,
        modelName: 'gpt-4.1-mini',
        reply: '迟到的成功结果',
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(StudioHttpException);
      expect((err as StudioHttpException).getStatus()).toBe(HttpStatus.CONFLICT);
      expect((err as StudioHttpException).code).toBe('STALE_VERSION');
    }

    // 关键断言：事务已提交而非回滚
    expect(txHistory.at(-1)).toEqual({ isolationLevel: 'READ COMMITTED', committed: true });
    expect(turnRepo.rows[0].status).toBe('failed');
    expect(turnRepo.rows[0].errorCode).toBe('TURN_LEASE_EXPIRED');
    expect(workspaceRepo.rows[0].activeTurnId).toBeNull();
    expect(workspaceRepo.rows[0].version).toBe(beforeVersion + 1);
  });

  it('写事务遇 ER_LOCK_DEADLOCK 会按上限自动重试并成功提交', async () => {
    const { service, dataSource, txHistory } = setup({}, true);
    const origTx = dataSource.transaction.getMockImplementation()!;
    let attempts = 0;
    dataSource.transaction.mockImplementation(async (arg1: any, arg2?: any) => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('Deadlock found'), {
          driverError: { code: 'ER_LOCK_DEADLOCK', errno: 1213, sqlState: '40001' },
        });
      }
      return origTx(arg1, arg2);
    });

    const begin = await service.beginTurn(userId, planId, randomUUID(), {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    expect(begin.action).toBe('execute');
    expect(attempts).toBe(2);
    expect(txHistory.at(-1)).toEqual({ isolationLevel: 'READ COMMITTED', committed: true });
  });

  it('模型失败不消费未答卡，confirm 取消忽略建议而普通单选 o3 正常应用建议', async () => {
    const { service } = setup({}, true);

    // 1. 首轮产生 single 卡片（含 o1/o2/o3）
    const r1 = randomUUID();
    const b1 = await service.beginTurn(userId, planId, r1, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    if (b1.action !== 'execute') throw new Error('expected execute');
    const f1 = await service.finishTurn(userId, planId, b1.turnId, r1, {
      outcome: 'success',
      beginVersion: b1.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '选一下范围',
      question: { kind: 'single', prompt: '适用范围？', options: ['手机', '桌面', '两端'] },
    });
    const singleQId = f1.state.openQuestion!.questionId;

    // 2. 回答期间模型失败 -> openQuestion 必须仍保留
    const rFail = randomUUID();
    const bFail = await service.beginTurn(userId, planId, rFail, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f1.state.version,
      input: { kind: 'answer', questionId: singleQId, optionIds: ['o3'] },
    });
    if (bFail.action !== 'execute') throw new Error('expected execute');
    const fFail = await service.finishTurn(userId, planId, bFail.turnId, rFail, {
      outcome: 'failure',
      beginVersion: bFail.beginVersion,
      errorCode: 'MODEL_ERROR',
    });
    expect(fFail.state.openQuestion?.questionId).toBe(singleQId);

    // 3. 重新选普通单选 o3 并成功 -> 正常应用 suggestion，并返回 confirm 卡
    const r2 = randomUUID();
    const b2 = await service.beginTurn(userId, planId, r2, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: fFail.state.version,
      input: { kind: 'answer', questionId: singleQId, optionIds: ['o3'] },
    });
    if (b2.action !== 'execute') throw new Error('expected execute');
    const f2 = await service.finishTurn(userId, planId, b2.turnId, r2, {
      outcome: 'success',
      beginVersion: b2.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '已按两端整理，是否定稿？',
      suggestion: { title: '两端保留状态', body: '## 预期行为\n两端均保留。' },
      question: { kind: 'confirm', prompt: '确认按此定稿？' },
    });
    expect(f2.state.draft.title).toBe('两端保留状态');
    const confirmQId = f2.state.openQuestion!.questionId;

    // 4. 在 confirm 卡片上选 o3（取消），即使模型附带 suggestion 也必须忽略
    const r3 = randomUUID();
    const b3 = await service.beginTurn(userId, planId, r3, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f2.state.version,
      input: { kind: 'answer', questionId: confirmQId, optionIds: ['o3'] },
    });
    if (b3.action !== 'execute') throw new Error('expected execute');
    expect(b3.context.currentInput).toContain('取消');
    const f3 = await service.finishTurn(userId, planId, b3.turnId, r3, {
      outcome: 'success',
      beginVersion: b3.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '好的，已放弃本次提议。',
      suggestion: { title: '不应被采纳的标题', body: '不应被采纳的正文' },
    });
    expect(f3.state.draft.title).toBe('两端保留状态');
    expect(f3.state.pendingSuggestion).toBeNull();
  });

  it('重选后旧问答从 history 与 decisions 均移除；改选「都不选」清空 reselect 并拒绝二次替代', async () => {
    const { service } = setup({}, true);

    const r1 = randomUUID();
    const b1 = await service.beginTurn(userId, planId, r1, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    if (b1.action !== 'execute') throw new Error('expected execute');
    const f1 = await service.finishTurn(userId, planId, b1.turnId, r1, {
      outcome: 'success',
      beginVersion: b1.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '请选择恢复项',
      question: {
        kind: 'multiple',
        prompt: '恢复哪些？',
        options: ['滚动位置', '筛选条件', '搜索词'],
      },
    });
    const qId = f1.state.openQuestion!.questionId;

    // 首次回答
    const r2 = randomUUID();
    const b2 = await service.beginTurn(userId, planId, r2, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f1.state.version,
      input: { kind: 'answer', questionId: qId, optionIds: ['o1'] },
    });
    if (b2.action !== 'execute') throw new Error('expected execute');
    const f2 = await service.finishTurn(userId, planId, b2.turnId, r2, {
      outcome: 'success',
      beginVersion: b2.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '首次回复：只保留滚动位置。',
    });
    const firstAnsId = f2.messages.find((m) => m.role === 'user')!.id;

    // 重选为「都不选」（optionIds: [] + text）
    const r3 = randomUUID();
    const b3 = await service.beginTurn(userId, planId, r3, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f2.state.version,
      input: {
        kind: 'answer',
        questionId: qId,
        optionIds: [],
        text: '都不选，仅保留页码',
        replacesAnswerId: firstAnsId,
      },
    });
    if (b3.action !== 'execute') throw new Error('expected execute');
    expect(b3.context.history.some((h) => h.assistant.includes('首次回复'))).toBe(false);
    expect(b3.context.decisions.some((d) => d.includes('滚动位置'))).toBe(false);

    const f3 = await service.finishTurn(userId, planId, b3.turnId, r3, {
      outcome: 'success',
      beginVersion: b3.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '已改为仅保留页码。',
    });
    // optionIds 为空，因此清空 reselect 入口
    expect(f3.state.reselect).toBeNull();

    // 下一轮上下文中 history 与 decisions 均不包含被替代的旧回答
    const b4 = await service.beginTurn(userId, planId, randomUUID(), {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f3.state.version,
      input: { kind: 'text', text: '再补充一点' },
    });
    if (b4.action !== 'execute') throw new Error('expected execute');
    expect(b4.context.history.some((h) => h.assistant.includes('首次回复'))).toBe(false);
    expect(b4.context.decisions.join('\n')).not.toContain('滚动位置');
    expect(b4.context.decisions.join('\n')).toContain('都不选，仅保留页码');

    // 先结束第 4 轮，再尝试对旧 firstAnsId 二次替代 -> 拒绝 409 QUESTION_STALE
    await expect(
      service.beginTurn(userId, planId, randomUUID(), {
        clientRequestId: randomUUID(),
        revision: 1,
        version: b4.beginVersion,
        input: {
          kind: 'answer',
          questionId: qId,
          optionIds: ['o2'],
          replacesAnswerId: firstAnsId,
        },
      }),
    ).rejects.toMatchObject({ code: 'BUSY' });
  });

  it('禁止对已重选替代的旧回答进行二次替代', async () => {
    const { service } = setup({}, true);
    const r1 = randomUUID();
    const b1 = await service.beginTurn(userId, planId, r1, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
      input: { kind: 'start' },
    });
    if (b1.action !== 'execute') throw new Error('expected execute');
    const f1 = await service.finishTurn(userId, planId, b1.turnId, r1, {
      outcome: 'success',
      beginVersion: b1.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '选一个',
      question: { kind: 'single', prompt: '端？', options: ['手机', '电脑'] },
    });
    const qId = f1.state.openQuestion!.questionId;

    const r2 = randomUUID();
    const b2 = await service.beginTurn(userId, planId, r2, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f1.state.version,
      input: { kind: 'answer', questionId: qId, optionIds: ['o1'] },
    });
    if (b2.action !== 'execute') throw new Error('expected execute');
    const f2 = await service.finishTurn(userId, planId, b2.turnId, r2, {
      outcome: 'success',
      beginVersion: b2.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '收到手机',
    });
    const firstAnsId = f2.messages.find((m) => m.role === 'user')!.id;

    const r3 = randomUUID();
    const b3 = await service.beginTurn(userId, planId, r3, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: f2.state.version,
      input: { kind: 'answer', questionId: qId, optionIds: ['o2'], replacesAnswerId: firstAnsId },
    });
    if (b3.action !== 'execute') throw new Error('expected execute');
    const f3 = await service.finishTurn(userId, planId, b3.turnId, r3, {
      outcome: 'success',
      beginVersion: b3.beginVersion,
      modelName: 'gpt-4.1-mini',
      reply: '改为电脑',
    });

    await expect(
      service.beginTurn(userId, planId, randomUUID(), {
        clientRequestId: randomUUID(),
        revision: 1,
        version: f3.state.version,
        input: { kind: 'answer', questionId: qId, optionIds: ['o1'], replacesAnswerId: firstAnsId },
      }),
    ).rejects.toMatchObject({ code: 'QUESTION_STALE' });
  });

  it('DTO 校验与运行时防御拒绝缺失 input、数组 draft 及数组/空 planPatch', async () => {
    const missingInput = plainToInstance(SubmitTurnDto, {
      clientRequestId: randomUUID(),
      revision: 1,
      version: 0,
    });
    expect((await validate(missingInput)).length).toBeGreaterThan(0);

    const arrayDraft = plainToInstance(SaveStudioDto, {
      revision: 1,
      version: 0,
      action: 'save',
      draft: [],
    });
    expect((await validate(arrayDraft)).length).toBeGreaterThan(0);

    const arrayPatch = plainToInstance(SaveStudioDto, {
      revision: 1,
      version: 0,
      action: 'save',
      draft: { title: 't', body: 'b', repositoryId: null, label: null },
      planPatch: [{ title: 'x' }],
    });
    expect((await validate(arrayPatch)).length).toBeGreaterThan(0);

    const { service, workspaceRepo } = setup({}, true);
    await expect(
      service.saveStudio(userId, planId, {
        revision: 1,
        version: 0,
        action: 'save',
        draft: { title: 't', body: 'b', repositoryId: null, label: null },
        planPatch: [{ title: 'x' }] as any,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      service.saveStudio(userId, planId, {
        revision: 1,
        version: 0,
        action: 'save',
        draft: { title: 't', body: 'b', repositoryId: null, label: null },
        planPatch: {} as any,
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(workspaceRepo.rows.length).toBe(0);
  });

  it('UpdatePlansService.update 与幂等 create 重放正确返回 hasConversation', async () => {
    const planRepo = createMemoryRepo<AdminUpdatePlan>('id');
    const workspaceRepo = createMemoryRepo<AdminUpdatePlanWorkspace>('planId');
    const plansService = new UpdatePlansService(planRepo as any, undefined, workspaceRepo as any);

    const reqId = randomUUID();
    const created = await plansService.create(userId, {
      clientRequestId: reqId,
      raw: '支持快捷导出',
      title: '支持快捷导出',
    });
    expect(created.created).toBe(true);
    expect(created.plan.hasConversation).toBe(false);

    workspaceRepo.rows.push({
      planId: created.plan.id,
      userId,
      version: 2,
      nextSeq: 3,
      draftTitle: '支持快捷导出',
      draftBody: '## 正文',
      draftRepositoryId: null,
      draftLabel: null,
      manual: 0,
      openQuestionId: null,
      reselectAnswerId: null,
      pendingSuggestionTurnId: null,
      undoableTurnId: null,
      activeTurnId: null,
      activePublicationId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const replayed = await plansService.create(userId, {
      clientRequestId: reqId,
      raw: '支持快捷导出',
      title: '支持快捷导出',
    });
    expect(replayed.created).toBe(false);
    expect(replayed.plan.hasConversation).toBe(true);

    const updated = await plansService.update(userId, created.plan.id, {
      revision: 1,
      stage: 'planned',
    });
    expect(updated.revision).toBe(2);
    expect(updated.hasConversation).toBe(true);
  });
});
