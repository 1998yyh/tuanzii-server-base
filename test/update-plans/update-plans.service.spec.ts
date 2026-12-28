import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AdminUpdatePlan } from '../../src/update-plans/entities/admin-update-plan.entity';
import {
  CreateUpdatePlanDto,
  QueryUpdatePlansDto,
  UpdateUpdatePlanDto,
} from '../../src/update-plans/dto/update-plans.dto';
import { UpdatePlansAdminGuard } from '../../src/update-plans/guards/update-plans-admin.guard';
import { UpdatePlansService } from '../../src/update-plans/update-plans.service';
import { UserRole } from '../../src/users/users.entity';

function createInMemoryPlanRepo() {
  const rows: AdminUpdatePlan[] = [];

  const applyFilter = (
    list: AdminUpdatePlan[],
    conds: Array<{ sql: string; params: Record<string, unknown> }>,
  ) => {
    return list.filter((row) => {
      for (const { sql, params } of conds) {
        if (sql.includes('plan.user_id = :userId') && row.userId !== params.userId) return false;
        if (sql.includes('plan.archived_at IS NULL') && row.archivedAt !== null) return false;
        if (sql.includes('plan.archived_at IS NOT NULL') && row.archivedAt === null) return false;
        if (sql.includes('plan.project = :project') && row.project !== params.project) return false;
        if (sql.includes('plan.level = :level') && row.level !== params.level) return false;
        if (
          sql.includes('plan.target_version = :targetVersion') &&
          row.targetVersion !== params.targetVersion
        ) {
          return false;
        }
        if (sql.includes('plan.stage = :stage') && row.stage !== params.stage) return false;
        if (sql.includes("LIKE :q ESCAPE '!'")) {
          const pattern = String(params.q);
          // Unescape simple %...% literal match for unit verification
          const inner = pattern
            .slice(1, -1)
            .replace(/!([!%_])/g, '$1')
            .toLowerCase();
          const haystack = [
            row.title,
            row.raw,
            row.goal,
            row.criteria,
            row.project,
            row.targetVersion ?? '',
          ]
            .join('\n')
            .toLowerCase();
          if (!haystack.includes(inner)) return false;
        }
        if (sql.includes('plan.updated_at < :cursorDate')) {
          const cursorDate = params.cursorDate as Date;
          const cursorId = String(params.cursorId);
          const rowTime = row.updatedAt.getTime();
          const curTime = cursorDate.getTime();
          if (!(rowTime < curTime || (rowTime === curTime && row.id < cursorId))) {
            return false;
          }
        }
      }
      return true;
    });
  };

  const repo = {
    rows,
    create: jest.fn((data: Partial<AdminUpdatePlan>) => ({ ...data }) as AdminUpdatePlan),
    save: jest.fn(async (entity: AdminUpdatePlan) => {
      const dup = rows.find(
        (r) =>
          r.userId === entity.userId &&
          r.clientRequestId === entity.clientRequestId &&
          r.id !== entity.id,
      );
      if (dup) {
        const err = new Error('Duplicate entry') as Error & { code?: string; errno?: number };
        err.code = 'ER_DUP_ENTRY';
        err.errno = 1062;
        throw err;
      }
      const idx = rows.findIndex((r) => r.id === entity.id);
      const stored = { ...entity };
      if (idx >= 0) rows[idx] = stored;
      else rows.push(stored);
      return { ...stored };
    }),
    findOne: jest.fn(async ({ where }: { where: Partial<AdminUpdatePlan> }) => {
      const found = rows.find((r) =>
        Object.entries(where).every(([k, v]) => r[k as keyof AdminUpdatePlan] === v),
      );
      return found ? { ...found } : null;
    }),
    createQueryBuilder: jest.fn(() => {
      const conds: Array<{ sql: string; params: Record<string, unknown> }> = [];
      let selectMode: 'entities' | 'counts' | 'projects' | 'versions' = 'entities';
      let takeLimit: number | undefined;
      let updatePatch: Record<string, unknown> | null = null;
      let updateWhere: { id: string; userId: string; revision: number } | null = null;

      const qb = {
        select(expr: string) {
          if (expr === 'plan.stage') selectMode = 'counts';
          if (expr === 'DISTINCT plan.project') selectMode = 'projects';
          if (expr === 'DISTINCT plan.target_version') selectMode = 'versions';
          return qb;
        },
        addSelect() {
          return qb;
        },
        where(sql: string, params: Record<string, unknown> = {}) {
          if (updatePatch) {
            updateWhere = params as { id: string; userId: string; revision: number };
          } else {
            conds.push({ sql, params });
          }
          return qb;
        },
        andWhere(sql: string, params: Record<string, unknown> = {}) {
          conds.push({ sql, params });
          return qb;
        },
        groupBy() {
          return qb;
        },
        orderBy() {
          return qb;
        },
        addOrderBy() {
          return qb;
        },
        take(n: number) {
          takeLimit = n;
          return qb;
        },
        update() {
          updatePatch = {};
          return qb;
        },
        set(patch: Record<string, unknown>) {
          updatePatch = patch;
          return qb;
        },
        async execute() {
          if (!updatePatch || !updateWhere) return { affected: 0 };
          const target = rows.find(
            (r) =>
              r.id === updateWhere!.id &&
              r.userId === updateWhere!.userId &&
              r.revision === updateWhere!.revision,
          );
          if (!target) return { affected: 0 };
          for (const [k, v] of Object.entries(updatePatch)) {
            if (k === 'revision' && typeof v === 'function') {
              target.revision += 1;
            } else {
              (target as unknown as Record<string, unknown>)[k] = v;
            }
          }
          return { affected: 1 };
        },
        async getRawMany() {
          const filtered = applyFilter(rows, conds);
          if (selectMode === 'counts') {
            const map = new Map<string, number>();
            for (const row of filtered) {
              map.set(row.stage, (map.get(row.stage) ?? 0) + 1);
            }
            return [...map.entries()].map(([stage, cnt]) => ({ stage, cnt: String(cnt) }));
          }
          if (selectMode === 'projects') {
            const set = [...new Set(filtered.map((r) => r.project))].sort();
            return set.map((project) => ({ project }));
          }
          if (selectMode === 'versions') {
            const set = [
              ...new Set(filtered.map((r) => r.targetVersion).filter(Boolean) as string[]),
            ]
              .sort()
              .reverse();
            return set.map((targetVersion) => ({ targetVersion }));
          }
          return [];
        },
        async getMany() {
          const filtered = applyFilter(rows, conds).sort((a, b) => {
            const diff = b.updatedAt.getTime() - a.updatedAt.getTime();
            return diff !== 0 ? diff : b.id.localeCompare(a.id);
          });
          const sliced = takeLimit !== undefined ? filtered.slice(0, takeLimit) : filtered;
          return sliced.map((r) => ({ ...r }));
        },
      };
      return qb;
    }),
  };
  return repo;
}

