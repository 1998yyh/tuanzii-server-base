import { HttpStatus, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AGENT_ENCRYPTION_KEY } from '../../common/providers/encryption-key.provider';
import { decrypt, encrypt, maskApiKey } from '../../common/utils/crypto.util';
import { AdminUpdatePlan } from '../entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from '../entities/admin-update-plan-workspace.entity';
import { AdminUpdatePlanRepoDefault } from '../entities/admin-update-plan-repo-default.entity';
import { AdminUpdatePlanIssue } from '../entities/admin-update-plan-issue.entity';
import {
  AdminUpdatePlanPublication,
  PlanRepoVisibility,
} from '../entities/admin-update-plan-publication.entity';
import { AdminUpdatePlanGitHubConfig } from '../entities/admin-update-plan-github-config.entity';
import { AdminUpdatePlanRepository } from '../entities/admin-update-plan-repository.entity';
import { DEFAULT_PROJECT } from '../update-plans.constants';
import { StudioHttpException } from '../studio/studio-errors';
import { IssueSummaryView, StudioStateView, projectIssueSummary } from '../studio/studio.types';
import { UpdatePlanStudioService } from '../studio/update-plan-studio.service';
import {
  AddGitHubRepositoryDto,
  ClearGitHubTokenDto,
  LinkPlanIssueDto,
  LookupIssuesDto,
  PublishPlanIssueDto,
  RefreshIssuesDto,
  RemoveGitHubRepositoryDto,
  ResolvePublicationDto,
  SaveGitHubTokenDto,
  SaveProjectsAndDefaultsDto,
  UnlinkPlanIssueDto,
} from './dto/update-plan-github.dto';
import {
  GitHubIssueDto,
  GitHubRepoDto,
  GitHubRestClient,
  GitHubRestResponse,
} from './github-rest.client';

const PUBLICATION_LEASE_MS = 45_000;
const MAX_DEADLOCK_RETRIES = 2;
const GITHUB_OWNER_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const GITHUB_URL_ISSUE_RE =
  /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})\/issues\/([1-9][0-9]*)\/?(?:[?#].*)?$/i;
const GITHUB_URL_PULL_RE =
  /^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}\/pull\/[1-9][0-9]*/i;
const QUALIFIED_ISSUE_RE =
  /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9_.-]{1,100})#([1-9][0-9]*)$/;
const TOKEN_PREFIX_RE = /^(github_pat_|gh[pousr]_)/;

export interface GitHubRepoView {
  repositoryId: string;
  fullName: string;
  visibility: PlanRepoVisibility;
  canCreate: boolean;
}

export interface GitHubRepositoryPageView {
  items: GitHubRepoView[];
  nextPage: number | null;
}

function repositoryView(repo: GitHubRepoDto): GitHubRepoView | null {
  if (
    !Number.isSafeInteger(repo?.id) ||
    repo.id <= 0 ||
    typeof repo.full_name !== 'string' ||
    !GITHUB_OWNER_REPO_RE.test(repo.full_name) ||
    repo.full_name.endsWith('.')
  )
    return null;

  let visibility: PlanRepoVisibility;
  if (
    repo.visibility === 'public' ||
    repo.visibility === 'private' ||
    repo.visibility === 'internal'
  ) {
    visibility = repo.visibility;
  } else {
    if (typeof repo.private !== 'boolean') return null;
    visibility = repo.private ? 'private' : 'public';
  }

  return {
    repositoryId: String(repo.id),
    fullName: repo.full_name,
    visibility,
    // Fine-grained PAT 只授权 Issues 读写时，permissions.push 仍可能为 false。
    canCreate: repo.has_issues === true && !repo.archived && !repo.disabled,
  };
}

export interface ProjectDefaultView {
  project: string;
  repositoryId: string | null;
  version: number;
}

export interface GitHubSettingsView {
  tokenConfigured: boolean;
  tokenMasked: string | null;
  githubLogin: string | null;
  verifiedAt: string | null;
  configVersion: number;
  repositories: GitHubRepoView[];
  defaults: ProjectDefaultView[];
}

export interface LabelPageView {
  labels: string[];
  nextPage: number | null;
}

export interface IssueCandidateView {
  repositoryId: string;
  repositoryName: string;
  issueId: string;
  number: number;
  title: string;
  state: 'open' | 'closed';
  url: string;
  labels: string[];
  remoteUpdatedAt: string;
  createdAt: string;
  authorLogin: string | null;
  linkedPlanId: string | null;
}

export interface LookupResultsView {
  items: IssueCandidateView[];
  nextPage: number | null;
  incomplete: boolean;
}

export interface LinkedIssueView {
  issue: IssueSummaryView;
  body: string | null;
}

export interface RefreshResultItemView {
  linkId: string;
  issue: IssueSummaryView | null;
  errorCode?: string;
  retryAfterSeconds?: number;
}

export interface PublicationView {
  publicationId: string;
  clientRequestId: string;
  status: AdminUpdatePlanPublication['status'];
  approved: {
    title: string;
    body: string;
    repositoryId: string;
    label: string | null;
  };
  repositoryName: string;
  visibility: PlanRepoVisibility;
  createdAt: string;
  updatedAt: string;
  errorCode?: string;
  linkId?: string;
  issueId?: string;
  number?: number;
  labelApplied?: boolean | null;
  resolution?: 'bind' | 'release';
}

export interface PublishResultView {
  publication: PublicationView;
  state: StudioStateView;
}

export function maskGitHubToken(raw: string): string {
  const clean = raw.trim();
  const match = TOKEN_PREFIX_RE.exec(clean);
  if (match && clean.length >= 20) {
    const prefix = match[1];
    const head = clean.slice(0, prefix.length + 4);
    const tail = clean.slice(-4);
    return `${head}...****${tail}`.slice(0, 64);
  }
  return maskApiKey(clean).slice(0, 64);
}

@Injectable()
export class UpdatePlanGitHubService {
  private readonly logger = new Logger(UpdatePlanGitHubService.name);
  private readonly refreshPausedUntil = new Map<string, number>();
  private readonly refreshQueues = new Map<string, Promise<unknown>>();

  constructor(
    @InjectRepository(AdminUpdatePlan)
    private readonly planRepo: Repository<AdminUpdatePlan>,
    @InjectRepository(AdminUpdatePlanWorkspace)
    private readonly workspaceRepo: Repository<AdminUpdatePlanWorkspace>,
    @InjectRepository(AdminUpdatePlanGitHubConfig)
    private readonly configRepo: Repository<AdminUpdatePlanGitHubConfig>,
    @InjectRepository(AdminUpdatePlanRepository)
    private readonly githubRepoRepo: Repository<AdminUpdatePlanRepository>,
    @InjectRepository(AdminUpdatePlanRepoDefault)
    private readonly repoDefaultRepo: Repository<AdminUpdatePlanRepoDefault>,
    @InjectRepository(AdminUpdatePlanIssue)
    private readonly issueRepo: Repository<AdminUpdatePlanIssue>,
    @InjectRepository(AdminUpdatePlanPublication)
    private readonly publicationRepo: Repository<AdminUpdatePlanPublication>,
    private readonly githubClient: GitHubRestClient,
    private readonly studioService: UpdatePlanStudioService,
    @Optional()
    @Inject(AGENT_ENCRYPTION_KEY)
    private readonly encryptionKey?: string | null,
    @Optional()
    private readonly dataSource?: DataSource,
  ) {}

  async getSettings(userId: string): Promise<GitHubSettingsView> {
    const [config, repoRows, defaultRows] = await Promise.all([
      this.configRepo.findOne({ where: { userId } }),
      this.githubRepoRepo.find({
        where: { userId },
        order: { createdAt: 'ASC', fullName: 'ASC' },
      }),
      this.repoDefaultRepo.find({
        where: { userId },
        order: { createdAt: 'ASC', project: 'ASC' },
      }),
    ]);

    let defaults: ProjectDefaultView[] = defaultRows.map((d) => ({
      project: d.project,
      repositoryId: d.repositoryId,
      version: d.version,
    }));

    // 绑定令牌不等于保存项目。只有用户主动清空列表后才停止带出现有项目。
    if (!config?.projectsConfigured && defaultRows.length === 0) {
      const legacyProjects = await this.planRepo
        .createQueryBuilder('plan')
        .select('DISTINCT plan.project', 'project')
        .where('plan.user_id = :userId', { userId })
        .orderBy('plan.project', 'ASC')
        .getRawMany<{ project: string }>();
      defaults = legacyProjects
        .map((r) => r.project?.trim())
        .filter((p): p is string => Boolean(p && p !== DEFAULT_PROJECT))
        .map((project) => ({
          project,
          repositoryId: null,
          version: 0,
        }));
    }

    return {
      tokenConfigured: Boolean(config?.tokenEncrypted && config?.tokenMasked),
      tokenMasked: config?.tokenMasked ?? null,
      githubLogin: config?.githubLogin ?? null,
      verifiedAt: config?.verifiedAt ? config.verifiedAt.toISOString() : null,
      configVersion: config?.version ?? 0,
      repositories: repoRows.map((r) => ({
        repositoryId: r.repositoryId,
        fullName: r.fullName,
        visibility: r.visibility,
        canCreate: Boolean(r.canCreate),
      })),
      defaults,
    };
  }

  async saveToken(userId: string, dto: SaveGitHubTokenDto): Promise<GitHubSettingsView> {
    const cleanToken = dto.token.trim();
    if (!this.encryptionKey) {
      throw new StudioHttpException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'ENCRYPTION_KEY_MISSING',
        '服务端未配置 AGENT_ENCRYPTION_KEY，无法加密保存 GitHub 令牌',
      );
    }

