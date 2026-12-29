import { randomUUID } from 'node:crypto';
import { isDate } from 'node:util/types';
import { FindOperator } from 'typeorm';
import { decrypt } from '../../src/common/utils/crypto.util';
import { AdminUpdatePlan } from '../../src/update-plans/entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from '../../src/update-plans/entities/admin-update-plan-workspace.entity';
import { AdminUpdatePlanTurn } from '../../src/update-plans/entities/admin-update-plan-turn.entity';
import { AdminUpdatePlanMessage } from '../../src/update-plans/entities/admin-update-plan-message.entity';
import { AdminUpdatePlanGitHubConfig } from '../../src/update-plans/entities/admin-update-plan-github-config.entity';
import { AdminUpdatePlanRepository } from '../../src/update-plans/entities/admin-update-plan-repository.entity';
import { AdminUpdatePlanRepoDefault } from '../../src/update-plans/entities/admin-update-plan-repo-default.entity';
import { AdminUpdatePlanIssue } from '../../src/update-plans/entities/admin-update-plan-issue.entity';
import { AdminUpdatePlanPublication } from '../../src/update-plans/entities/admin-update-plan-publication.entity';
import { UpdatePlanStudioService } from '../../src/update-plans/studio/update-plan-studio.service';
import {
  UpdatePlanGitHubService,
  maskGitHubToken,
} from '../../src/update-plans/github/update-plan-github.service';
import type {
  GitHubRestClient,
  GitHubRestResponse,
} from '../../src/update-plans/github/github-rest.client';
import { StudioHttpException } from '../../src/update-plans/studio/studio-errors';

function matchCond(val: unknown, cond: unknown): boolean {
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

function createMemRepo<T extends Record<string, any>>(keyFields: Array<keyof T>) {
  const rows: T[] = [];
  const sameKey = (a: T, b: Partial<T>) => keyFields.every((k) => a[k] === b[k]);

  return {
    rows,
    snapshot: () => rows.map((r) => structuredClone(r)),
    restore: (snap: T[]) => {
      rows.length = 0;
      rows.push(...snap.map((r) => structuredClone(r)));
    },
    create: jest.fn((data: Partial<T>) => ({ ...data }) as T),
    insert: jest.fn(async (entity: T) => {
      if (rows.some((row) => sameKey(row, entity)))
        throw Object.assign(new Error('duplicate'), { errno: 1062 });
      rows.push({ ...entity });
    }),
    save: jest.fn(async (entity: T) => {
      const idx = rows.findIndex((r) => sameKey(r, entity));
      const stored = { ...entity };
      if (idx >= 0) rows[idx] = stored;
      else rows.push(stored);
      return { ...stored };
    }),
    update: jest.fn(async (where: Record<string, unknown>, changes: Record<string, unknown>) => {
      let affected = 0;
      for (const row of rows) {
        if (!Object.entries(where).every(([k, v]) => matchCond(row[k], v))) continue;
        affected += 1;
        for (const [key, value] of Object.entries(changes)) {
          Object.assign(row, { [key]: typeof value === 'function' ? row[key] + 1 : value });
        }
      }
      return { affected };
    }),
    delete: jest.fn(async (where: Partial<T>) => {
      const before = rows.length;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        if (Object.entries(where).every(([k, v]) => matchCond(rows[i][k], v))) {
          rows.splice(i, 1);
        }
      }
      return { affected: before - rows.length };
    }),
    findOne: jest.fn(async ({ where }: { where: Record<string, unknown> }) => {
      const found = rows.find((r) => Object.entries(where).every(([k, v]) => matchCond(r[k], v)));
      return found ? { ...found } : null;
    }),
    find: jest.fn(
      async ({
        where = {},
        order,
      }: { where?: Record<string, unknown>; order?: Record<string, 'ASC' | 'DESC'> } = {}) => {
        let list = rows.filter((r) => Object.entries(where).every(([k, v]) => matchCond(r[k], v)));
        if (order) {
          const entries = Object.entries(order);
          list = [...list].sort((a, b) => {
            for (const [k, dir] of entries) {
              const av = a[k];
              const bv = b[k];
              let cmp = 0;
              // 事务回滚后的 structuredClone 日期可能来自 Jest 沙箱之外。
              if (isDate(av) && isDate(bv)) cmp = av.getTime() - bv.getTime();
              else cmp = String(av).localeCompare(String(bv));
              if (cmp !== 0) return dir === 'DESC' ? -cmp : cmp;
            }
            return 0;
          });
        }
        return list.map((r) => ({ ...r }));
      },
    ),
    createQueryBuilder: jest.fn(() => {
      const qb: {
        select: jest.Mock;
        where: jest.Mock;
        orderBy: jest.Mock;
        getRawMany: jest.Mock;
      } = {
        select: jest.fn(() => qb),
        where: jest.fn(() => qb),
        orderBy: jest.fn(() => qb),
        getRawMany: jest.fn(async () => {
          const set = [...new Set(rows.map((r) => r.project).filter(Boolean))].sort();
          return set.map((project) => ({ project }));
        }),
      };
      return qb;
    }),
  };
}