describe('UpdatePlansAdminGuard', () => {
  const guard = new UpdatePlansAdminGuard();
  const makeCtx = (role?: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ user: role ? { id: 'u1', role } : undefined }),
      }),
    }) as never;

  it('允许管理员访问，拒绝普通用户和未注入角色', () => {
    expect(guard.canActivate(makeCtx(UserRole.ADMIN))).toBe(true);
    expect(() => guard.canActivate(makeCtx(UserRole.USER))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(makeCtx())).toThrow(ForbiddenException);
  });
});

describe('UpdatePlans DTO 校验', () => {
  it('archived 严格解析 true/false，拒绝非布尔字符串', async () => {
    const qFalse = plainToInstance(QueryUpdatePlansDto, { archived: 'false' });
    expect(qFalse.archived).toBe(false);
    expect(await validate(qFalse)).toHaveLength(0);

    const qTrue = plainToInstance(QueryUpdatePlansDto, { archived: 'true' });
    expect(qTrue.archived).toBe(true);
    expect(await validate(qTrue)).toHaveLength(0);

    const qInvalid = plainToInstance(QueryUpdatePlansDto, { archived: 'yes' });
    expect((await validate(qInvalid)).length).toBeGreaterThan(0);
  });

  it('创建与更新 DTO 校验必填字段与格式', async () => {
    const badCreate = plainToInstance(CreateUpdatePlanDto, {
      clientRequestId: 'not-uuid',
      raw: '   ',
    });
    expect((await validate(badCreate)).length).toBeGreaterThan(0);

    const okUpdate = plainToInstance(UpdateUpdatePlanDto, {
      revision: 1,
      targetVersion: null,
    });
    expect(await validate(okUpdate)).toHaveLength(0);

    // 除 targetVersion 外，显式传 null 均必须拒绝（400）
    const nullGoalCreate = plainToInstance(CreateUpdatePlanDto, {
      clientRequestId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      raw: '有效原话',
      goal: null,
    });
    expect((await validate(nullGoalCreate)).length).toBeGreaterThan(0);

    for (const badPayload of [
      { revision: 1, goal: null },
      { revision: 1, project: null },
      { revision: 1, archived: null },
      { revision: 1, title: null },
      { revision: 1, stage: null },
      { revision: 1, level: null },
    ]) {
      const dto = plainToInstance(UpdateUpdatePlanDto, badPayload);
      expect((await validate(dto)).length).toBeGreaterThan(0);
    }
  });
});