    const viewerRes = await this.githubClient.verifyViewer(cleanToken);
    if (
      viewerRes.status !== 200 ||
      typeof viewerRes.data?.login !== 'string' ||
      !viewerRes.data.login
    ) {
      this.throwForGitHubError(viewerRes, 'GITHUB_TOKEN_INVALID');
    }

    const now = new Date();
    const tokenEncrypted = encrypt(cleanToken, this.encryptionKey);
    const tokenMasked = maskGitHubToken(cleanToken);
    const githubLogin = viewerRes.data.login.slice(0, 100);

    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const existing = await this.lockConfig(repos.config, userId);
      if (existing) {
        await this.hidePrivateIssues(repos, userId);
        existing.tokenEncrypted = tokenEncrypted;
        existing.tokenMasked = tokenMasked;
        existing.githubLogin = githubLogin;
        existing.verifiedAt = now;
        existing.version += 1;
        existing.updatedAt = now;
        await repos.config.save(existing);
      } else {
        await repos.config.insert(
          repos.config.create({
            userId,
            tokenEncrypted,
            tokenMasked,
            githubLogin,
            verifiedAt: now,
            projectsConfigured: 0,
            version: 1,
            createdAt: now,
            updatedAt: now,
          }),
        );
      }
    });

    this.logger.log({
      event: 'update_plan_github.token_bound',
      userId,
    });
    return this.getSettings(userId);
  }

  async clearToken(userId: string, dto: ClearGitHubTokenDto): Promise<GitHubSettingsView> {
    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const existing = await this.lockConfig(repos.config, userId);
      if (dto.version !== undefined && (existing?.version ?? 0) !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          'GitHub 配置已更新，请刷新后重试',
        );
      }

      const now = new Date();
      if (existing) {
        existing.tokenEncrypted = null;
        existing.tokenMasked = null;
        existing.githubLogin = null;
        existing.verifiedAt = null;
        existing.version += 1;
        existing.updatedAt = now;
        await repos.config.save(existing);
      } else {
        await repos.config.insert(
          repos.config.create({
            userId,
            tokenEncrypted: null,
            tokenMasked: null,
            githubLogin: null,
            verifiedAt: null,
            projectsConfigured: 0,
            version: 1,
            createdAt: now,
            updatedAt: now,
          }),
        );
      }

      await this.hidePrivateIssues(repos, userId);
    });

    this.logger.log({ event: 'update_plan_github.token_cleared', userId });
    return this.getSettings(userId);
  }

  async listRepositories(userId: string, page = 1): Promise<GitHubRepositoryPageView> {
    const { token, encrypted } = await this.requireCredential(userId);
    const res = await this.githubClient.listViewerRepositories(token, page);
    if (res.status === 403 && !res.isRateLimited) {
      throw new StudioHttpException(
        HttpStatus.FORBIDDEN,
        'GITHUB_FORBIDDEN',
        '无法读取仓库列表，请检查令牌的仓库访问范围和 Metadata 读取权限',
      );
    }
    if (res.status !== 200 || !Array.isArray(res.data)) this.throwForGitHubError(res);

    // 远端请求期间令牌可能在另一个窗口被更换或清除，不返回旧令牌的私有仓库。
    const current = await this.configRepo.findOne({
      where: { userId },
      select: { tokenEncrypted: true },
    });
    if (current?.tokenEncrypted !== encrypted) {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'STALE_VERSION',
        '令牌已变更，请重新加载仓库',
      );
    }
    return {
      items: res.data.map(repositoryView).filter((item) => item !== null),
      nextPage: res.hasNextPage ? page + 1 : null,
    };
  }

  async addRepository(userId: string, dto: AddGitHubRepositoryDto): Promise<GitHubSettingsView> {
    const { owner, repo } = this.parseRepositoryInput(dto.input);
    const { token, encrypted } = await this.requireCredential(userId);

    const repoRes = await this.githubClient.getRepository(token, owner, repo);
    if (repoRes.status === 404) {
      throw new StudioHttpException(
        HttpStatus.NOT_FOUND,
        'REPO_NOT_FOUND',
        '未找到该仓库，或当前令牌无权访问该仓库',
      );
    }
    if (repoRes.status !== 200 || !repoRes.data) {
      this.throwForGitHubError(repoRes);
    }

    const ghRepo = repoRes.data;
    const view = repositoryView(ghRepo);
    if (!view || view.fullName.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
      throw new StudioHttpException(
        HttpStatus.BAD_GATEWAY,
        'UPSTREAM_ERROR',
        'GitHub 返回的仓库信息异常',
      );
    }

    const { repositoryId, visibility, canCreate } = view;
    const hasIssues = ghRepo.has_issues === true;
    const archived = Boolean(ghRepo.archived);
    const disabled = Boolean(ghRepo.disabled);
    const now = new Date();

    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const config = await this.checkCredential(repos, userId, encrypted);
      config.version += 1;
      config.updatedAt = now;
      await repos.config.save(config);
      const existing = await repos.githubRepo.findOne({
        where: { userId, repositoryId },
      });
      if (existing) {
        existing.fullName = ghRepo.full_name;
        existing.visibility = visibility;
        existing.hasIssues = hasIssues ? 1 : 0;
        existing.archived = archived ? 1 : 0;
        existing.disabled = disabled ? 1 : 0;
        existing.canCreate = canCreate ? 1 : 0;
        existing.lastVerifiedAt = now;
        existing.updatedAt = now;
        await repos.githubRepo.save(existing);
      } else {
        // 同名重建的仓库不能自动接管旧仓库的计划和映射。
        const sameName = await repos.githubRepo.findOne({
          where: { userId, fullName: ghRepo.full_name },
        });
        if (sameName && sameName.repositoryId !== repositoryId) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'REPO_REPLACED',
            '同名仓库的 GitHub ID 已变更，请先移除旧仓库并确认其关联后再添加',
          );
        }
        await repos.githubRepo.save(
          repos.githubRepo.create({
            userId,
            repositoryId,
            fullName: ghRepo.full_name,
            visibility,
            hasIssues: hasIssues ? 1 : 0,
            archived: archived ? 1 : 0,
            disabled: disabled ? 1 : 0,
            canCreate: canCreate ? 1 : 0,
            lastVerifiedAt: now,
            createdAt: now,
            updatedAt: now,
          }),
        );
      }
    });

    this.logger.log({
      event: 'update_plan_github.repo_added',
      userId,
      repositoryId,
    });
    return this.getSettings(userId);
  }

  async removeRepository(
    userId: string,
    repositoryId: string,
    dto: RemoveGitHubRepositoryDto = {},
  ): Promise<GitHubSettingsView> {
    if (!/^[1-9][0-9]*$/.test(repositoryId)) {
      throw new StudioHttpException(HttpStatus.BAD_REQUEST, 'VALIDATION_ERROR', '仓库 ID 格式无效');
    }

    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const config = await this.lockConfig(repos.config, userId);
      const existing = await repos.githubRepo.findOne({
        where: { userId, repositoryId },
      });
      if (!existing) {
        throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '未找到对应仓库');
      }

      // 下拉列表可直接取消关联，必须在同一事务内检查影响范围再执行清理。
      const [defaults, workspaces, linkedIssues] = await Promise.all([
        repos.repoDefault.find({ where: { userId, repositoryId } }),
        repos.workspace.find({
          where: { userId, draftRepositoryId: repositoryId },
          ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
        }),
        repos.issue.find({ where: { userId }, select: { planId: true, repositoryId: true } }),
      ]);
      if (workspaces.some((ws) => ws.activePublicationId || ws.activeTurnId)) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'BUSY',
          '该仓库有关联的对话或发布正在处理中，请先完成核对',
        );
      }
      const linkedPlanIds = new Set(linkedIssues.map((i) => i.planId));
      const drafts = workspaces.filter((ws) => !linkedPlanIds.has(ws.planId));
      if (dto.onlyIfUnused) {
        const issueCount = linkedIssues.filter((i) => i.repositoryId === repositoryId).length;
        const effects: string[] = [];
        if (defaults.length) effects.push(`${defaults.length} 个项目的默认仓库会清空`);
        if (drafts.length) effects.push(`${drafts.length} 份草稿的仓库和标签会清空`);
        if (issueCount)
          effects.push(`${issueCount} 条关联的 Issue 会显示为不可访问，关联记录会保留`);
        if (effects.length) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'REPO_IN_USE',
            `取消关联后，${effects.join('。')}。`,
          );
        }
      }

      const now = new Date();
      if (config) {
        config.version += 1;
        config.updatedAt = now;
        await repos.config.save(config);
      }
      await repos.githubRepo.delete({ userId, repositoryId });
      for (const item of defaults) {
        item.repositoryId = null;
        item.version += 1;
        item.updatedAt = now;
        await repos.repoDefault.save(item);
      }
      for (const ws of drafts) {
        ws.draftRepositoryId = null;
        ws.draftLabel = null;
        ws.version += 1;
        ws.updatedAt = now;
        await repos.workspace.save(ws);
      }

      await repos.issue.update(
        { userId, repositoryId },
        { syncStatus: 'inaccessible', lastCheckedAt: now, syncVersion: () => 'sync_version + 1' },
      );
    });

    this.logger.log({ event: 'update_plan_github.repo_removed', userId, repositoryId });
    return this.getSettings(userId);
  }

  async saveProjectsAndDefaults(
    userId: string,
    dto: SaveProjectsAndDefaultsDto,
  ): Promise<GitHubSettingsView> {
    const normalized: Array<{ project: string; repositoryId: string | null }> = [];
    const seenLower = new Set<string>();

    for (const item of dto.items) {
      const project = item.project.trim();
      if (!project || project.length > 64) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          '项目名称长度需在 1 到 64 字符之间',
        );
      }
      if (project === DEFAULT_PROJECT) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          '「未分类」为系统默认兜底项目，无需手动配置',
        );
      }
      const key = project.toLowerCase();
      if (seenLower.has(key)) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          `项目名称「${project}」重复`,
        );
      }
      seenLower.add(key);
      normalized.push({
        project,
        repositoryId: item.repositoryId ?? null,
      });
    }

    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);

      const cfg = await this.lockConfig(repos.config, userId);
      if (dto.version !== undefined && (cfg?.version ?? 0) !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '设置已更新，请重新打开后再保存',
        );
      }
      const requiredRepoIds = [
        ...new Set(
          normalized.map((item) => item.repositoryId).filter((id): id is string => Boolean(id)),
        ),
      ];
      if (requiredRepoIds.length) {
        const existingRepos = await repos.githubRepo.find({
          where: { userId, repositoryId: In(requiredRepoIds) },
        });
        const existingSet = new Set(existingRepos.map((r) => r.repositoryId));
        for (const repoId of requiredRepoIds) {
          if (!existingSet.has(repoId)) {
            throw new StudioHttpException(
              HttpStatus.UNPROCESSABLE_ENTITY,
              'VALIDATION_ERROR',
              '所选默认仓库尚未添加或不属于当前账号',
            );
          }
        }
      }

      const currentRows = await repos.repoDefault.find({ where: { userId } });
      const currentMap = new Map(currentRows.map((r) => [r.project, r]));
      const keepProjects = new Set(normalized.map((item) => item.project));

      for (const row of currentRows) {
        if (!keepProjects.has(row.project)) {
          await repos.repoDefault.delete({ userId, project: row.project });
        }
      }

      const baseMs = Date.now();
      for (let i = 0; i < normalized.length; i += 1) {
        const item = normalized[i];
        const orderedTime = new Date(baseMs + i);
        const existing = currentMap.get(item.project);
        if (existing) {
          const changed = existing.repositoryId !== item.repositoryId;
          existing.repositoryId = item.repositoryId;
          existing.createdAt = orderedTime;
          if (changed) {
            existing.version += 1;
            existing.updatedAt = new Date(baseMs);
          }
          await repos.repoDefault.save(existing);
        } else {
          await repos.repoDefault.save(
            repos.repoDefault.create({
              userId,
              project: item.project,
              repositoryId: item.repositoryId,
              version: 1,
              createdAt: orderedTime,
              updatedAt: new Date(baseMs),
            }),
          );
        }
      }

      if (cfg) {
        cfg.projectsConfigured = 1;
        cfg.version += 1;
        cfg.updatedAt = new Date(baseMs);
        await repos.config.save(cfg);
      } else {
        const now = new Date(baseMs);
        await repos.config.insert(
          repos.config.create({
            userId,
            tokenEncrypted: null,
            tokenMasked: null,
            githubLogin: null,
            verifiedAt: null,
            projectsConfigured: 1,
            version: 1,
            createdAt: now,
            updatedAt: now,
          }),
        );
      }
    });

    this.logger.log({
      event: 'update_plan_github.projects_saved',
      userId,
      count: normalized.length,
    });
    return this.getSettings(userId);
  }

  async getRepositoryLabels(
    userId: string,
    repositoryId: string,
    page = 1,
  ): Promise<LabelPageView> {
    const repoRow = await this.requireRepo(userId, repositoryId);
    const token = await this.requireDecryptedToken(userId);
    const { owner, repo } = this.splitFullName(repoRow.fullName);

    const res = await this.githubClient.listLabels(token, owner, repo, page, 100);
    if (res.status !== 200 || !Array.isArray(res.data)) {
      this.throwForGitHubError(res);
    }

    const labels = res.data
      .map((item) => item.name?.trim())
      .filter((name): name is string => Boolean(name && name.length <= 100));

    return {
      labels,
      nextPage: res.hasNextPage ? page + 1 : null,
    };
  }

  async lookupIssues(
    userId: string,
    repositoryId: string,
    dto: LookupIssuesDto,
  ): Promise<LookupResultsView> {
    const repoRow = await this.requireRepo(userId, repositoryId);
    const token = await this.requireDecryptedToken(userId);
    const { owner, repo } = this.splitFullName(repoRow.fullName);
    const page = dto.page ?? 1;
    const rawQuery = dto.query.trim();

    let rawIssues: GitHubIssueDto[] = [];
    let expectedNumber: number | undefined;
    let nextPage: number | null = null;
    let incomplete = false;

    if (!rawQuery) {
      const res = await this.githubClient.listRecentIssues(token, owner, repo, page, 20);
      if (res.status !== 200 || !Array.isArray(res.data)) {
        this.throwForGitHubError(res);
      }
      rawIssues = res.data.filter((item) => !item.pull_request);
      nextPage = res.hasNextPage ? page + 1 : null;
    } else if (/^#?[1-9][0-9]*$/.test(rawQuery)) {
      const num = Number(rawQuery.replace(/^#/, ''));
      if (!Number.isSafeInteger(num) || num > 4294967295) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          'Issue 编号超出有效范围',
        );
      }
      expectedNumber = num;
      const res = await this.githubClient.getIssue(token, owner, repo, num);
      if (res.status === 404) {
        return { items: [], nextPage: null, incomplete: false };
      }
      if (res.status !== 200 || !res.data) {
        this.throwForGitHubError(res);
      }
      if (!res.data.pull_request) {
        rawIssues = [res.data];
      }
    } else if (GITHUB_URL_PULL_RE.test(rawQuery)) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'NOT_AN_ISSUE',
        '不支持关联 Pull Request，请使用 GitHub Issue 链接或编号',
      );
    } else if (GITHUB_URL_ISSUE_RE.test(rawQuery) || QUALIFIED_ISSUE_RE.test(rawQuery)) {
      const urlMatch = GITHUB_URL_ISSUE_RE.exec(rawQuery);
      const qMatch = QUALIFIED_ISSUE_RE.exec(rawQuery);
      const targetFull = urlMatch ? `${urlMatch[1]}/${urlMatch[2]}` : `${qMatch![1]}/${qMatch![2]}`;
      const num = Number(urlMatch ? urlMatch[3] : qMatch![3]);

      if (targetFull.toLowerCase() !== repoRow.fullName.toLowerCase()) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'REPO_MISMATCH',
          `输入的 Issue 属于 ${targetFull}，与当前所选仓库 ${repoRow.fullName} 不一致`,
        );
      }

      if (!Number.isSafeInteger(num) || num > 4294967295) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          'Issue 编号超出有效范围',
        );
      }
      expectedNumber = num;
      const res = await this.githubClient.getIssue(token, owner, repo, num);
      if (res.status === 404) {
        return { items: [], nextPage: null, incomplete: false };
      }
      if (res.status !== 200 || !res.data) {
        this.throwForGitHubError(res);
      }
      if (!res.data.pull_request) {
        rawIssues = [res.data];
      }
    } else if (/^https?:\/\//i.test(rawQuery)) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_ERROR',
        '请输入有效的 GitHub Issue 链接（https://github.com/owner/repo/issues/编号）',
      );
    } else {
      const res = await this.githubClient.searchIssuesByTitle(
        token,
        owner,
        repo,
        rawQuery,
        page,
        20,
      );
      if (res.status !== 200 || !res.data || !Array.isArray(res.data.items)) {
        this.throwForGitHubError(res);
      }
      const expectedRepoUrlSuffix = `/repos/${repoRow.fullName.toLowerCase()}`;
      rawIssues = res.data.items.filter((item) => {
        if (item.pull_request) return false;
        if (item.repository_url) {
          return item.repository_url.toLowerCase().endsWith(expectedRepoUrlSuffix);
        }
        return true;
      });
      incomplete = Boolean(res.data.incomplete_results);
      nextPage = res.hasNextPage ? page + 1 : null;
    }

    rawIssues = rawIssues.filter((item) =>
      this.matchesIssue(item, repoRow.fullName, expectedNumber),
    );
    const issueIds = rawIssues.map((item) => String(item.id));
    const existingLinks = issueIds.length
      ? await this.issueRepo.find({
          where: { userId, githubIssueId: In(issueIds) },
          select: { githubIssueId: true, planId: true },
        })
      : [];
    const linkedMap = new Map(existingLinks.map((l) => [l.githubIssueId, l.planId]));

    const items: IssueCandidateView[] = rawIssues.slice(0, 30).map((item) => {
      const idStr = String(item.id);
      return {
        repositoryId: repoRow.repositoryId,
        repositoryName: repoRow.fullName,
        issueId: idStr,
        number: item.number,
        title: item.title,
        state: item.state === 'closed' ? 'closed' : 'open',
        url: item.html_url,
        labels: this.extractLabelNames(item.labels),
        remoteUpdatedAt: new Date(item.updated_at).toISOString(),
        createdAt: new Date(item.created_at).toISOString(),
        authorLogin: item.user?.login ?? null,
        linkedPlanId: linkedMap.get(idStr) ?? null,
      };
    });

    return { items, nextPage, incomplete };
  }

  async linkIssue(userId: string, planId: string, dto: LinkPlanIssueDto): Promise<StudioStateView> {
    const repoRow = await this.requireRepo(userId, dto.repositoryId);
    const { token, encrypted } = await this.requireCredential(userId);
    const { owner, repo } = this.splitFullName(repoRow.fullName);

    // 事务外重新 GET 核实真实存在、非 PR 且稳定 ID 一致
    const res = await this.githubClient.getIssue(token, owner, repo, dto.number);
    if (res.status === 404) {
      throw new StudioHttpException(
        HttpStatus.NOT_FOUND,
        'ISSUE_NOT_FOUND',
        '未找到对应 GitHub Issue',
      );
    }
    if (res.status !== 200 || !res.data) {
      this.throwForGitHubError(res);
    }
    const ghIssue = res.data;
    if (ghIssue.pull_request) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'NOT_AN_ISSUE',
        '不能关联 Pull Request，请选择 GitHub Issue',
      );
    }
    if (!this.matchesIssue(ghIssue, repoRow.fullName, dto.number, dto.issueId)) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'ISSUE_ID_MISMATCH',
        '目标 Issue 标识与预期不一致，请重新查找',
      );
    }

    const now = new Date();
    const state = await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      let workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      await this.checkCredential(repos, userId, encrypted, repoRow);

      const currentLink = await repos.issue.findOne({ where: { planId } });
      if (currentLink) {
        if (currentLink.userId === userId && currentLink.githubIssueId === dto.issueId) {
          return this.loadStudioStateInTx(userId, planId, manager);
        }
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'ALREADY_LINKED',
          '当前计划已关联其他 GitHub Issue',
          { revision: plan.revision, version: workspace?.version ?? 0 },
        );
      }

      if (workspace?.activeTurnId || workspace?.activePublicationId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'BUSY',
          '当前计划有正在进行的操作，暂不可关联 Issue',
          { revision: plan.revision, version: workspace.version },
        );
      }

      const currentVersion = workspace?.version ?? 0;
      if (plan.revision !== dto.revision || currentVersion !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '工作区或计划已被更新，请刷新后再关联',
          { revision: plan.revision, version: currentVersion },
        );
      }

      const dupById = await repos.issue.findOne({
        where: { userId, githubIssueId: dto.issueId },
      });
      const dupByRepoNum = await repos.issue.findOne({
        where: { userId, repositoryId: repoRow.repositoryId, issueNumber: ghIssue.number },
      });
      if (dupById || dupByRepoNum) {
        const ownerPlanId = (dupById ?? dupByRepoNum)!.planId;
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'ISSUE_ALREADY_LINKED',
          `该 Issue 已关联到计划 #${ownerPlanId.slice(0, 8)}，不能重复绑定`,
          { revision: plan.revision, version: currentVersion },
        );
      }

      if (!workspace) {
        workspace = repos.workspace.create({
          planId: plan.id,
          userId,
          version: 1,
          nextSeq: 1,
          draftTitle: plan.title,
          draftBody: plan.goal || plan.raw,
          draftRepositoryId: repoRow.repositoryId,
          draftLabel: null,
          manual: 0,
          openQuestionId: null,
          reselectAnswerId: null,
          pendingSuggestionTurnId: null,
          undoableTurnId: null,
          activeTurnId: null,
          activePublicationId: null,
          createdAt: now,
          updatedAt: now,
        });
      } else {
        workspace.openQuestionId = null;
        workspace.reselectAnswerId = null;
        workspace.pendingSuggestionTurnId = null;
        workspace.undoableTurnId = null;
        workspace.version += 1;
        workspace.updatedAt = now;
      }

      const issueRow = repos.issue.create({
        id: randomUUID(),
        userId,
        planId,
        source: 'existing',
        repositoryId: repoRow.repositoryId,
        repositoryName: repoRow.fullName,
        githubIssueId: String(ghIssue.id),
        issueNumber: ghIssue.number,
        issueTitle: ghIssue.title,
        issueState: ghIssue.state === 'closed' ? 'closed' : 'open',
        issueLabels: this.extractLabelNames(ghIssue.labels),
        htmlUrl: ghIssue.html_url,
        remoteUpdatedAt: new Date(ghIssue.updated_at),
        etag: res.etag,
        syncVersion: 1,
        syncStatus: 'ok',
        lastSyncedAt: now,
        lastCheckedAt: now,
        createdAt: now,
      });

      await repos.workspace.save(workspace);
      await repos.issue.save(issueRow);
      return null;
    });

    if (state) return state;
    this.logger.log({
      event: 'update_plan_github.issue_linked',
      planId,
      repositoryId: repoRow.repositoryId,
      issueNumber: ghIssue.number,
    });
    return (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
  }

  async unlinkIssue(
    userId: string,
    planId: string,
    dto: UnlinkPlanIssueDto,
  ): Promise<StudioStateView> {
    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      const issueRow = await repos.issue.findOne({ where: { userId, planId } });

      if (!issueRow) {
        throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '当前计划未关联 Issue');
      }
      if (issueRow.id !== dto.linkId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '绑定记录已变更，请刷新页面后重试',
          { revision: plan.revision, version: workspace?.version ?? 0 },
        );
      }
      if (workspace?.activeTurnId || workspace?.activePublicationId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'BUSY',
          '当前计划有正在进行的操作，暂不可解绑',
          { revision: plan.revision, version: workspace.version },
        );
      }
      const currentVersion = workspace?.version ?? 0;
      if (plan.revision !== dto.revision || currentVersion !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '工作区或计划已被更新，请刷新后重试',
          { revision: plan.revision, version: currentVersion },
        );
      }

      // 仅删除当前绑定记录，保留历史 publications 凭据与远端 GitHub Issue
      await repos.issue.delete({ id: issueRow.id, userId, planId });
      if (workspace) {
        if (
          workspace.draftRepositoryId &&
          !(await repos.githubRepo.findOne({
            where: { userId, repositoryId: workspace.draftRepositoryId },
          }))
        ) {
          workspace.draftRepositoryId = null;
          workspace.draftLabel = null;
        }
        workspace.version += 1;
        workspace.updatedAt = new Date();
        await repos.workspace.save(workspace);
      }
    });

    this.logger.log({ event: 'update_plan_github.issue_unlinked', planId, linkId: dto.linkId });
    return (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
  }

  async getLinkedIssue(userId: string, planId: string): Promise<LinkedIssueView> {
    const row = await this.issueRepo.findOne({ where: { userId, planId } });
    if (!row) {
      throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '当前计划未关联 Issue');
    }
    const { issue, body } = await this.refreshIssue(row, true);
    if (!issue) {
      throw new StudioHttpException(
        HttpStatus.NOT_FOUND,
        'NOT_FOUND',
        '关联已经变更，请重新打开计划',
      );
    }
    return { issue, body };
  }

  async refreshSummaries(
    userId: string,
    dto: RefreshIssuesDto,
  ): Promise<{ items: RefreshResultItemView[] }> {
    const prev = this.refreshQueues.get(userId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.runRefreshBatch(userId, dto.linkIds));
    this.refreshQueues.set(userId, run);
    try {
      return await run;
    } finally {
      if (this.refreshQueues.get(userId) === run) this.refreshQueues.delete(userId);
    }
  }

  private async runRefreshBatch(
    userId: string,
    linkIds: string[],
  ): Promise<{ items: RefreshResultItemView[] }> {
    const items: RefreshResultItemView[] = [];
    for (const linkId of linkIds) {
      const row = await this.issueRepo.findOne({ where: { id: linkId, userId } });
      if (!row) {
        items.push({ linkId, issue: null, errorCode: 'NOT_FOUND' });
        continue;
      }
      const retryAt = this.refreshPausedUntil.get(userId) ?? 0;
      if (retryAt > Date.now()) {
        items.push({
          linkId,
          issue: projectIssueSummary(row),
          errorCode: 'RATE_LIMITED',
          retryAfterSeconds: Math.ceil((retryAt - Date.now()) / 1000),
        });
        continue;
      }
      this.refreshPausedUntil.delete(userId);
      const { issue, errorCode, retryAfterSeconds } = await this.refreshIssue(row, false);
      items.push({ linkId, issue, errorCode, retryAfterSeconds });
    }
    return { items };
  }

  // 详情和摘要共用同一套失权、限流与并发规则。仅详情读取正文，永不将正文写入快照。
  private async refreshIssue(
    row: AdminUpdatePlanIssue,
    includeBody: boolean,
  ): Promise<RefreshResultItemView & { body: string | null }> {
    const { id: linkId, userId, repositoryId, githubIssueId, syncVersion } = row;
    const [token, repository] = await Promise.all([
      this.tryDecryptToken(userId),
      this.githubRepoRepo.findOne({ where: { userId, repositoryId } }),
    ]);
    const { owner, repo } = this.splitFullName(repository?.fullName ?? row.repositoryName);
    const etag = includeBody || row.syncStatus === 'inaccessible' ? undefined : row.etag;
    const res =
      token && repository
        ? await this.githubClient.getIssue(token, owner, repo, row.issueNumber, etag)
        : null;
    const now = new Date();
    let body: string | null = null;
    let errorCode: string | undefined;
    let retryAfterSeconds: number | undefined;
    const changes: Partial<AdminUpdatePlanIssue> = {
      lastCheckedAt: now,
      syncVersion: syncVersion + 1,
    };
    if (!res || !repository) {
      errorCode = !token ? 'TOKEN_REQUIRED' : 'REPO_NOT_FOUND';
      if (repository?.visibility !== 'public') changes.syncStatus = 'inaccessible';
    } else if (res.status === 304 && etag) {
      changes.syncStatus = 'ok';
      changes.lastSyncedAt = now;
    } else if (res.status === 200 && res.data) {
      const issue = res.data;
      if (!this.matchesIssue(issue, repository.fullName, row.issueNumber, githubIssueId)) {
        changes.syncStatus = 'inaccessible';
        errorCode = 'ISSUE_ID_MISMATCH';
      } else {
        changes.repositoryName = repository.fullName;
        changes.issueTitle = issue.title;
        changes.issueState = issue.state;
        changes.issueLabels = this.extractLabelNames(issue.labels);
        changes.htmlUrl = issue.html_url;
        changes.remoteUpdatedAt = new Date(issue.updated_at);
        changes.etag = res.etag;
        changes.syncStatus = 'ok';
        changes.lastSyncedAt = now;
        if (includeBody) body = issue.body ?? null;
      }
    } else if (res.isRateLimited) {
      if (row.syncStatus !== 'inaccessible') changes.syncStatus = 'rate_limited';
      errorCode = 'RATE_LIMITED';
      retryAfterSeconds = Math.max(1, res.retryAfterSeconds ?? 60);
      this.refreshPausedUntil.set(userId, Date.now() + retryAfterSeconds * 1000);
    } else if ([401, 403, 404, 410].includes(res.status)) {
      changes.syncStatus = 'inaccessible';
      errorCode = res.errorCode ?? 'GITHUB_FORBIDDEN';
    } else {
      if (row.syncStatus !== 'inaccessible') changes.syncStatus = 'stale';
      errorCode = res.errorCode ?? 'UPSTREAM_ERROR';
    }

    // UPDATE 永不重新插入已解绑的行。换令牌、移除仓库或另一刷新抢先提交后，丢弃迟到的正文。
    const updated = await this.issueRepo.update(
      { id: linkId, userId, githubIssueId, syncVersion },
      changes,
    );
    if (!updated.affected) {
      const current = await this.issueRepo.findOne({
        where: { id: linkId, userId, githubIssueId },
      });
      return { linkId, issue: current ? projectIssueSummary(current) : null, body: null };
    }
    return {
      linkId,
      issue: projectIssueSummary({ ...row, ...changes }),
      body,
      errorCode,
      retryAfterSeconds,
    };
  }

  async publishIssue(
    userId: string,
    planId: string,
    dto: PublishPlanIssueDto,
  ): Promise<{ statusCode: 200 | 201 | 202; result: PublishResultView }> {
    const normalizedTitle = dto.approved.title.replace(/\r\n/g, '\n').trim();
    const normalizedBody = dto.approved.body.replace(/\r\n/g, '\n');
    const normalizedLabel = dto.approved.label ? dto.approved.label.trim() : null;
    const requestDigest = this.computePublicationDigest(planId, dto, {
      title: normalizedTitle,
      body: normalizedBody,
      repositoryId: dto.approved.repositoryId,
      label: normalizedLabel,
    });

    // 幂等重放不依赖当前凭据或网络。预检期间另一请求也可能取得执行权，事务中仍须复查。
    const previous = await this.publicationRepo.findOne({
      where: { userId, clientRequestId: dto.clientRequestId },
    });
    if (previous) {
      if (previous.planId !== planId || previous.requestDigest !== requestDigest) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'REQUEST_MISMATCH',
          '该发布请求号已被用于不同参数',
        );
      }
      return this.getPublication(userId, planId, dto.clientRequestId);
    }
    const credential = await this.preflightPublication(userId, planId, dto);

    // 短事务 A：幂等重放检查 + 预检 + 占用 activePublicationId
    const txA = await this.runWriteTransaction<
      | { action: 'replay'; publication: AdminUpdatePlanPublication }
      | { action: 'execute'; publication: AdminUpdatePlanPublication; repoFullName: string }
    >(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      const now = new Date();

      if (workspace?.activePublicationId) {
        const activePub = await repos.publication.findOne({
          where: { id: workspace.activePublicationId, userId, planId },
        });
        if (
          activePub &&
          activePub.status === 'sending' &&
          activePub.leaseUntil.getTime() <= now.getTime()
        ) {
          activePub.status = 'unknown';
          activePub.errorCode = activePub.errorCode ?? 'PUBLICATION_LEASE_EXPIRED';
          activePub.updatedAt = now;
          await repos.publication.save(activePub);
        }
      }

      // 先查同一账号、同一请求号
      const existingPub = await repos.publication.findOne({
        where: { userId, clientRequestId: dto.clientRequestId },
      });
      if (existingPub) {
        if (existingPub.planId !== planId || existingPub.requestDigest !== requestDigest) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'REQUEST_MISMATCH',
            '该发布请求号已被用于不同参数，请刷新后重新发起',
            { revision: plan.revision, version: workspace?.version ?? 0 },
          );
        }
        return { action: 'replay', publication: existingPub };
      }

      const linked = await repos.issue.findOne({ where: { userId, planId } });
      if (linked) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'ALREADY_LINKED',
          '当前计划已关联 GitHub Issue，不能重复创建',
          { revision: plan.revision, version: workspace?.version ?? 0 },
        );
      }

      if (workspace?.activeTurnId || workspace?.activePublicationId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'BUSY',
          '当前计划存在正在进行的对话或待核对的发布请求',
          { revision: plan.revision, version: workspace.version },
        );
      }

      if (workspace?.pendingSuggestionTurnId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'PENDING_SUGGESTION_REQUIRED',
          '请先处理待确认的新草稿建议，再创建 Issue',
          { revision: plan.revision, version: workspace.version },
        );
      }

      const currentVersion = workspace?.version ?? 0;
      if (plan.revision !== dto.revision || currentVersion !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '工作区或计划已被更新，请刷新核对最新草稿后再确认创建',
          { revision: plan.revision, version: currentVersion },
        );
      }

      await this.checkCredential(repos, userId, credential.encrypted);
      const repoRow = await repos.githubRepo.findOne({
        where: { userId, repositoryId: dto.approved.repositoryId },
      });
      if (!repoRow) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          '目标仓库未添加或不属于当前账号',
        );
      }
      if (repoRow.fullName !== dto.repositoryName || repoRow.visibility !== dto.visibility) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'REPO_METADATA_CHANGED',
          '目标仓库名称或可见性已变更，请刷新确认后再提交',
        );
      }
      if (!repoRow.canCreate) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'REPO_ISSUES_DISABLED',
          '目标仓库已关闭 Issues 或处于归档/禁用状态，无法创建 Issue',
        );
      }

      // 逐字段核对 approved 与已保存草稿完全一致
      const savedDraft = workspace
        ? {
            title: workspace.draftTitle.replace(/\r\n/g, '\n').trim(),
            body: workspace.draftBody.replace(/\r\n/g, '\n'),
            repositoryId: workspace.draftRepositoryId,
            label: workspace.draftLabel ? workspace.draftLabel.trim() : null,
          }
        : null;
      if (
        !savedDraft ||
        savedDraft.title !== normalizedTitle ||
        savedDraft.body !== normalizedBody ||
        savedDraft.repositoryId !== dto.approved.repositoryId ||
        savedDraft.label !== normalizedLabel
      ) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'DRAFT_NOT_SAVED',
          '待发布内容与已保存草稿不一致，请先保存草稿后再确认创建',
        );
      }

      const pubId = randomUUID();
      const publication = repos.publication.create({
        id: pubId,
        userId,
        planId,
        clientRequestId: dto.clientRequestId,
        requestDigest,
        planRevision: plan.revision,
        workspaceVersion: workspace!.version,
        repositoryId: repoRow.repositoryId,
        repositoryName: repoRow.fullName,
        visibility: repoRow.visibility,
        approvedTitle: normalizedTitle,
        approvedBody: normalizedBody,
        approvedLabel: normalizedLabel,
        status: 'sending',
        leaseUntil: new Date(now.getTime() + PUBLICATION_LEASE_MS),
        errorCode: null,
        githubIssueId: null,
        issueNumber: null,
        linkId: null,
        labelApplied: null,
        resolution: null,
        resolvedAt: null,
        createdAt: now,
        updatedAt: now,
      });

      workspace!.activePublicationId = pubId;
      workspace!.undoableTurnId = null;
      workspace!.version += 1;
      workspace!.updatedAt = now;

      await repos.publication.save(publication);
      await repos.workspace.save(workspace!);

      return {
        action: 'execute',
        publication,
        repoFullName: repoRow.fullName,
      };
    });

    if (txA.action === 'replay') {
      const state = (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
      const statusCode =
        txA.publication.status === 'sending' || txA.publication.status === 'unknown' ? 202 : 200;
      return {
        statusCode,
        result: { publication: this.toPublicationView(txA.publication), state },
      };
    }

    // 事务外单次调用 GitHub 创建 Issue（禁止自动重试；不传原话、对话历史或内部 ID）
    const { token } = credential;
    const { owner, repo } = this.splitFullName(txA.repoFullName);
    const ghRes = await this.githubClient.createIssue(token, owner, repo, {
      title: normalizedTitle,
      body: normalizedBody,
      ...(normalizedLabel ? { labels: [normalizedLabel] } : {}),
    });

    const finishNow = new Date();

    // 明确 201 Created -> 短事务 B 落库 linked + admin_update_plan_issues
    if (ghRes.status === 201 && ghRes.data && this.matchesIssue(ghRes.data, txA.repoFullName)) {
      const ghIssue = ghRes.data;
      const actualLabels = this.extractLabelNames(ghIssue.labels);
      const labelApplied =
        normalizedLabel === null
          ? null
          : actualLabels.some((l) => l.toLowerCase() === normalizedLabel.toLowerCase())
            ? 1
            : 0;

      const commitCreated = () =>
        this.runWriteTransaction(async (manager) => {
          const repos = this.getRepos(manager);
          await this.lockPlan(repos.plan, userId, planId);
          const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
          const pub = await repos.publication.findOne({
            where: { id: txA.publication.id, userId, planId },
          });
          if (!pub) {
            throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '发布记录丢失');
          }

          if (pub.status !== 'sending' || workspace?.activePublicationId !== pub.id) {
            return pub;
          }
          const currentConfig = await this.lockConfig(repos.config, userId);
          const currentRepo = await repos.githubRepo.findOne({
            where: { userId, repositoryId: pub.repositoryId },
          });
          const canRead =
            currentConfig?.tokenEncrypted === credential.encrypted &&
            currentRepo?.fullName === pub.repositoryName;

          const linkId = randomUUID();
          const issueRow = repos.issue.create({
            id: linkId,
            userId,
            planId,
            source: 'created',
            repositoryId: pub.repositoryId,
            repositoryName: pub.repositoryName,
            githubIssueId: String(ghIssue.id),
            issueNumber: ghIssue.number,
            issueTitle: ghIssue.title,
            issueState: ghIssue.state === 'closed' ? 'closed' : 'open',
            issueLabels: actualLabels,
            htmlUrl: ghIssue.html_url,
            remoteUpdatedAt: new Date(ghIssue.updated_at),
            etag: ghRes.etag,
            syncVersion: 1,
            syncStatus: canRead ? 'ok' : 'inaccessible',
            lastSyncedAt: finishNow,
            lastCheckedAt: finishNow,
            createdAt: finishNow,
          });

          pub.status = 'linked';
          pub.githubIssueId = String(ghIssue.id);
          pub.issueNumber = ghIssue.number;
          pub.linkId = linkId;
          pub.labelApplied = labelApplied;
          pub.errorCode = null;
          pub.updatedAt = finishNow;

          if (workspace && workspace.activePublicationId === pub.id) {
            workspace.activePublicationId = null;
            workspace.openQuestionId = null;
            workspace.reselectAnswerId = null;
            workspace.pendingSuggestionTurnId = null;
            workspace.undoableTurnId = null;
            workspace.version += 1;
            workspace.updatedAt = finishNow;
            await repos.workspace.save(workspace);
          }

          await repos.issue.save(issueRow);
          await repos.publication.save(pub);
          return pub;
        });

      // 已拿到 GitHub 201 回执。数据库异常时只重试本地提交，绝不重发 POST。
      let finalPub: AdminUpdatePlanPublication;
      try {
        finalPub = await commitCreated();
      } catch {
        try {
          finalPub = await commitCreated();
        } catch {
          return this.markPublicationUnknown(
            userId,
            planId,
            txA.publication.id,
            'LOCAL_COMMIT_FAILED',
          );
        }
      }
      if (finalPub.status !== 'linked' || finalPub.resolution) {
        return this.getPublication(userId, planId, dto.clientRequestId);
      }

      const state = (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
      this.logger.log({
        event: 'update_plan_github.issue_created',
        planId,
        repositoryId: finalPub.repositoryId,
        issueNumber: finalPub.issueNumber,
        labelApplied,
      });
      return {
        statusCode: 201,
        result: { publication: this.toPublicationView(finalPub), state },
      };
    }

    // 明确客户端/权限拒绝（400/401/403/404/410/422/429） -> rejected 并释放占用
    if (
      ghRes.status === 400 ||
      ghRes.status === 401 ||
      ghRes.status === 403 ||
      ghRes.status === 404 ||
      ghRes.status === 410 ||
      ghRes.status === 422 ||
      ghRes.status === 429
    ) {
      const errorCode = ghRes.errorCode ?? 'GITHUB_ERROR';
      await this.runWriteTransaction(async (manager) => {
        const repos = this.getRepos(manager);
        await this.lockPlan(repos.plan, userId, planId);
        const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
        const pub = await repos.publication.findOne({
          where: { id: txA.publication.id, userId, planId },
        });
        if (pub?.status === 'sending' && workspace?.activePublicationId === pub.id) {
          pub.status = 'rejected';
          pub.errorCode = errorCode;
          pub.updatedAt = finishNow;
          await repos.publication.save(pub);
          workspace.activePublicationId = null;
          workspace.version += 1;
          workspace.updatedAt = finishNow;
          await repos.workspace.save(workspace);
        }
      });

      this.throwForGitHubError(ghRes);
    }

    // 超时、断连、响应无法解析或 5xx -> unknown，保持 activePublicationId 锁等待人工核对
    return this.markPublicationUnknown(
      userId,
      planId,
      txA.publication.id,
      ghRes.errorCode ?? 'UPSTREAM_UNCERTAIN',
    );
  }

  private async markPublicationUnknown(
    userId: string,
    planId: string,
    publicationId: string,
    errorCode: string,
  ) {
    const current = await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      await this.lockPlan(repos.plan, userId, planId);
      const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      const pub = await repos.publication.findOne({ where: { id: publicationId, userId, planId } });
      if (!pub) throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '发布记录丢失');
      if (pub.status === 'sending' && workspace?.activePublicationId === pub.id) {
        pub.status = 'unknown';
        pub.errorCode = errorCode;
        pub.updatedAt = new Date();
        await repos.publication.save(pub);
      }
      return pub;
    });
    this.logger.warn({
      event: 'update_plan_github.publish_settled',
      planId,
      publicationId,
      status: current.status,
    });
    return this.getPublication(userId, planId, current.clientRequestId);
  }

  async getPublication(
    userId: string,
    planId: string,
    clientRequestId: string,
  ): Promise<{ statusCode: 200 | 202; result: PublishResultView }> {
    const plan = await this.planRepo.findOne({ where: { id: planId, userId } });
    if (!plan) {
      throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '更新计划不存在');
    }

    // 通过 studioService 读取状态时会顺便回收超期的 sending 租约 -> unknown
    const state = (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
    const pub = await this.publicationRepo.findOne({
      where: { userId, planId, clientRequestId },
    });
    if (!pub) {
      throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '未找到对应的创建记录');
    }

    const statusCode = pub.status === 'sending' || pub.status === 'unknown' ? 202 : 200;
    return {
      statusCode,
      result: { publication: this.toPublicationView(pub), state },
    };
  }

  async resolvePublication(
    userId: string,
    planId: string,
    clientRequestId: string,
    dto: ResolvePublicationDto,
  ): Promise<PublishResultView> {
    // 触发可能的超期 sending -> unknown 推进
    await this.studioService.getStudio(userId, planId, { limit: 1 });

    if (dto.action === 'release') {
      if (dto.acknowledgeDuplicateRisk !== true) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          '解除占用前必须确认知晓重复创建风险',
        );
      }

      const finalPub = await this.runWriteTransaction(async (manager) => {
        const repos = this.getRepos(manager);
        const plan = await this.lockPlan(repos.plan, userId, planId);
        const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
        const pub = await repos.publication.findOne({
          where: { userId, planId, clientRequestId },
        });
        if (!pub) {
          throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '未找到对应的创建记录');
        }
        if (pub.status === 'released' && pub.resolution === 'release') {
          return pub;
        }
        if (pub.status !== 'unknown' || workspace?.activePublicationId !== pub.id) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'PUBLICATION_NOT_UNKNOWN',
            '仅待核对（unknown）状态的发布记录允许解除占用',
            { revision: plan.revision, version: workspace?.version ?? 0 },
          );
        }
        const currentVersion = workspace?.version ?? 0;
        if (plan.revision !== dto.revision || currentVersion !== dto.version) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'STALE_VERSION',
            '工作区或计划已被更新，请刷新后再试',
            { revision: plan.revision, version: currentVersion },
          );
        }

        const now = new Date();
        pub.status = 'released';
        pub.resolution = 'release';
        pub.resolvedAt = now;
        pub.updatedAt = now;
        await repos.publication.save(pub);

        if (workspace && workspace.activePublicationId === pub.id) {
          workspace.activePublicationId = null;
          workspace.version += 1;
          workspace.updatedAt = now;
          await repos.workspace.save(workspace);
        }
        return pub;
      });

      const state = (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
      this.logger.log({
        event: 'update_plan_github.publish_released',
        planId,
        publicationId: finalPub.id,
      });
      return { publication: this.toPublicationView(finalPub), state };
    }

    // action === 'bind'
    if (!dto.repositoryId || !dto.number || !dto.issueId) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_ERROR',
        '绑定核对必须提供 repositoryId、number 和 issueId',
      );
    }

    const existingPub = await this.publicationRepo.findOne({
      where: { userId, planId, clientRequestId },
    });
    if (!existingPub) {
      throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '未找到对应的创建记录');
    }
    if (
      existingPub.status === 'linked' &&
      existingPub.resolution === 'bind' &&
      existingPub.githubIssueId === dto.issueId
    ) {
      const state = (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
      return { publication: this.toPublicationView(existingPub), state };
    }
    if (existingPub.status !== 'unknown') {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'PUBLICATION_NOT_UNKNOWN',
        '仅待核对（unknown）状态的发布记录允许核对绑定',
      );
    }
    if (dto.repositoryId !== existingPub.repositoryId) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'REPO_MISMATCH',
        '核对绑定的 Issue 必须属于原确认仓库',
      );
    }

    const repoRow = await this.requireRepo(userId, dto.repositoryId);
    const { token, encrypted } = await this.requireCredential(userId);
    const { owner, repo } = this.splitFullName(repoRow.fullName);
    const ghRes = await this.githubClient.getIssue(token, owner, repo, dto.number);
    if (ghRes.status === 404) {
      throw new StudioHttpException(
        HttpStatus.NOT_FOUND,
        'ISSUE_NOT_FOUND',
        '未找到对应 GitHub Issue',
      );
    }
    if (ghRes.status !== 200 || !ghRes.data) {
      this.throwForGitHubError(ghRes);
    }
    const ghIssue = ghRes.data;
    if (ghIssue.pull_request) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'NOT_AN_ISSUE',
        '不能将 Pull Request 绑定为已创建的 Issue',
      );
    }
    if (!this.matchesIssue(ghIssue, repoRow.fullName, dto.number, dto.issueId)) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'ISSUE_ID_MISMATCH',
        '目标 Issue 标识与预期不一致，请重新查找',
      );
    }

    const now = new Date();
    const finalPub = await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      await this.checkCredential(repos, userId, encrypted, repoRow);
      const pub = await repos.publication.findOne({
        where: { userId, planId, clientRequestId },
      });
      if (!pub || pub.status !== 'unknown' || workspace?.activePublicationId !== pub.id) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'PUBLICATION_NOT_UNKNOWN',
          '发布记录状态已变更，请刷新核对',
          { revision: plan.revision, version: workspace?.version ?? 0 },
        );
      }

      const currentVersion = workspace?.version ?? 0;
      if (plan.revision !== dto.revision || currentVersion !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '工作区或计划已被更新，请刷新后再试',
          { revision: plan.revision, version: currentVersion },
        );
      }

      const dup = await repos.issue.findOne({
        where: { userId, githubIssueId: dto.issueId },
      });
      if (dup && dup.planId !== planId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'ISSUE_ALREADY_LINKED',
          `该 Issue 已被计划 #${dup.planId.slice(0, 8)} 关联`,
          { revision: plan.revision, version: currentVersion },
        );
      }

      const linkId = randomUUID();
      if (!dup) {
        const issueRow = repos.issue.create({
          id: linkId,
          userId,
          planId,
          source: 'reconciled',
          repositoryId: repoRow.repositoryId,
          repositoryName: repoRow.fullName,
          githubIssueId: String(ghIssue.id),
          issueNumber: ghIssue.number,
          issueTitle: ghIssue.title,
          issueState: ghIssue.state === 'closed' ? 'closed' : 'open',
          issueLabels: this.extractLabelNames(ghIssue.labels),
          htmlUrl: ghIssue.html_url,
          remoteUpdatedAt: new Date(ghIssue.updated_at),
          etag: ghRes.etag,
          syncVersion: 1,
          syncStatus: 'ok',
          lastSyncedAt: now,
          lastCheckedAt: now,
          createdAt: now,
        });
        await repos.issue.save(issueRow);
      }

      pub.status = 'linked';
      pub.resolution = 'bind';
      pub.resolvedAt = now;
      pub.linkId = dup ? dup.id : linkId;
      pub.githubIssueId = String(ghIssue.id);
      pub.issueNumber = ghIssue.number;
      pub.updatedAt = now;
      await repos.publication.save(pub);

      if (workspace && workspace.activePublicationId === pub.id) {
        workspace.activePublicationId = null;
        workspace.openQuestionId = null;
        workspace.reselectAnswerId = null;
        workspace.pendingSuggestionTurnId = null;
        workspace.undoableTurnId = null;
        workspace.version += 1;
        workspace.updatedAt = now;
        await repos.workspace.save(workspace);
      }
      return pub;
    });

    const state = (await this.studioService.getStudio(userId, planId, { limit: 1 })).state;
    this.logger.log({
      event: 'update_plan_github.publish_reconciled',
      planId,
      publicationId: finalPub.id,
      issueNumber: finalPub.issueNumber,
    });
    return { publication: this.toPublicationView(finalPub), state };
  }

  private getRepos(manager?: EntityManager) {
    return {
      plan: manager ? manager.getRepository(AdminUpdatePlan) : this.planRepo,
      workspace: manager ? manager.getRepository(AdminUpdatePlanWorkspace) : this.workspaceRepo,
      config: manager ? manager.getRepository(AdminUpdatePlanGitHubConfig) : this.configRepo,
      githubRepo: manager ? manager.getRepository(AdminUpdatePlanRepository) : this.githubRepoRepo,
      repoDefault: manager
        ? manager.getRepository(AdminUpdatePlanRepoDefault)
        : this.repoDefaultRepo,
      issue: manager ? manager.getRepository(AdminUpdatePlanIssue) : this.issueRepo,
      publication: manager
        ? manager.getRepository(AdminUpdatePlanPublication)
        : this.publicationRepo,
    };
  }

  private async runWriteTransaction<T>(fn: (manager?: EntityManager) => Promise<T>): Promise<T> {
    if (!this.dataSource) {
      return fn();
    }
    let attempt = 0;
    for (;;) {
      try {
        return await this.dataSource.transaction('READ COMMITTED', (manager) => fn(manager));
      } catch (error) {
        const err = error as {
          code?: string;
          errno?: number;
          sqlState?: string;
          driverError?: { code?: string; errno?: number; sqlState?: string };
        } | null;
        const code = err?.driverError?.code ?? err?.code;
        const errno = err?.driverError?.errno ?? err?.errno;
        const sqlState = err?.driverError?.sqlState ?? err?.sqlState;
        if (code === 'ER_DUP_ENTRY' || errno === 1062) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'CONFLICT',
            '该记录已存在或已被其他计划关联，请刷新后重试',
          );
        }
        const isDeadlock = code === 'ER_LOCK_DEADLOCK' || errno === 1213 || sqlState === '40001';
        if (isDeadlock && attempt < MAX_DEADLOCK_RETRIES) {
          attempt += 1;
          continue;
        }
        throw error;
      }
    }
  }

  private lockConfig(repo: Repository<AdminUpdatePlanGitHubConfig>, userId: string) {
    return repo.findOne({
      where: { userId },
      ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
  }

  private async hidePrivateIssues(
    repos: ReturnType<UpdatePlanGitHubService['getRepos']>,
    userId: string,
  ) {
    const rows = await repos.githubRepo.find({ where: { userId } });
    const publicIds = new Set(
      rows.filter((r) => r.visibility === 'public').map((r) => r.repositoryId),
    );
    const links = await repos.issue.find({
      where: { userId },
      select: { id: true, repositoryId: true },
    });
    const privateIds = links
      .filter((link) => !publicIds.has(link.repositoryId))
      .map((link) => link.id);
    if (privateIds.length) {
      await repos.issue.update(
        { userId, id: In(privateIds) },
        {
          syncStatus: 'inaccessible',
          lastCheckedAt: new Date(),
          syncVersion: () => 'sync_version + 1',
        },
      );
    }
  }

  private matchesIssue(
    issue: GitHubIssueDto,
    fullName: string,
    number?: number,
    stableId?: string,
  ): boolean {
    if (
      !issue ||
      issue.pull_request ||
      !Number.isSafeInteger(issue.id) ||
      issue.id <= 0 ||
      !Number.isSafeInteger(issue.number) ||
      issue.number <= 0 ||
      issue.number > 4294967295 ||
      (number !== undefined && issue.number !== number) ||
      (stableId !== undefined && String(issue.id) !== stableId) ||
      !['open', 'closed'].includes(issue.state) ||
      typeof issue.title !== 'string' ||
      !Number.isFinite(Date.parse(issue.updated_at)) ||
      !Number.isFinite(Date.parse(issue.created_at)) ||
      (issue.body != null && typeof issue.body !== 'string')
    )
      return false;
    const name = fullName.toLowerCase();
    return (
      typeof issue.html_url === 'string' &&
      issue.html_url.toLowerCase() === 'https://github.com/' + name + '/issues/' + issue.number &&
      (!issue.repository_url ||
        issue.repository_url.toLowerCase() === 'https://api.github.com/repos/' + name)
    );
  }

  private async lockPlan(
    repo: Repository<AdminUpdatePlan>,
    userId: string,
    planId: string,
  ): Promise<AdminUpdatePlan> {
    const plan = await repo.findOne({
      where: { id: planId, userId },
      ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
    if (!plan) {
      throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '更新计划不存在');
    }
    return plan;
  }

  private async lockWorkspace(
    repo: Repository<AdminUpdatePlanWorkspace>,
    userId: string,
    planId: string,
  ): Promise<AdminUpdatePlanWorkspace | null> {
    const existing = await repo.findOne({ where: { planId, userId } });
    if (!existing) return null;
    if (!this.dataSource) return existing;
    return repo.findOne({
      where: { planId, userId },
      lock: { mode: 'pessimistic_write' as const },
    });
  }

  private async loadStudioStateInTx(
    userId: string,
    planId: string,
    manager?: EntityManager,
  ): Promise<StudioStateView> {
    const repos = this.getRepos(manager);
    const plan = await repos.plan.findOne({ where: { id: planId, userId } });
    if (!plan) {
      throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '更新计划不存在');
    }
    const [ws, issueRow] = await Promise.all([
      repos.workspace.findOne({ where: { planId, userId } }),
      repos.issue.findOne({ where: { planId, userId } }),
    ]);
    return {
      planId: plan.id,
      revision: plan.revision,
      version: ws?.version ?? 0,
      draft: {
        title: ws?.draftTitle ?? plan.title,
        body: ws?.draftBody ?? (plan.goal || plan.raw),
        repositoryId: ws?.draftRepositoryId ?? null,
        label: ws?.draftLabel ?? null,
      },
      manual: Boolean(ws?.manual),
      openQuestion: null,
      reselect: null,
      pendingSuggestion: null,
      undoableTurnId: null,
      activeTurn: null,
      activePublication: null,
      issue: issueRow ? projectIssueSummary(issueRow) : null,
    };
  }

  private async requireRepo(
    userId: string,
    repositoryId: string,
  ): Promise<AdminUpdatePlanRepository> {
    const repoRow = await this.githubRepoRepo.findOne({
      where: { userId, repositoryId },
    });
    if (!repoRow) {
      throw new StudioHttpException(
        HttpStatus.NOT_FOUND,
        'REPO_NOT_FOUND',
        '仓库未添加或不属于当前账号',
      );
    }
    return repoRow;
  }

  private async tryDecryptToken(userId: string): Promise<string | null> {
    if (!this.encryptionKey) return null;
    const cfg = await this.configRepo.findOne({ where: { userId } });
    if (!cfg?.tokenEncrypted) return null;
    try {
      return decrypt(cfg.tokenEncrypted, this.encryptionKey);
    } catch {
      this.logger.warn({ event: 'update_plan_github.token_decrypt_failed', userId });
      return null;
    }
  }

  private async requireDecryptedToken(userId: string): Promise<string> {
    return (await this.requireCredential(userId)).token;
  }

  private async requireCredential(userId: string) {
    if (!this.encryptionKey) {
      throw new StudioHttpException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'ENCRYPTION_KEY_MISSING',
        '服务端未配置 AGENT_ENCRYPTION_KEY，无法使用 GitHub 令牌',
      );
    }
    const cfg = await this.configRepo.findOne({ where: { userId } });
    if (!cfg?.tokenEncrypted) {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'TOKEN_REQUIRED',
        '请先在「项目与 GitHub 设置」中绑定 GitHub 访问令牌',
      );
    }
    try {
      return {
        token: decrypt(cfg.tokenEncrypted, this.encryptionKey),
        encrypted: cfg.tokenEncrypted,
      };
    } catch {
      throw new StudioHttpException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'TOKEN_DECRYPT_FAILED',
        '已保存的 GitHub 令牌无法解密，请重新绑定',
      );
    }
  }

  private async checkCredential(
    repos: ReturnType<UpdatePlanGitHubService['getRepos']>,
    userId: string,
    encrypted: string,
    repository?: AdminUpdatePlanRepository,
  ) {
    const config = await this.lockConfig(repos.config, userId);
    if (config?.tokenEncrypted !== encrypted) {
      throw new StudioHttpException(HttpStatus.CONFLICT, 'STALE_VERSION', '令牌已变更，请重新确认');
    }
    if (repository) {
      const current = await repos.githubRepo.findOne({
        where: { userId, repositoryId: repository.repositoryId },
      });
      if (
        !current ||
        current.fullName !== repository.fullName ||
        current.visibility !== repository.visibility
      ) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'REPO_METADATA_CHANGED',
          '仓库已变更，请重新确认',
        );
      }
    }
    return config;
  }

  private async preflightPublication(userId: string, planId: string, dto: PublishPlanIssueDto) {
    const plan = await this.planRepo.findOne({ where: { userId, id: planId } });
    if (!plan) throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '更新计划不存在');
    const target = await this.requireRepo(userId, dto.approved.repositoryId);
    const credential = await this.requireCredential(userId);
    const { owner, repo } = this.splitFullName(target.fullName);
    const response = await this.githubClient.getRepository(credential.token, owner, repo);
    if (response.status !== 200 || !response.data) this.throwForGitHubError(response);
    const remote = response.data;
    const visibility =
      remote.visibility ??
      (remote.private === false ? 'public' : remote.private ? 'private' : null);
    if (
      String(remote.id) !== target.repositoryId ||
      remote.full_name !== dto.repositoryName ||
      visibility !== dto.visibility ||
      target.fullName !== dto.repositoryName ||
      target.visibility !== dto.visibility
    ) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'REPO_METADATA_CHANGED',
        '仓库标识、名称或公开范围已变更，请在设置中重新校验仓库并确认发布范围',
      );
    }
    if (remote.has_issues !== true || remote.archived || remote.disabled) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'REPO_ISSUES_DISABLED',
        '目标仓库已关闭 Issues 或已归档、禁用',
      );
    }
    const label = dto.approved.label?.trim();
    if (label) {
      const result = await this.githubClient.getLabel(credential.token, owner, repo, label);
      if (result.status === 404 || (result.status === 200 && result.data?.name !== label)) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'LABEL_CHANGED',
          '所选标签已移除或更名，请重新选择标签',
        );
      }
      if (result.status !== 200 || !result.data) this.throwForGitHubError(result);
    }
    return credential;
  }

  private parseRepositoryInput(input: string): { owner: string; repo: string } {
    const trimmed = input.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      if (!/^https:\/\/github\.com\//i.test(trimmed)) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          '仅支持 github.com 仓库链接或 owner/repo 格式',
        );
      }
    }
    const stripped = trimmed
      .replace(/^https:\/\/github\.com\//i, '')
      .replace(/[?#].*$/, '')
      .replace(/\/+$/, '')
      .replace(/\.git$/i, '');

    if (!GITHUB_OWNER_REPO_RE.test(stripped) || /\.\.?$/.test(stripped)) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'VALIDATION_ERROR',
        '仓库格式无效，请输入 owner/repo 或 https://github.com/owner/repo',
      );
    }
    return this.splitFullName(stripped);
  }

  private splitFullName(fullName: string): { owner: string; repo: string } {
    const idx = fullName.indexOf('/');
    return {
      owner: fullName.slice(0, idx),
      repo: fullName.slice(idx + 1),
    };
  }

  private extractLabelNames(labels: Array<{ name: string } | string> | undefined): string[] {
    if (!Array.isArray(labels)) return [];
    return labels
      .map((l) => (typeof l === 'string' ? l : l?.name))
      .filter((name): name is string => Boolean(name && name.trim()));
  }

  private computePublicationDigest(
    planId: string,
    dto: PublishPlanIssueDto,
    approved: { title: string; body: string; repositoryId: string; label: string | null },
  ): string {
    return createHash('sha256')
      .update(
        JSON.stringify({
          planId,
          revision: dto.revision,
          version: dto.version,
          approved,
          repositoryName: dto.repositoryName,
          visibility: dto.visibility,
        }),
      )
      .digest('hex');
  }

  private toPublicationView(pub: AdminUpdatePlanPublication): PublicationView {
    return {
      publicationId: pub.id,
      clientRequestId: pub.clientRequestId,
      status: pub.status,
      approved: {
        title: pub.approvedTitle,
        body: pub.approvedBody,
        repositoryId: pub.repositoryId,
        label: pub.approvedLabel,
      },
      repositoryName: pub.repositoryName,
      visibility: pub.visibility,
      createdAt: pub.createdAt.toISOString(),
      updatedAt: pub.updatedAt.toISOString(),
      ...(pub.errorCode ? { errorCode: pub.errorCode } : {}),
      ...(pub.linkId ? { linkId: pub.linkId } : {}),
      ...(pub.githubIssueId ? { issueId: pub.githubIssueId } : {}),
      ...(pub.issueNumber ? { number: pub.issueNumber } : {}),
      ...(pub.labelApplied !== null ? { labelApplied: Boolean(pub.labelApplied) } : {}),
      ...(pub.resolution ? { resolution: pub.resolution } : {}),
    };
  }

  private throwForGitHubError(
    res: GitHubRestResponse<unknown>,
    invalidTokenCodeOverride?: string,
  ): never {
    if (res.networkError) {
      throw new StudioHttpException(
        HttpStatus.GATEWAY_TIMEOUT,
        'UPSTREAM_TIMEOUT',
        '连接 GitHub 超时或网络中断，请稍后重试',
      );
    }
    if (res.isRateLimited) {
      throw new StudioHttpException(
        HttpStatus.TOO_MANY_REQUESTS,
        'RATE_LIMITED',
        '已触发 GitHub API 限流，请稍后再试',
        res.retryAfterSeconds !== null ? { retryAfterSeconds: res.retryAfterSeconds } : undefined,
      );
    }
    if (res.status === 401) {
      throw new StudioHttpException(
        invalidTokenCodeOverride ? HttpStatus.UNPROCESSABLE_ENTITY : HttpStatus.BAD_GATEWAY,
        invalidTokenCodeOverride ?? 'GITHUB_TOKEN_INVALID',
        'GitHub 访问令牌无效或已过期，请在「项目与 GitHub 设置」中重新绑定',
      );
    }
    if (res.status === 403) {
      if (invalidTokenCodeOverride) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          invalidTokenCodeOverride,
          'GitHub 拒绝了该令牌请求，请检查令牌权限或有效期',
        );
      }
      const issuesDisabled = res.errorCode === 'GITHUB_ISSUES_DISABLED';
      throw new StudioHttpException(
        HttpStatus.FORBIDDEN,
        res.errorCode ?? 'GITHUB_FORBIDDEN',
        issuesDisabled
          ? '目标仓库已关闭 Issues 功能'
          : 'GitHub 权限不足，请确认令牌已授予目标仓库的 Issues: Read and write 权限',
      );
    }
    if (res.status === 404 || res.status === 410) {
      throw new StudioHttpException(
        HttpStatus.NOT_FOUND,
        'GITHUB_NOT_FOUND',
        '目标仓库或 Issue 不存在，或当前令牌无权访问',
      );
    }
    if (res.status === 422) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'GITHUB_VALIDATION_FAILED',
        'GitHub 参数校验未通过，请检查标题、正文和标签',
      );
    }
    if (res.status === 400) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'GITHUB_BAD_REQUEST',
        'GitHub 拒绝了请求，请检查参数',
      );
    }
    throw new StudioHttpException(
      HttpStatus.BAD_GATEWAY,
      'UPSTREAM_ERROR',
      'GitHub 服务响应异常，请稍后重试',
    );
  }
}