function okRes<T>(data: T, extra: Partial<GitHubRestResponse<T>> = {}): GitHubRestResponse<T> {
  return {
    status: 200,
    data,
    etag: '"etag-v1"',
    hasNextPage: false,
    retryAfterSeconds: null,
    isRateLimited: false,
    errorCode: null,
    errorMessage: null,
    ...extra,
  };
}

describe('UpdatePlanGitHubService', () => {
  const encKey = '0123456789abcdef'.repeat(4);
  const userA = '11111111-1111-4111-8111-111111111111';
  const planId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const samplePat = 'github_pat_11A9XYZ0123456789abcdefghijklmnopqrstuvwxyz8f2c';

  function setup() {
    const planRepo = createMemRepo<AdminUpdatePlan>(['id']);
    const workspaceRepo = createMemRepo<AdminUpdatePlanWorkspace>(['planId']);
    const turnRepo = createMemRepo<AdminUpdatePlanTurn>(['id']);
    const messageRepo = createMemRepo<AdminUpdatePlanMessage>(['id']);
    const configRepo = createMemRepo<AdminUpdatePlanGitHubConfig>(['userId']);
    const githubRepoRepo = createMemRepo<AdminUpdatePlanRepository>(['userId', 'repositoryId']);
    const repoDefaultRepo = createMemRepo<AdminUpdatePlanRepoDefault>(['userId', 'project']);
    const issueRepo = createMemRepo<AdminUpdatePlanIssue>(['id']);
    const publicationRepo = createMemRepo<AdminUpdatePlanPublication>(['id']);

    const repoMap = new Map<unknown, ReturnType<typeof createMemRepo<any>>>([
      [AdminUpdatePlan, planRepo],
      [AdminUpdatePlanWorkspace, workspaceRepo],
      [AdminUpdatePlanTurn, turnRepo],
      [AdminUpdatePlanMessage, messageRepo],
      [AdminUpdatePlanGitHubConfig, configRepo],
      [AdminUpdatePlanRepository, githubRepoRepo],
      [AdminUpdatePlanRepoDefault, repoDefaultRepo],
      [AdminUpdatePlanIssue, issueRepo],
      [AdminUpdatePlanPublication, publicationRepo],
    ]);

    const dataSource = {
      transaction: jest.fn(async (arg1: any, arg2?: any) => {
        const cb = typeof arg1 === 'function' ? arg1 : arg2;
        const snaps = [...repoMap.values()].map((r) => [r, r.snapshot()] as const);
        const manager = {
          getRepository: (entity: unknown) => {
            const found = repoMap.get(entity);
            if (!found) throw new Error(`Unknown entity ${String(entity)}`);
            return found;
          },
        };
        try {
          return await cb(manager);
        } catch (err) {
          for (const [r, snap] of snaps) r.restore(snap);
          throw err;
        }
      }),
    };

    const now = new Date('2026-12-25T08:00:00.000Z');
    planRepo.rows.push({
      id: planId,
      userId: userA,
      clientRequestId: randomUUID(),
      createDigest: 'a'.repeat(64),
      raw: '手机端返回列表保留滚动位置',
      title: '手机端返回保留位置',
      goal: '返回时停在原位置',
      criteria: '筛选条件也不丢',
      project: '团子 Admin',
      stage: 'inbox',
      level: 'unset',
      targetVersion: null,
      revision: 1,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    const mockClient: {
      verifyViewer: jest.Mock;
      listViewerRepositories: jest.Mock;
      getRepository: jest.Mock;
      getLabel: jest.Mock;
      listLabels: jest.Mock;
      getIssue: jest.Mock;
      listRecentIssues: jest.Mock;
      searchIssuesByTitle: jest.Mock;
      createIssue: jest.Mock;
    } = {
      verifyViewer: jest.fn(async () => okRes({ login: '1998yyh', id: 1 })),
      listViewerRepositories: jest.fn(async () => okRes([])),
      getRepository: jest.fn(async () =>
        okRes({
          id: 100001,
          full_name: '1998yyh/tuanzi-admin',
          private: true,
          visibility: 'private',
          has_issues: true,
          archived: false,
          disabled: false,
          // 模拟 Fine-grained PAT（仅授 Issues: Read and write，Contents: No access）
          permissions: { admin: false, push: false, pull: true },
        }),
      ),
      listLabels: jest.fn(async () => okRes([{ name: 'bug' }, { name: 'documentation' }])),
      getLabel: jest.fn(async (_token, _owner, _repo, name) => okRes({ name })),
      getIssue: jest.fn(async () =>
        okRes({
          id: 900128,
          number: 128,
          title: '已有 Issue 标题',
          body: '远端正文内容',
          state: 'open',
          html_url: 'https://github.com/1998yyh/tuanzi-admin/issues/128',
          updated_at: '2026-12-25T08:00:00.000Z',
          created_at: '2026-12-24T08:00:00.000Z',
          labels: [{ name: 'bug' }],
          user: { login: '1998yyh' },
        }),
      ),
      listRecentIssues: jest.fn(async () => okRes([])),
      searchIssuesByTitle: jest.fn(async () =>
        okRes({ total_count: 0, incomplete_results: false, items: [] }),
      ),
      createIssue: jest.fn(async () =>
        okRes(
          {
            id: 900201,
            number: 201,
            title: '手机端返回保留位置',
            body: '## 预期行为\n返回时停在原位置',
            state: 'open',
            html_url: 'https://github.com/1998yyh/tuanzi-admin/issues/201',
            updated_at: '2026-12-25T08:10:00.000Z',
            created_at: '2026-12-25T08:10:00.000Z',
            labels: [],
            user: { login: '1998yyh' },
          },
          { status: 201 },
        ),
      ),
    };

    const studioService = new UpdatePlanStudioService(
      planRepo as any,
      workspaceRepo as any,
      turnRepo as any,
      messageRepo as any,
      dataSource as any,
      issueRepo as any,
      publicationRepo as any,
      repoDefaultRepo as any,
      githubRepoRepo as any,
    );

    const service = new UpdatePlanGitHubService(
      planRepo as any,
      workspaceRepo as any,
      configRepo as any,
      githubRepoRepo as any,
      repoDefaultRepo as any,
      issueRepo as any,
      publicationRepo as any,
      mockClient as unknown as GitHubRestClient,
      studioService,
      encKey,
      dataSource as any,
    );

    return {
      service,
      studioService,
      mockClient,
      planRepo,
      workspaceRepo,
      configRepo,
      githubRepoRepo,
      repoDefaultRepo,
      issueRepo,
      publicationRepo,
    };
  }

  it('只用本人令牌分页列出仓库，过滤异常条目和多余字段，不修改已关联仓库或配置版本', async () => {
    const ctx = setup();
    const settings = await ctx.service.saveToken(userA, { token: samplePat });
    await expect(ctx.service.listRepositories(randomUUID())).rejects.toMatchObject({
      code: 'TOKEN_REQUIRED',
    });
    expect(ctx.mockClient.listViewerRepositories).not.toHaveBeenCalled();
    ctx.mockClient.listViewerRepositories.mockResolvedValueOnce(
      okRes(
        [
          {
            id: 1,
            full_name: 'team/app',
            private: true,
            has_issues: true,
            permissions: { push: false },
            description: samplePat,
          },
          {
            id: 2,
            full_name: 'team/old',
            visibility: 'internal',
            has_issues: true,
            archived: true,
          },
          { id: 3, full_name: 'team/site', visibility: 'public', has_issues: false },
          {
            id: 4,
            full_name: 'team/disabled',
            visibility: 'public',
            has_issues: true,
            disabled: true,
          },
          { id: 5, full_name: 'not/a/repo', private: false },
          { id: 6, full_name: 'team/invalid' },
          { id: Number.MAX_SAFE_INTEGER + 1, full_name: 'team/invalid', private: true },
          null,
        ],
        { hasNextPage: true },
      ),
    );
    const page = await ctx.service.listRepositories(userA, 2);
    expect(ctx.mockClient.listViewerRepositories).toHaveBeenCalledWith(samplePat, 2);
    expect(page).toEqual({
      items: [
        { repositoryId: '1', fullName: 'team/app', visibility: 'private', canCreate: true },
        { repositoryId: '2', fullName: 'team/old', visibility: 'internal', canCreate: false },
        { repositoryId: '3', fullName: 'team/site', visibility: 'public', canCreate: false },
        { repositoryId: '4', fullName: 'team/disabled', visibility: 'public', canCreate: false },
      ],
      nextPage: 3,
    });
    expect(await ctx.service.listRepositories(userA, 3)).toEqual({ items: [], nextPage: null });
    expect(await ctx.service.getSettings(userA)).toEqual(settings);
    expect(ctx.mockClient.getRepository).not.toHaveBeenCalled();
  });

  it('加载仓库过程中清除令牌，不再返回旧令牌读取的仓库', async () => {
    const ctx = setup();
    await ctx.service.saveToken(userA, { token: samplePat });
    ctx.mockClient.listViewerRepositories.mockImplementationOnce(async () => {
      await ctx.service.clearToken(userA, {});
      return okRes([{ id: 1, full_name: 'team/private', private: true }]);
    });
    await expect(ctx.service.listRepositories(userA)).rejects.toMatchObject({
      code: 'STALE_VERSION',
    });
  });

  it('仓库列表区分权限、限流和异常响应，失败不影响已绑定令牌', async () => {
    const ctx = setup();
    const settings = await ctx.service.saveToken(userA, { token: samplePat });
    ctx.mockClient.listViewerRepositories
      .mockResolvedValueOnce(okRes(null, { status: 403 }))
      .mockResolvedValueOnce(
        okRes(null, { status: 403, isRateLimited: true, retryAfterSeconds: 10 }),
      )
      .mockResolvedValueOnce(okRes(null, { status: 401 }))
      .mockResolvedValueOnce(okRes({ items: [] }));
    await expect(ctx.service.listRepositories(userA)).rejects.toMatchObject({
      code: 'GITHUB_FORBIDDEN',
      message: expect.stringContaining('Metadata'),
    });
    await expect(ctx.service.listRepositories(userA)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      meta: { retryAfterSeconds: 10 },
    });
    await expect(ctx.service.listRepositories(userA)).rejects.toMatchObject({
      code: 'GITHUB_TOKEN_INVALID',
    });
    await expect(ctx.service.listRepositories(userA)).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
    expect(await ctx.service.getSettings(userA)).toEqual(settings);
  });

  it('快捷取消只影响当前账号的空闲仓库，且只递增一次设置版本', async () => {
    const ctx = setup();
    await ctx.service.saveToken(userA, { token: samplePat });
    const before = await ctx.service.addRepository(userA, { input: '1998yyh/tuanzi-admin' });
    const other = randomUUID();
    await ctx.service.saveToken(other, { token: samplePat });
    await ctx.service.addRepository(other, { input: '1998yyh/tuanzi-admin' });
    const otherSettings = await ctx.service.saveProjectsAndDefaults(other, {
      items: [{ project: '其他用户的项目', repositoryId: '100001' }],
    });
    const after = await ctx.service.removeRepository(userA, '100001', { onlyIfUnused: true });
    expect(after.repositories).toEqual([]);
    expect(after.configVersion).toBe(before.configVersion + 1);
    expect(await ctx.service.getSettings(other)).toEqual(otherSettings);
    await expect(
      ctx.service.removeRepository(userA, '100001', { onlyIfUnused: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await ctx.service.getSettings(userA)).toEqual(after);
  });

  it('快捷取消保护草稿的仓库和标签，并优先拦截处理中的对话', async () => {
    const ctx = setup();
    await ctx.service.saveToken(userA, { token: samplePat });
    const before = await ctx.service.addRepository(userA, { input: '1998yyh/tuanzi-admin' });
    await ctx.studioService.saveStudio(userA, planId, {
      revision: 1,
      version: 0,
      action: 'save',
      draft: { title: '草稿', body: '正文', repositoryId: '100001', label: 'bug' },
    });
    const remove = () => ctx.service.removeRepository(userA, '100001', { onlyIfUnused: true });
    await expect(remove()).rejects.toMatchObject({
      code: 'REPO_IN_USE',
      message: expect.stringContaining('1 份草稿'),
    });
    expect(ctx.workspaceRepo.rows[0]).toMatchObject({
      draftRepositoryId: '100001',
      draftLabel: 'bug',
    });
    ctx.workspaceRepo.rows[0].activeTurnId = randomUUID();
    await expect(remove()).rejects.toMatchObject({ code: 'BUSY' });
    await expect(ctx.service.removeRepository(userA, '100001')).rejects.toMatchObject({
      code: 'BUSY',
    });
    expect(await ctx.service.getSettings(userA)).toEqual(before);
    expect(ctx.githubRepoRepo.delete).not.toHaveBeenCalled();
  });

  it('Token 使用 AES-256-GCM 加密存库并仅回显脱敏掩码，Fine-grained PAT permissions.push=false 时 canCreate 仍为 true', async () => {
    const ctx = setup();
    const initial = await ctx.service.getSettings(userA);
    // 全新升级未配置过项目时自动带出存量计划中的项目
    expect(initial.defaults.map((d) => d.project)).toEqual(['团子 Admin']);

    const bound = await ctx.service.saveToken(userA, { token: samplePat });
    expect(bound.tokenConfigured).toBe(true);
    expect(bound.githubLogin).toBe('1998yyh');
    expect(bound.tokenMasked).toBe(maskGitHubToken(samplePat));
    expect(bound.tokenMasked).not.toContain('abcdefghijklmnopqrstuvwxyz');
    expect(decrypt(ctx.configRepo.rows[0].tokenEncrypted!, encKey)).toBe(samplePat);

    const added = await ctx.service.addRepository(userA, {
      input: 'https://github.com/1998yyh/tuanzi-admin.git',
    });
    expect(added.repositories).toEqual([
      {
        repositoryId: '100001',
        fullName: '1998yyh/tuanzi-admin',
        visibility: 'private',
        canCreate: true,
      },
    ]);

    // 保存自定义项目并绑定默认仓库，验证顺序保持
    const savedProjects = await ctx.service.saveProjectsAndDefaults(userA, {
      items: [
        { project: '小程序', repositoryId: null },
        { project: '团子 Admin', repositoryId: '100001' },
      ],
    });
    expect(savedProjects.defaults.map((d) => d.project)).toEqual(['小程序', '团子 Admin']);
    await expect(
      ctx.service.removeRepository(userA, '100001', { onlyIfUnused: true }),
    ).rejects.toMatchObject({
      code: 'REPO_IN_USE',
      message: expect.stringContaining('1 个项目'),
    });
    expect(await ctx.service.getSettings(userA)).toEqual(savedProjects);

    // 拒绝「未分类」与重复项目
    await expect(
      ctx.service.saveProjectsAndDefaults(userA, {
        items: [{ project: '未分类', repositoryId: null }],
      }),
    ).rejects.toThrow(StudioHttpException);
    await expect(
      ctx.service.saveProjectsAndDefaults(userA, {
        items: [
          { project: 'Admin', repositoryId: null },
          { project: 'admin', repositoryId: null },
        ],
      }),
    ).rejects.toThrow(StudioHttpException);

    // 移除仓库会清理默认映射和未关联草稿
    await ctx.studioService.saveStudio(userA, planId, {
      revision: 1,
      version: 0,
      action: 'save',
      draft: {
        title: 't',
        body: 'b',
        repositoryId: '100001',
        label: 'bug',
      },
    });
    const afterRemove = await ctx.service.removeRepository(userA, '100001');
    expect(afterRemove.repositories).toEqual([]);
    expect(afterRemove.defaults.find((d) => d.project === '团子 Admin')?.repositoryId).toBeNull();
    expect(ctx.workspaceRepo.rows[0].draftRepositoryId).toBeNull();
    expect(ctx.workspaceRepo.rows[0].draftLabel).toBeNull();
  });

  it('lookup 排除 PR 并拒绝跨仓链接；关联后锁定工作区，清除 Token 降级私有快照为 inaccessible，解绑后恢复', async () => {
    const ctx = setup();
    await ctx.service.saveToken(userA, { token: samplePat });
    await ctx.service.addRepository(userA, { input: '1998yyh/tuanzi-admin' });

    // 拒绝跨仓链接
    await expect(
      ctx.service.lookupIssues(userA, '100001', {
        query: 'https://github.com/other/repo/issues/128',
      }),
    ).rejects.toThrow(StudioHttpException);

    // 排除 PR
    ctx.mockClient.getIssue.mockResolvedValueOnce(
      okRes({
        id: 777,
        number: 129,
        title: 'This is a PR',
        body: null,
        state: 'open',
        html_url: 'https://github.com/1998yyh/tuanzi-admin/pull/129',
        updated_at: '2026-12-25T08:00:00.000Z',
        created_at: '2026-12-24T08:00:00.000Z',
        labels: [],
        pull_request: { url: 'https://api.github.com/...' },
      }),
    );
    const prLookup = await ctx.service.lookupIssues(userA, '100001', { query: '#129' });
    expect(prLookup.items).toEqual([]);

    const linkedState = await ctx.service.linkIssue(userA, planId, {
      revision: 1,
      version: 0,
      repositoryId: '100001',
      number: 128,
      issueId: '900128',
    });
    expect(linkedState.issue?.syncStatus).toBe('ok');
    await expect(
      ctx.service.removeRepository(userA, '100001', { onlyIfUnused: true }),
    ).rejects.toMatchObject({
      code: 'REPO_IN_USE',
      message: expect.stringContaining('1 条关联的 Issue'),
    });
    expect(ctx.issueRepo.rows[0].syncStatus).toBe('ok');

    // 已关联状态下禁止编辑草稿和发送新轮次
    await expect(
      ctx.studioService.saveStudio(userA, planId, {
        revision: 1,
        version: linkedState.version,
        action: 'save',
        draft: { title: '改', body: '改', repositoryId: '100001', label: null },
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_LINKED' });

    await expect(
      ctx.studioService.beginTurn(userA, planId, randomUUID(), {
        clientRequestId: randomUUID(),
        revision: 1,
        version: linkedState.version,
        input: { kind: 'text', text: '继续聊' },
      }),
    ).rejects.toMatchObject({ code: 'ALREADY_LINKED' });

    // ETag 304 刷新不改 stage；404 转 inaccessible 而非 closed
    ctx.mockClient.getIssue.mockResolvedValueOnce({
      status: 304,
      data: null,
      etag: '"etag-v1"',
      hasNextPage: false,
      retryAfterSeconds: null,
      isRateLimited: false,
      errorCode: null,
      errorMessage: null,
    });
    const ref304 = await ctx.service.refreshSummaries(userA, {
      linkIds: [linkedState.issue!.linkId],
    });
    expect(ref304.items[0].issue?.syncStatus).toBe('ok');

    ctx.mockClient.getIssue.mockResolvedValueOnce({
      status: 404,
      data: null,
      etag: null,
      hasNextPage: false,
      retryAfterSeconds: null,
      isRateLimited: false,
      errorCode: 'GITHUB_NOT_FOUND',
      errorMessage: 'Not Found',
    });
    const detail404 = await ctx.service.getLinkedIssue(userA, planId);
    expect(detail404.issue.syncStatus).toBe('inaccessible');
    expect(detail404.body).toBeNull();
    expect(ctx.issueRepo.rows[0].issueState).toBe('open'); // 未把 404 误推为 closed

    // 清除 Token 依然保留解绑能力
    await ctx.service.clearToken(userA, {});
    const afterUnlink = await ctx.service.unlinkIssue(userA, planId, {
      revision: 1,
      version: linkedState.version,
      linkId: linkedState.issue!.linkId,
    });
    expect(afterUnlink.issue).toBeNull();
  });

  it('发布两阶段锁保证同请求号最多 POST 一次（含 labelApplied=false 回执、超时 unknown 锁定、bind/release 恢复）', async () => {
    const ctx = setup();
    await ctx.service.saveToken(userA, { token: samplePat });
    await ctx.service.addRepository(userA, { input: '1998yyh/tuanzi-admin' });

    const saved = await ctx.studioService.saveStudio(userA, planId, {
      revision: 1,
      version: 0,
      action: 'save',
      draft: {
        title: '手机端返回保留位置',
        body: '## 预期行为\n返回时停在原位置',
        repositoryId: '100001',
        label: 'bug',
      },
    });

    // 1. 模拟超时 -> 202 unknown，保留 activePublicationId 锁定
    ctx.mockClient.createIssue.mockResolvedValueOnce({
      status: 0,
      data: null,
      etag: null,
      hasNextPage: false,
      retryAfterSeconds: null,
      isRateLimited: false,
      errorCode: 'UPSTREAM_TIMEOUT',
      errorMessage: 'timeout',
      networkError: true,
    });

    const req1 = randomUUID();
    const res1 = await ctx.service.publishIssue(userA, planId, {
      clientRequestId: req1,
      revision: 1,
      version: saved.version,
      approved: {
        title: '手机端返回保留位置',
        body: '## 预期行为\n返回时停在原位置',
        repositoryId: '100001',
        label: 'bug',
      },
      repositoryName: '1998yyh/tuanzi-admin',
      visibility: 'private',
    });
    expect(res1.statusCode).toBe(202);
    expect(res1.result.publication.status).toBe('unknown');
    expect(res1.result.state.activePublication?.status).toBe('unknown');
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(1);

    // 同请求号重放不再发起 POST
    const replay = await ctx.service.publishIssue(userA, planId, {
      clientRequestId: req1,
      revision: 1,
      version: saved.version,
      approved: {
        title: '手机端返回保留位置',
        body: '## 预期行为\n返回时停在原位置',
        repositoryId: '100001',
        label: 'bug',
      },
      repositoryName: '1998yyh/tuanzi-admin',
      visibility: 'private',
    });
    expect(replay.statusCode).toBe(202);
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(1);

    // 解除占用必须勾选 acknowledgeDuplicateRisk
    await expect(
      ctx.service.resolvePublication(userA, planId, req1, {
        revision: 1,
        version: res1.result.state.version,
        action: 'release',
        acknowledgeDuplicateRisk: false,
      }),
    ).rejects.toThrow(StudioHttpException);

    const released = await ctx.service.resolvePublication(userA, planId, req1, {
      revision: 1,
      version: res1.result.state.version,
      action: 'release',
      acknowledgeDuplicateRisk: true,
    });
    expect(released.publication.status).toBe('released');
    expect(released.state.activePublication).toBeNull();

    // 2. 新请求号成功 201（返回 labels 为空，记录 labelApplied: false）
    const req2 = randomUUID();
    const res2 = await ctx.service.publishIssue(userA, planId, {
      clientRequestId: req2,
      revision: 1,
      version: released.state.version,
      approved: {
        title: '手机端返回保留位置',
        body: '## 预期行为\n返回时停在原位置',
        repositoryId: '100001',
        label: 'bug',
      },
      repositoryName: '1998yyh/tuanzi-admin',
      visibility: 'private',
    });
    expect(res2.statusCode).toBe(201);
    expect(res2.result.publication.status).toBe('linked');
    expect(res2.result.publication.labelApplied).toBe(false);
    expect(res2.result.state.issue?.syncStatus).toBe('ok');
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(2);
    // 确保发往 GitHub 的 payload 不包含原话或内部 ID
    const lastCallPayload = ctx.mockClient.createIssue.mock.calls[1][3];
    expect(Object.keys(lastCallPayload).sort()).toEqual(['body', 'labels', 'title']);
  });
  const input = '1998yyh/tuanzi-admin';
  const candidate = { repositoryId: '100001', number: 128, issueId: '900128' };

  async function preparePublish() {
    const ctx = setup();
    await ctx.service.saveToken(userA, { token: samplePat });
    await ctx.service.addRepository(userA, { input });
    const draft = {
      title: '手机端返回保留位置',
      body: '## 预期行为\n返回时停在原位置',
      label: 'bug',
      repositoryId: candidate.repositoryId,
    };
    const saved = await ctx.studioService.saveStudio(userA, planId, {
      revision: 1,
      version: 0,
      action: 'save',
      draft,
    });
    return {
      ...ctx,
      dto: {
        revision: 1,
        version: saved.version,
        clientRequestId: randomUUID(),
        approved: draft,
        repositoryName: input,
        visibility: 'private' as const,
      },
    };
  }

  it('错误令牌无法替换旧配置，显式清空项目不会复活历史项目，过期版本不得覆盖新配置', async () => {
    const ctx = setup();
    const settings = await ctx.service.saveToken(userA, { token: samplePat });
    expect(settings.defaults.map((v) => v.project)).toEqual(['团子 Admin']);
    const previous = ctx.configRepo.snapshot();
    ctx.mockClient.verifyViewer.mockResolvedValueOnce(okRes(null, { status: 401 }));
    await expect(
      ctx.service.saveToken(userA, { token: 'invalid'.repeat(5) }),
    ).rejects.toMatchObject({ code: 'GITHUB_TOKEN_INVALID' });
    expect(ctx.configRepo.rows).toEqual(previous);
    const emptied = await ctx.service.saveProjectsAndDefaults(userA, {
      items: [],
      version: settings.configVersion,
    });
    expect(emptied.defaults).toEqual([]);
    await expect(
      ctx.service.saveProjectsAndDefaults(userA, {
        items: [{ project: '旧版本', repositoryId: null }],
        version: settings.configVersion,
      }),
    ).rejects.toMatchObject({ code: 'STALE_VERSION' });
    const cleared = await ctx.service.clearToken(userA, { version: emptied.configVersion });
    expect(cleared).toMatchObject({
      defaults: [],
      tokenConfigured: false,
      tokenMasked: null,
      githubLogin: null,
    });
    expect(ctx.configRepo.rows[0].tokenEncrypted).toBeNull();
    expect(ctx.planRepo.rows[0].project).toBe('团子 Admin');
  });

  it('无需令牌即可维护项目，非法仓库地址和超范围编号在访问 GitHub 前被拒绝', async () => {
    const ctx = setup();
    const projects = await ctx.service.saveProjectsAndDefaults(userA, {
      items: [{ project: ' 独立项目 ', repositoryId: null }],
      version: 0,
    });
    expect(projects.defaults[0].project).toBe('独立项目');
    await ctx.service.saveToken(userA, { token: samplePat });
    for (const bad of [
      'https://example.org/1998yyh/tuanzi-admin',
      'owner/../path',
      'https://github.com.evil.test/a/b',
    ]) {
      await expect(ctx.service.addRepository(userA, { input: bad })).rejects.toMatchObject({
        code: 'VALIDATION_ERROR',
      });
    }
    expect(ctx.mockClient.getRepository).not.toHaveBeenCalled();
    await ctx.service.addRepository(userA, { input });
    for (const query of ['#4294967296', '1998yyh/tuanzi-admin#9007199254740993']) {
      await expect(
        ctx.service.lookupIssues(userA, candidate.repositoryId, { query }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    }
    expect(ctx.mockClient.getIssue).not.toHaveBeenCalled();
  });

  it('同名仓库不能接管历史关联，发布预检拒绝公开范围变化、标签删除和未保存的正文', async () => {
    const ctx = await preparePublish();
    const remote = (await ctx.mockClient.getRepository.mock.results[0].value).data;
    ctx.mockClient.getRepository.mockResolvedValueOnce(okRes({ ...remote, id: 222 }));
    await expect(ctx.service.addRepository(userA, { input })).rejects.toMatchObject({
      code: 'REPO_REPLACED',
    });
    expect(ctx.githubRepoRepo.rows[0].repositoryId).toBe(candidate.repositoryId);
    ctx.mockClient.getRepository.mockResolvedValueOnce(
      okRes({ ...remote, visibility: 'public', private: false }),
    );
    await expect(ctx.service.publishIssue(userA, planId, ctx.dto)).rejects.toMatchObject({
      code: 'REPO_METADATA_CHANGED',
    });
    ctx.mockClient.getLabel.mockResolvedValueOnce(okRes(null, { status: 404 }));
    await expect(ctx.service.publishIssue(userA, planId, ctx.dto)).rejects.toMatchObject({
      code: 'LABEL_CHANGED',
    });
    await expect(
      ctx.service.publishIssue(userA, planId, {
        ...ctx.dto,
        approved: { ...ctx.dto.approved, body: '未保存的内容' },
      }),
    ).rejects.toMatchObject({ code: 'DRAFT_NOT_SAVED' });
    expect(ctx.mockClient.createIssue).not.toHaveBeenCalled();
    expect(ctx.publicationRepo.rows).toHaveLength(0);
    expect(ctx.workspaceRepo.rows[0].activePublicationId).toBeNull();
  });

  it('GitHub 已返回 201 而本地提交短暂失败时仅重试本地，同号重放不依赖凭据且异参失败', async () => {
    const ctx = await preparePublish();
    ctx.issueRepo.save.mockRejectedValueOnce(new Error('write failed'));
    const created = await ctx.service.publishIssue(userA, planId, ctx.dto);
    expect(created.statusCode).toBe(201);
    expect(ctx.issueRepo.save).toHaveBeenCalledTimes(2);
    expect(ctx.issueRepo.rows).toHaveLength(1);
    await ctx.service.clearToken(userA, {});
    const replay = await ctx.service.publishIssue(userA, planId, ctx.dto);
    expect(replay.statusCode).toBe(200);
    expect(replay.result.state.issue?.syncStatus).toBe('inaccessible');
    await expect(
      ctx.service.publishIssue(userA, planId, {
        ...ctx.dto,
        approved: { ...ctx.dto.approved, title: '不同的标题' },
      }),
    ).rejects.toMatchObject({ code: 'REQUEST_MISMATCH' });
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(1);
  });

  it('两次落库均失败后保留待核对状态，仅允许人工核实同仓同 ID 的 Issue，重放不再创建', async () => {
    const ctx = await preparePublish();
    ctx.issueRepo.save
      .mockRejectedValueOnce(new Error('write failed'))
      .mockRejectedValueOnce(new Error('write failed'));
    const { result } = await ctx.service.publishIssue(userA, planId, ctx.dto);
    expect(result.publication).toMatchObject({
      status: 'unknown',
      errorCode: 'LOCAL_COMMIT_FAILED',
    });
    expect(ctx.issueRepo.rows).toHaveLength(0);
    const resolve = {
      action: 'bind' as const,
      ...candidate,
      revision: 1,
      version: result.state.version,
    };
    const requestId = ctx.dto.clientRequestId;
    await expect(
      ctx.service.resolvePublication(userA, planId, requestId, { ...resolve, repositoryId: '888' }),
    ).rejects.toMatchObject({ code: 'REPO_MISMATCH' });
    await expect(
      ctx.service.resolvePublication(userA, planId, requestId, { ...resolve, issueId: '111' }),
    ).rejects.toMatchObject({ code: 'ISSUE_ID_MISMATCH' });
    const bound = await ctx.service.resolvePublication(userA, planId, requestId, resolve);
    expect(bound.publication).toMatchObject({
      status: 'linked',
      resolution: 'bind',
      issueId: candidate.issueId,
    });
    expect(bound.state.activePublication).toBeNull();
    const replay = await ctx.service.publishIssue(userA, planId, ctx.dto);
    expect(replay.result.state.issue).toMatchObject({ number: 128 });
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(1);
  });

  it('201 回执的 URL 不属于目标仓库时锁定待核对，不采用错误快照', async () => {
    const ctx = await preparePublish();
    const issue = (await ctx.mockClient.getIssue()).data;
    ctx.mockClient.createIssue.mockResolvedValueOnce(
      okRes({ ...issue, html_url: 'https://github.com/other/project/issues/128' }, { status: 201 }),
    );
    const { result } = await ctx.service.publishIssue(userA, planId, ctx.dto);
    expect(result.publication.status).toBe('unknown');
    expect(result.state.issue).toBeNull();
    expect(result.state.activePublication?.clientRequestId).toBe(ctx.dto.clientRequestId);
    await expect(
      ctx.service.publishIssue(userA, planId, {
        ...ctx.dto,
        version: result.state.version,
        clientRequestId: randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'BUSY' });
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(1);
  });

  it('明确限流拒绝后释放工作区，重查原请求和原号重放均只返回拒绝结果', async () => {
    const ctx = await preparePublish();
    ctx.mockClient.createIssue.mockResolvedValueOnce(
      okRes(null, {
        status: 429,
        isRateLimited: true,
        retryAfterSeconds: 17,
        errorCode: 'RATE_LIMITED',
      }),
    );
    await expect(ctx.service.publishIssue(userA, planId, ctx.dto)).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      meta: { retryAfterSeconds: 17 },
    });
    const replay = await ctx.service.publishIssue(userA, planId, ctx.dto);
    expect(replay.result.publication).toMatchObject({
      status: 'rejected',
      errorCode: 'RATE_LIMITED',
    });
    expect(replay.result.state.activePublication).toBeNull();
    expect(ctx.mockClient.createIssue).toHaveBeenCalledTimes(1);
  });

  it('摘要限流后暂停批量刷新，迟到的 304 不会恢复已解除的关联', async () => {
    const ctx = await preparePublish();
    const linked = await ctx.service.linkIssue(userA, planId, {
      ...candidate,
      revision: 1,
      version: ctx.dto.version,
    });
    const linkId = linked.issue!.linkId;
    const refresh = () => ctx.service.refreshSummaries(userA, { linkIds: [linkId] });
    ctx.mockClient.getIssue.mockResolvedValueOnce(
      okRes(null, { status: 403, isRateLimited: true, retryAfterSeconds: 30 }),
    );
    expect((await refresh()).items[0].issue?.syncStatus).toBe('rate_limited');
    expect((await refresh()).items[0].errorCode).toBe('RATE_LIMITED');
    expect(ctx.mockClient.getIssue).toHaveBeenCalledTimes(2);
    jest.useFakeTimers({ now: Date.now() + 31000 });
    try {
      ctx.mockClient.getIssue.mockImplementationOnce(async () => {
        await ctx.service.unlinkIssue(userA, planId, {
          revision: 1,
          version: linked.version,
          linkId,
        });
        return okRes(null, { status: 304 });
      });
      expect((await refresh()).items[0].issue).toBeNull();
      expect(ctx.issueRepo.rows).toHaveLength(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('详情请求期间换令牌不会让旧令牌的私有标题或正文回流', async () => {
    const ctx = await preparePublish();
    await ctx.service.linkIssue(userA, planId, {
      ...candidate,
      revision: 1,
      version: ctx.dto.version,
    });
    const previous = await ctx.mockClient.getIssue.mock.results[0].value;
    ctx.mockClient.getIssue.mockImplementationOnce(async () => {
      await ctx.service.saveToken(userA, { token: samplePat + 'different' });
      return previous;
    });
    const view = await ctx.service.getLinkedIssue(userA, planId);
    expect(view.body).toBeNull();
    expect(view.issue.syncStatus).toBe('inaccessible');
    expect(view.issue).not.toHaveProperty('title');
    expect(JSON.stringify(view)).not.toContain(previous.data.title);
  });
});