describe('UpdatePlansService', () => {
  const adminA = '11111111-1111-4111-8111-111111111111';
  const adminB = '22222222-2222-4222-8222-222222222222';
  const req1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const req2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  let repo: ReturnType<typeof createInMemoryPlanRepo>;
  let service: UpdatePlansService;

  beforeEach(() => {
    repo = createInMemoryPlanRepo();
    service = new UpdatePlansService(repo as never);
  });

  it('创建计划自动提取首行标题，同请求号同内容安全重放，不同内容返回 409', async () => {
    const first = await service.create(adminA, {
      clientRequestId: req1,
      raw: '\n  手机看日志，关掉详情后别回到最上面。\n第二行补充说明',
      project: '团子 Admin',
    });
    expect(first.created).toBe(true);
    expect(first.plan.revision).toBe(1);
    expect(first.plan.title).toBe('手机看日志，关掉详情后别回到最上面。');
    expect(first.plan.stage).toBe('inbox');
    expect(first.plan.level).toBe('unset');

    const replay = await service.create(adminA, {
      clientRequestId: req1,
      raw: '手机看日志，关掉详情后别回到最上面。\n第二行补充说明',
      project: '团子 Admin',
    });
    expect(replay.created).toBe(false);
    expect(replay.plan.id).toBe(first.plan.id);

    await expect(
      service.create(adminA, {
        clientRequestId: req1,
        raw: '完全不同的原话',
        project: '团子 Admin',
      }),
    ).rejects.toThrow(ConflictException);
  });

  it('账号隔离：其他管理员查不到详情也改不了记录（404）', async () => {
    const { plan } = await service.create(adminA, {
      clientRequestId: req1,
      raw: '仅 adminA 可见的计划',
    });

    await expect(service.findOne(adminB, plan.id)).rejects.toThrow(NotFoundException);
    await expect(
      service.update(adminB, plan.id, { revision: 1, stage: 'planned' }),
    ).rejects.toThrow(NotFoundException);
  });

  it('编辑、拖动、归档与恢复保持乐观锁和原状态', async () => {
    const { plan } = await service.create(adminA, {
      clientRequestId: req1,
      raw: '日志筛选保留',
    });

    await expect(service.update(adminA, plan.id, { revision: 1 })).rejects.toThrow(
      BadRequestException,
    );

    const moved = await service.update(adminA, plan.id, {
      revision: 1,
      stage: 'in_progress',
      targetVersion: 'v2.4.0',
    });
    expect(moved.revision).toBe(2);
    expect(moved.stage).toBe('in_progress');
    expect(moved.targetVersion).toBe('v2.4.0');

    // 旧修订号冲突
    await expect(
      service.update(adminA, plan.id, { revision: 1, stage: 'released' }),
    ).rejects.toThrow(ConflictException);

    // 归档保留原 stage
    const archived = await service.update(adminA, plan.id, { revision: 2, archived: true });
    expect(archived.revision).toBe(3);
    expect(archived.stage).toBe('in_progress');
    expect(archived.archivedAt).not.toBeNull();

    // 编辑已归档条目不会隐式恢复，清空目标版本传 null
    const editedArchived = await service.update(adminA, plan.id, {
      revision: 3,
      targetVersion: null,
      title: '',
    });
    expect(editedArchived.revision).toBe(4);
    expect(editedArchived.archivedAt).not.toBeNull();
    expect(editedArchived.targetVersion).toBeNull();
    expect(editedArchived.title).toBe('日志筛选保留');

    // 恢复回到原 stage
    const restored = await service.update(adminA, plan.id, { revision: 4, archived: false });
    expect(restored.revision).toBe(5);
    expect(restored.archivedAt).toBeNull();
    expect(restored.stage).toBe('in_progress');
  });

  it('清单和看板共享筛选与状态计数，看板默认四列且暂缓有数据时显示，游标校验筛选条件', async () => {
    const p1 = await service.create(adminA, {
      clientRequestId: req1,
      raw: '百分比 100% 与下划线 foo_bar 搜索测试',
      project: '团子 Admin',
      stage: 'inbox',
    });
    // Ensure distinct updatedAt for stable pagination
    repo.rows[0].updatedAt = new Date('2026-12-23T01:00:00.000Z');

    const p2 = await service.create(adminA, {
      clientRequestId: req2,
      raw: '第二条计划',
      project: 'Agent',
      stage: 'planned',
      targetVersion: 'v1.2.0',
    });
    repo.rows[1].updatedAt = new Date('2026-12-23T02:00:00.000Z');

    // 看板默认 4 列（无 paused）
    const board = await service.getBoard(adminA, {});
    expect(board.lanes.map((l) => l.stage)).toEqual([
      'inbox',
      'planned',
      'in_progress',
      'released',
    ]);
    expect(board.counts.inbox).toBe(1);
    expect(board.counts.planned).toBe(1);
    expect(board.total).toBe(2);
    expect(board.versions).toEqual(['v1.2.0']);

    // 筛选 stage=planned 时，counts 仍保留 inbox=1，total=1
    const filteredList = await service.list(adminA, { stage: 'planned' });
    expect(filteredList.total).toBe(1);
    expect(filteredList.counts.inbox).toBe(1);
    expect(filteredList.counts.planned).toBe(1);

    // 字面量搜索 % 和 _
    const literalSearch = await service.list(adminA, { q: '100%' });
    expect(literalSearch.items.map((i) => i.id)).toEqual([p1.plan.id]);

    // 游标分页与筛选变更校验
    const page1 = await service.list(adminA, { limit: 1 });
    expect(page1.items.map((i) => i.id)).toEqual([p2.plan.id]);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await service.list(adminA, { limit: 1, cursor: page1.nextCursor! });
    expect(page2.items.map((i) => i.id)).toEqual([p1.plan.id]);
    expect(page2.nextCursor).toBeNull();

    await expect(
      service.list(adminA, { limit: 1, stage: 'inbox', cursor: page1.nextCursor! }),
    ).rejects.toThrow(BadRequestException);

    // 挪一条到 paused 后看板出现第五列
    await service.update(adminA, p1.plan.id, { revision: 1, stage: 'paused' });
    const boardWithPaused = await service.getBoard(adminA, {});
    expect(boardWithPaused.lanes.map((l) => l.stage)).toEqual([
      'inbox',
      'planned',
      'in_progress',
      'released',
      'paused',
    ]);
    // 移除 PRESET_PROJECTS 后，projects 仅返回实际存在的非「未分类」项目
    expect(boardWithPaused.projects).toEqual(['Agent', '团子 Admin']);
  });
});

describe('UpdatePlansService 自定义项目与 Issue 过滤', () => {
  const adminA = '11111111-1111-4111-8111-111111111111';
  const req1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const req2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('projects 合并自定义配置与历史计划（排除写死预设），hasIssue 与 #编号搜索排除 inaccessible 私有快照', async () => {
    const planRepo = createInMemoryPlanRepo();
    const capturedConds: Array<{ sql: string; params: Record<string, unknown> }> = [];
    const origCreateQb = planRepo.createQueryBuilder;
    planRepo.createQueryBuilder = jest.fn(() => {
      const qb = origCreateQb();
      const origAndWhere = qb.andWhere.bind(qb);
      qb.andWhere = (sql: string, params: Record<string, unknown> = {}) => {
        capturedConds.push({ sql, params });
        return origAndWhere(sql, params);
      };
      return qb;
    });

    const repoDefaults = [
      {
        userId: adminA,
        project: '小程序',
        repositoryId: null,
        version: 1,
        createdAt: new Date('2026-12-25T01:00:00.000Z'),
        updatedAt: new Date('2026-12-25T01:00:00.000Z'),
      },
    ];
    const issues = [
      {
        id: '11111111-2222-4333-8444-555555555555',
        userId: adminA,
        planId: '',
        source: 'existing',
        repositoryId: '100001',
        repositoryName: '1998yyh/tuanzi-admin',
        githubIssueId: '9001',
        issueNumber: 128,
        issueTitle: '私有问题标题不应泄露',
        issueState: 'open',
        issueLabels: ['bug'],
        htmlUrl: 'https://github.com/1998yyh/tuanzi-admin/issues/128',
        remoteUpdatedAt: new Date('2026-12-25T02:00:00.000Z'),
        etag: '"etag-1"',
        syncVersion: 1,
        syncStatus: 'inaccessible',
        lastSyncedAt: new Date('2026-12-25T02:00:00.000Z'),
        lastCheckedAt: new Date('2026-12-25T02:00:00.000Z'),
        createdAt: new Date('2026-12-25T02:00:00.000Z'),
      },
    ];

    const service = new UpdatePlansService(
      planRepo as never,
      undefined,
      undefined,
      { find: jest.fn(async () => repoDefaults) } as never,
      {
        find: jest.fn(async () => issues.filter((i) => i.planId)),
      } as never,
    );

    const p1 = await service.create(adminA, {
      clientRequestId: req1,
      raw: '旧项目计划',
      project: '历史项目',
    });
    issues[0].planId = p1.plan.id;

    await service.create(adminA, {
      clientRequestId: req2,
      raw: '未分类计划',
      project: '未分类',
    });

    const list = await service.list(adminA, { hasIssue: true, q: '#128' });
    // projects 不再包含写死的「小肥鱼」「寻势」「Agent」
    expect(list.projects).toEqual(['小程序', '历史项目']);
    // SQL 必须携带 hasIssue EXISTS 与 sync_status <> 'inaccessible'
    expect(
      capturedConds.some((c) => c.sql.includes('EXISTS (SELECT 1 FROM admin_update_plan_issues')),
    ).toBe(true);
    expect(
      capturedConds.some(
        (c) => c.sql.includes("p_iss.sync_status <> 'inaccessible'") && c.params.qIssueNum === 128,
      ),
    ).toBe(true);

    // 不带 q 过滤时核对失权私有快照摘要脱敏投影
    const allList = await service.list(adminA, {});
    const linkedItem = allList.items.find((i) => i.id === p1.plan.id);
    expect(linkedItem?.issue).toEqual({
      linkId: issues[0].id,
      syncStatus: 'inaccessible',
      lastSyncedAt: issues[0].lastSyncedAt.toISOString(),
    });
  });

  it('hasIssue DTO 严格解析 true/false', async () => {
    const ok = plainToInstance(QueryUpdatePlansDto, { hasIssue: 'true' });
    expect(ok.hasIssue).toBe(true);
    expect(await validate(ok)).toHaveLength(0);

    const bad = plainToInstance(QueryUpdatePlansDto, { hasIssue: 'maybe' });
    expect((await validate(bad)).length).toBeGreaterThan(0);
  });
});
