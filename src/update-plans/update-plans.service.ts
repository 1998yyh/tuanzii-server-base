import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, Repository, SelectQueryBuilder } from 'typeorm';
import { AdminUpdatePlan } from './entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from './entities/admin-update-plan-workspace.entity';
import { AdminUpdatePlanRepoDefault } from './entities/admin-update-plan-repo-default.entity';
import { AdminUpdatePlanIssue } from './entities/admin-update-plan-issue.entity';
import {
  BaseQueryUpdatePlansDto,
  CreateUpdatePlanDto,
  QueryUpdatePlansBoardDto,
  QueryUpdatePlansDto,
  UpdateUpdatePlanDto,
} from './dto/update-plans.dto';
import {
  DEFAULT_BOARD_STAGES,
  DEFAULT_PROJECT,
  UPDATE_PLAN_STAGES,
  UpdatePlanLevel,
  UpdatePlanStage,
} from './update-plans.constants';
import { IssueSummaryView, projectIssueSummary } from './studio/studio.types';

export interface PlanSummaryView {
  id: string;
  revision: number;
  title: string;
  project: string;
  stage: UpdatePlanStage;
  level: UpdatePlanLevel;
  targetVersion: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  excerpt: string;
  issue?: IssueSummaryView | null;
  hasConversation?: boolean;
  hasPendingPublication?: boolean;
}

export interface PlanDetailView {
  id: string;
  revision: number;
  title: string;
  project: string;
  stage: UpdatePlanStage;
  level: UpdatePlanLevel;
  targetVersion: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  raw: string;
  goal: string;
  criteria: string;
  issue?: IssueSummaryView | null;
  hasConversation?: boolean;
  hasPendingPublication?: boolean;
}

export type StageCounts = Record<UpdatePlanStage, number>;

export interface PlanListResponse {
  total: number;
  counts: StageCounts;
  projects: string[];
  versions: string[];
  items: PlanSummaryView[];
  nextCursor: string | null;
}

export interface PlanBoardLane {
  stage: UpdatePlanStage;
  total: number;
  items: PlanSummaryView[];
  nextCursor: string | null;
}

export interface PlanBoardResponse {
  total: number;
  counts: StageCounts;
  projects: string[];
  versions: string[];
  lanes: PlanBoardLane[];
}

export interface CreatePlanResult {
  created: boolean;
  plan: PlanDetailView;
}

interface NormalizedFilters {
  archived: boolean;
  q: string;
  project: string | null;
  stage: UpdatePlanStage | null;
  level: UpdatePlanLevel | null;
  targetVersion: string | null;
  hasIssue: boolean | null;
}

interface CursorPayload {
  t: number;
  id: string;
  fh: string;
}

@Injectable()
export class UpdatePlansService {
  private readonly logger = new Logger(UpdatePlansService.name);

  constructor(
    @InjectRepository(AdminUpdatePlan)
    private readonly planRepo: Repository<AdminUpdatePlan>,
    @Optional()
    private readonly dataSource?: DataSource,
    @Optional()
    @InjectRepository(AdminUpdatePlanWorkspace)
    private readonly workspaceRepo?: Repository<AdminUpdatePlanWorkspace>,
    @Optional()
    @InjectRepository(AdminUpdatePlanRepoDefault)
    private readonly repoDefaultRepo?: Repository<AdminUpdatePlanRepoDefault>,
    @Optional()
    @InjectRepository(AdminUpdatePlanIssue)
    private readonly issueRepo?: Repository<AdminUpdatePlanIssue>,
  ) {}

  async create(userId: string, dto: CreateUpdatePlanDto): Promise<CreatePlanResult> {
    const raw = this.normalizeRaw(dto.raw);
    const title = this.normalizeTitle(dto.title, raw);
    const goal = this.normalizeMultiline(dto.goal ?? '');
    const criteria = this.normalizeMultiline(dto.criteria ?? '');
    const project = this.normalizeProject(dto.project);
    const stage: UpdatePlanStage = dto.stage ?? 'inbox';
    const level: UpdatePlanLevel = dto.level ?? 'unset';
    const targetVersion =
      dto.targetVersion === undefined || dto.targetVersion === null
        ? null
        : this.normalizeTargetVersion(dto.targetVersion);

    const createDigest = this.computeCreateDigest({
      raw,
      title,
      goal,
      criteria,
      project,
      stage,
      level,
      targetVersion,
    });

    const existing = await this.planRepo.findOne({
      where: { userId, clientRequestId: dto.clientRequestId },
    });
    if (existing) {
      return await this.resolveIdempotentCreate(existing, createDigest);
    }

    const now = new Date();
    const entity = this.planRepo.create({
      id: randomUUID(),
      userId,
      clientRequestId: dto.clientRequestId,
      createDigest,
      raw,
      title,
      goal,
      criteria,
      project,
      stage,
      level,
      targetVersion,
      revision: 1,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });

    try {
      const saved = await this.planRepo.save(entity);
      this.logger.log({
        event: 'update_plan.created',
        planId: saved.id,
        stage: saved.stage,
      });
      return { created: true, plan: this.toDetailView(saved) };
    } catch (error) {
      if (this.isDuplicateKeyError(error)) {
        const raced = await this.planRepo.findOne({
          where: { userId, clientRequestId: dto.clientRequestId },
        });
        if (raced) {
          return await this.resolveIdempotentCreate(raced, createDigest);
        }
      }
      throw error;
    }
  }

  async list(userId: string, query: QueryUpdatePlansDto): Promise<PlanListResponse> {
    const filters = this.normalizeFilters(query);
    const limit = query.limit ?? 30;
    const filterHash = this.computeFilterHash(filters);
    const decodedCursor = query.cursor ? this.decodeCursor(query.cursor, filterHash) : null;

    const run = async (manager?: EntityManager): Promise<PlanListResponse> => {
      const repo = manager ? manager.getRepository(AdminUpdatePlan) : this.planRepo;
      const [counts, projects, versions, rows] = await Promise.all([
        this.queryStageCounts(repo, userId, filters),
        this.queryProjects(repo, userId, manager),
        this.queryVersions(repo, userId),
        this.queryPageRows(repo, userId, filters, limit, decodedCursor),
      ]);

      const hasMore = rows.length > limit;
      const slice = hasMore ? rows.slice(0, limit) : rows;
      const last = slice.at(-1);
      const nextCursor = hasMore && last ? this.encodeCursor(last, filterHash) : null;
      const total = filters.stage ? counts[filters.stage] : this.sumCounts(counts);
      const pageIds = slice.map((item) => item.id);
      const [workspaceFlags, issueMap] = await Promise.all([
        this.findWorkspaceFlags(userId, pageIds, manager),
        this.findIssueMap(userId, pageIds, manager),
      ]);

      return {
        total,
        counts,
        projects,
        versions,
        items: slice.map((item) =>
          this.toSummaryView(item, workspaceFlags.get(item.id), issueMap.get(item.id) ?? null),
        ),
        nextCursor,
      };
    };

    return this.runReadTransaction(run);
  }

  async getBoard(userId: string, query: QueryUpdatePlansBoardDto): Promise<PlanBoardResponse> {
    const filters = this.normalizeFilters(query);
    const perStage = query.perStage ?? 12;

    const run = async (manager?: EntityManager): Promise<PlanBoardResponse> => {
      const repo = manager ? manager.getRepository(AdminUpdatePlan) : this.planRepo;
      const [counts, projects, versions] = await Promise.all([
        this.queryStageCounts(repo, userId, filters),
        this.queryProjects(repo, userId, manager),
        this.queryVersions(repo, userId),
      ]);

      const stagesToLoad: UpdatePlanStage[] = filters.stage
        ? [filters.stage]
        : counts.paused > 0
          ? [...DEFAULT_BOARD_STAGES, 'paused']
          : [...DEFAULT_BOARD_STAGES];

      const rawLanes = await Promise.all(
        stagesToLoad.map(async (stage) => {
          const laneFilters: NormalizedFilters = { ...filters, stage };
          const laneFilterHash = this.computeFilterHash(laneFilters);
          const rows = await this.queryPageRows(repo, userId, laneFilters, perStage, null);
          const hasMore = rows.length > perStage;
          const slice = hasMore ? rows.slice(0, perStage) : rows;
          const last = slice.at(-1);
          return {
            stage,
            total: counts[stage],
            slice,
            nextCursor: hasMore && last ? this.encodeCursor(last, laneFilterHash) : null,
          };
        }),
      );

      const allIds = rawLanes.flatMap((lane) => lane.slice.map((item) => item.id));
      const [workspaceFlags, issueMap] = await Promise.all([
        this.findWorkspaceFlags(userId, allIds, manager),
        this.findIssueMap(userId, allIds, manager),
      ]);

      const lanes = rawLanes.map((lane) => ({
        stage: lane.stage,
        total: lane.total,
        items: lane.slice.map((item) =>
          this.toSummaryView(item, workspaceFlags.get(item.id), issueMap.get(item.id) ?? null),
        ),
        nextCursor: lane.nextCursor,
      }));

      const total = filters.stage ? counts[filters.stage] : this.sumCounts(counts);
      return {
        total,
        counts,
        projects,
        versions,
        lanes,
      };
    };

    return this.runReadTransaction(run);
  }

  async findOne(userId: string, id: string): Promise<PlanDetailView> {
    const plan = await this.planRepo.findOne({ where: { id, userId } });
    if (!plan) {
      throw new NotFoundException('更新计划不存在');
    }
    const [workspaceFlags, issueMap] = await Promise.all([
      this.findWorkspaceFlags(userId, [plan.id]),
      this.findIssueMap(userId, [plan.id]),
    ]);
    return this.toDetailView(plan, workspaceFlags.get(plan.id), issueMap.get(plan.id) ?? null);
  }

  async update(userId: string, id: string, dto: UpdateUpdatePlanDto): Promise<PlanDetailView> {
    const hasMutableField =
      dto.title !== undefined ||
      dto.goal !== undefined ||
      dto.criteria !== undefined ||
      dto.project !== undefined ||
      dto.stage !== undefined ||
      dto.level !== undefined ||
      dto.targetVersion !== undefined ||
      dto.archived !== undefined;

    if (!hasMutableField) {
      throw new BadRequestException('至少需要提供一个要更新的字段');
    }

    const exec = async (manager?: EntityManager): Promise<PlanDetailView> => {
      const repo = manager ? manager.getRepository(AdminUpdatePlan) : this.planRepo;
      const existing = await repo.findOne({ where: { id, userId } });
      if (!existing) {
        throw new NotFoundException('更新计划不存在');
      }
      if (existing.revision !== dto.revision) {
        throw new ConflictException('计划已被其他操作更新，请刷新核对最新内容');
      }

      const now = new Date();
      const patch: Partial<AdminUpdatePlan> = { updatedAt: now };

      if (dto.title !== undefined) {
        patch.title = this.normalizeTitle(dto.title, existing.raw);
      }
      if (dto.goal !== undefined) {
        patch.goal = this.normalizeMultiline(dto.goal);
      }
      if (dto.criteria !== undefined) {
        patch.criteria = this.normalizeMultiline(dto.criteria);
      }
      if (dto.project !== undefined) {
        patch.project = this.normalizeProject(dto.project);
      }
      if (dto.stage !== undefined) {
        patch.stage = dto.stage;
      }
      if (dto.level !== undefined) {
        patch.level = dto.level;
      }
      if (dto.targetVersion !== undefined) {
        patch.targetVersion =
          dto.targetVersion === null ? null : this.normalizeTargetVersion(dto.targetVersion);
      }
      if (dto.archived !== undefined) {
        patch.archivedAt = dto.archived ? (existing.archivedAt ?? now) : null;
      }

      const result = await repo
        .createQueryBuilder()
        .update(AdminUpdatePlan)
        .set({
          ...patch,
          revision: () => 'revision + 1',
        })
        .where('id = :id AND user_id = :userId AND revision = :revision', {
          id,
          userId,
          revision: dto.revision,
        })
        .execute();

      if (!result.affected) {
        throw new ConflictException('计划已被其他操作更新，请刷新核对最新内容');
      }

      const updated = await repo.findOne({ where: { id, userId } });
      if (!updated) {
        throw new NotFoundException('更新计划不存在');
      }

      this.logger.log({
        event: 'update_plan.updated',
        planId: updated.id,
        revision: updated.revision,
        stage: updated.stage,
        archived: updated.archivedAt !== null,
      });

      const [workspaceFlags, issueMap] = await Promise.all([
        this.findWorkspaceFlags(userId, [updated.id], manager),
        this.findIssueMap(userId, [updated.id], manager),
      ]);
      return this.toDetailView(
        updated,
        workspaceFlags.get(updated.id),
        issueMap.get(updated.id) ?? null,
      );
    };

    if (this.dataSource) {
      return this.dataSource.transaction((manager) => exec(manager));
    }
    return exec();
  }

  private async runReadTransaction<T>(fn: (manager?: EntityManager) => Promise<T>): Promise<T> {
    if (this.dataSource) {
      return this.dataSource.transaction('REPEATABLE READ', (manager) => fn(manager));
    }
    return fn();
  }

  private async resolveIdempotentCreate(
    existing: AdminUpdatePlan,
    incomingDigest: string,
  ): Promise<CreatePlanResult> {
    if (existing.createDigest !== incomingDigest) {
      throw new ConflictException('该创建请求号已被用于不同内容，请重新提交');
    }
    const [workspaceFlags, issueMap] = await Promise.all([
      this.findWorkspaceFlags(existing.userId, [existing.id]),
      this.findIssueMap(existing.userId, [existing.id]),
    ]);
    return {
      created: false,
      plan: this.toDetailView(
        existing,
        workspaceFlags.get(existing.id),
        issueMap.get(existing.id) ?? null,
      ),
    };
  }

  private normalizeRaw(raw: string): string {
    const normalized = raw.replace(/\r\n/g, '\n').trim();
    if (!normalized || normalized.length > 10000) {
      throw new BadRequestException('原话长度需在 1 到 10000 字符之间');
    }
    return normalized;
  }

  private normalizeTitle(title: string | undefined, raw: string): string {
    const trimmed = title?.trim() ?? '';
    if (trimmed) {
      if (trimmed.length > 120) {
        throw new BadRequestException('标题最多 120 个字符');
      }
      return trimmed;
    }
    const firstLine =
      raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line.length > 0) ?? raw;
    return firstLine.slice(0, 40);
  }

  private normalizeMultiline(value: string): string {
    const normalized = value.replace(/\r\n/g, '\n');
    if (normalized.length > 4000) {
      throw new BadRequestException('文本长度不能超过 4000 个字符');
    }
    return normalized;
  }

  private normalizeProject(project?: string): string {
    if (project === undefined) return DEFAULT_PROJECT;
    const trimmed = project.trim();
    if (!trimmed || trimmed.length > 64) {
      throw new BadRequestException('项目名称长度需在 1 到 64 字符之间');
    }
    return trimmed;
  }

  private normalizeTargetVersion(version: string): string {
    const trimmed = version.trim();
    if (!trimmed || trimmed.length > 40) {
      throw new BadRequestException('目标版本长度需在 1 到 40 字符之间');
    }
    return trimmed;
  }

  private normalizeFilters(query: BaseQueryUpdatePlansDto): NormalizedFilters {
    return {
      archived: query.archived ?? false,
      q: query.q?.trim() ?? '',
      project: query.project?.trim() || null,
      stage: query.stage ?? null,
      level: query.level ?? null,
      targetVersion: query.targetVersion?.trim() || null,
      hasIssue: query.hasIssue ?? null,
    };
  }

  private computeCreateDigest(payload: {
    raw: string;
    title: string;
    goal: string;
    criteria: string;
    project: string;
    stage: UpdatePlanStage;
    level: UpdatePlanLevel;
    targetVersion: string | null;
  }): string {
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }

  private computeFilterHash(filters: NormalizedFilters): string {
    return createHash('sha256').update(JSON.stringify(filters)).digest('hex').slice(0, 16);
  }

  private encodeCursor(plan: AdminUpdatePlan, filterHash: string): string {
    const payload: CursorPayload = {
      t: plan.updatedAt.getTime(),
      id: plan.id,
      fh: filterHash,
    };
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }

  private decodeCursor(rawCursor: string, expectedFilterHash: string): CursorPayload {
    let parsed: unknown;
    try {
      const json = Buffer.from(rawCursor, 'base64url').toString('utf8');
      parsed = JSON.parse(json);
    } catch {
      throw new BadRequestException('分页游标格式无效');
    }

    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof (parsed as CursorPayload).t !== 'number' ||
      !Number.isFinite((parsed as CursorPayload).t) ||
      typeof (parsed as CursorPayload).id !== 'string' ||
      !(parsed as CursorPayload).id ||
      typeof (parsed as CursorPayload).fh !== 'string'
    ) {
      throw new BadRequestException('分页游标内容无效');
    }

    const cursor = parsed as CursorPayload;
    if (cursor.fh !== expectedFilterHash) {
      throw new BadRequestException('分页游标与当前筛选条件不匹配，请重新加载');
    }

    return cursor;
  }

  private applyBaseFilters(
    qb: SelectQueryBuilder<AdminUpdatePlan>,
    userId: string,
    filters: NormalizedFilters,
    includeStage: boolean,
  ): SelectQueryBuilder<AdminUpdatePlan> {
    qb.where('plan.user_id = :userId', { userId });
    if (filters.archived) {
      qb.andWhere('plan.archived_at IS NOT NULL');
    } else {
      qb.andWhere('plan.archived_at IS NULL');
    }

    if (filters.project) {
      qb.andWhere('plan.project = :project', { project: filters.project });
    }
    if (filters.level) {
      qb.andWhere('plan.level = :level', { level: filters.level });
    }
    if (filters.targetVersion) {
      qb.andWhere('plan.target_version = :targetVersion', {
        targetVersion: filters.targetVersion,
      });
    }
    if (filters.hasIssue === true) {
      qb.andWhere(
        'EXISTS (SELECT 1 FROM admin_update_plan_issues p_iss WHERE p_iss.plan_id = plan.id AND p_iss.user_id = :userId)',
        { userId },
      );
    } else if (filters.hasIssue === false) {
      qb.andWhere(
        'NOT EXISTS (SELECT 1 FROM admin_update_plan_issues p_iss WHERE p_iss.plan_id = plan.id AND p_iss.user_id = :userId)',
        { userId },
      );
    }
    if (filters.q) {
      const escaped = filters.q.replace(/!/g, '!!').replace(/%/g, '!%').replace(/_/g, '!_');
      const pattern = `%${escaped}%`;
      const hashNumMatch = /^#([1-9]\d*)$/.exec(filters.q);
      const qualifiedMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(filters.q);
      if (qualifiedMatch) {
        qb.andWhere(
          "(plan.title LIKE :q ESCAPE '!' OR plan.raw LIKE :q ESCAPE '!' OR plan.goal LIKE :q ESCAPE '!' OR plan.criteria LIKE :q ESCAPE '!' OR plan.project LIKE :q ESCAPE '!' OR plan.target_version LIKE :q ESCAPE '!' OR EXISTS (SELECT 1 FROM admin_update_plan_issues p_iss WHERE p_iss.plan_id = plan.id AND p_iss.user_id = :userId AND p_iss.sync_status <> 'inaccessible' AND LOWER(p_iss.repository_name) = :qIssueRepo AND p_iss.issue_number = :qIssueNum))",
          {
            q: pattern,
            userId,
            qIssueRepo: qualifiedMatch[1].toLowerCase(),
            qIssueNum: Number(qualifiedMatch[2]),
          },
        );
      } else if (hashNumMatch) {
        qb.andWhere(
          "(plan.title LIKE :q ESCAPE '!' OR plan.raw LIKE :q ESCAPE '!' OR plan.goal LIKE :q ESCAPE '!' OR plan.criteria LIKE :q ESCAPE '!' OR plan.project LIKE :q ESCAPE '!' OR plan.target_version LIKE :q ESCAPE '!' OR EXISTS (SELECT 1 FROM admin_update_plan_issues p_iss WHERE p_iss.plan_id = plan.id AND p_iss.user_id = :userId AND p_iss.sync_status <> 'inaccessible' AND p_iss.issue_number = :qIssueNum))",
          {
            q: pattern,
            userId,
            qIssueNum: Number(hashNumMatch[1]),
          },
        );
      } else {
        qb.andWhere(
          "(plan.title LIKE :q ESCAPE '!' OR plan.raw LIKE :q ESCAPE '!' OR plan.goal LIKE :q ESCAPE '!' OR plan.criteria LIKE :q ESCAPE '!' OR plan.project LIKE :q ESCAPE '!' OR plan.target_version LIKE :q ESCAPE '!' OR EXISTS (SELECT 1 FROM admin_update_plan_issues p_iss WHERE p_iss.plan_id = plan.id AND p_iss.user_id = :userId AND p_iss.sync_status <> 'inaccessible' AND (p_iss.issue_title LIKE :q ESCAPE '!' OR p_iss.repository_name LIKE :q ESCAPE '!')))",
          { q: pattern, userId },
        );
      }
    }
    if (includeStage && filters.stage) {
      qb.andWhere('plan.stage = :stage', { stage: filters.stage });
    }
    return qb;
  }

  private async queryStageCounts(
    repo: Repository<AdminUpdatePlan>,
    userId: string,
    filters: NormalizedFilters,
  ): Promise<StageCounts> {
    const counts: StageCounts = {
      inbox: 0,
      planned: 0,
      in_progress: 0,
      released: 0,
      paused: 0,
    };

    const qb = repo
      .createQueryBuilder('plan')
      .select('plan.stage', 'stage')
      .addSelect('COUNT(*)', 'cnt');
    this.applyBaseFilters(qb, userId, filters, false);
    qb.groupBy('plan.stage');

    const rows = await qb.getRawMany<{ stage: string; cnt: string }>();
    for (const row of rows) {
      if ((UPDATE_PLAN_STAGES as readonly string[]).includes(row.stage)) {
        counts[row.stage as UpdatePlanStage] = Number(row.cnt) || 0;
      }
    }
    return counts;
  }

  private async queryProjects(
    repo: Repository<AdminUpdatePlan>,
    userId: string,
    manager?: EntityManager,
  ): Promise<string[]> {
    const defaultRepo = manager
      ? manager.getRepository(AdminUpdatePlanRepoDefault)
      : this.repoDefaultRepo;
    const configured = defaultRepo
      ? await defaultRepo.find({
          where: { userId },
          order: { createdAt: 'ASC', project: 'ASC' },
        })
      : [];

    const rows = await repo
      .createQueryBuilder('plan')
      .select('DISTINCT plan.project', 'project')
      .where('plan.user_id = :userId', { userId })
      .orderBy('plan.project', 'ASC')
      .getRawMany<{ project: string }>();

    const result: string[] = [];
    const seen = new Set<string>();
    for (const item of configured) {
      const name = item.project?.trim();
      if (name && name !== DEFAULT_PROJECT && !seen.has(name)) {
        seen.add(name);
        result.push(name);
      }
    }
    for (const row of rows) {
      const name = row.project?.trim();
      if (name && name !== DEFAULT_PROJECT && !seen.has(name)) {
        seen.add(name);
        result.push(name);
      }
    }
    return result;
  }

  private async queryVersions(
    repo: Repository<AdminUpdatePlan>,
    userId: string,
  ): Promise<string[]> {
    const rows = await repo
      .createQueryBuilder('plan')
      .select('DISTINCT plan.target_version', 'targetVersion')
      .where('plan.user_id = :userId', { userId })
      .andWhere('plan.target_version IS NOT NULL')
      .orderBy('plan.target_version', 'DESC')
      .getRawMany<{ targetVersion: string }>();

    return rows.map((row) => row.targetVersion).filter(Boolean);
  }

  private async queryPageRows(
    repo: Repository<AdminUpdatePlan>,
    userId: string,
    filters: NormalizedFilters,
    limit: number,
    cursor: CursorPayload | null,
  ): Promise<AdminUpdatePlan[]> {
    const qb = repo.createQueryBuilder('plan');
    this.applyBaseFilters(qb, userId, filters, true);

    if (cursor) {
      const cursorDate = new Date(cursor.t);
      qb.andWhere(
        '(plan.updated_at < :cursorDate OR (plan.updated_at = :cursorDate AND plan.id < :cursorId))',
        {
          cursorDate,
          cursorId: cursor.id,
        },
      );
    }

    qb.orderBy('plan.updated_at', 'DESC')
      .addOrderBy('plan.id', 'DESC')
      .take(limit + 1);

    return qb.getMany();
  }

  private sumCounts(counts: StageCounts): number {
    return counts.inbox + counts.planned + counts.in_progress + counts.released + counts.paused;
  }

  private async findWorkspaceFlags(
    userId: string,
    planIds: string[],
    manager?: EntityManager,
  ): Promise<Map<string, { hasConversation: boolean; hasPendingPublication: boolean }>> {
    const repo = manager ? manager.getRepository(AdminUpdatePlanWorkspace) : this.workspaceRepo;
    if (!repo || !planIds.length) return new Map();
    const rows = await repo.find({
      where: { userId, planId: In(planIds) },
      select: { planId: true, nextSeq: true, activePublicationId: true },
    });
    return new Map(
      rows.map((row) => [
        row.planId,
        {
          hasConversation: row.nextSeq > 1,
          hasPendingPublication: Boolean(row.activePublicationId),
        },
      ]),
    );
  }

  private async findIssueMap(
    userId: string,
    planIds: string[],
    manager?: EntityManager,
  ): Promise<Map<string, IssueSummaryView>> {
    const map = new Map<string, IssueSummaryView>();
    if (!planIds.length) return map;
    const repo = manager ? manager.getRepository(AdminUpdatePlanIssue) : this.issueRepo;
    if (!repo) return map;
    const rows = await repo.find({
      where: { userId, planId: In(planIds) },
    });
    for (const row of rows) {
      map.set(row.planId, projectIssueSummary(row));
    }
    return map;
  }

  private toSummaryView(
    plan: AdminUpdatePlan,
    flags?: { hasConversation: boolean; hasPendingPublication: boolean },
    issue: IssueSummaryView | null = null,
  ): PlanSummaryView {
    const excerptSource = (plan.goal.trim() || plan.raw.trim()).replace(/\s+/g, ' ');
    return {
      id: plan.id,
      revision: plan.revision,
      title: plan.title,
      project: plan.project,
      stage: plan.stage,
      level: plan.level,
      targetVersion: plan.targetVersion,
      archivedAt: plan.archivedAt ? plan.archivedAt.toISOString() : null,
      createdAt: plan.createdAt.toISOString(),
      updatedAt: plan.updatedAt.toISOString(),
      excerpt: excerptSource.slice(0, 160),
      issue,
      hasConversation: flags?.hasConversation ?? false,
      hasPendingPublication: flags?.hasPendingPublication ?? false,
    };
  }

  private toDetailView(
    plan: AdminUpdatePlan,
    flags?: { hasConversation: boolean; hasPendingPublication: boolean },
    issue: IssueSummaryView | null = null,
  ): PlanDetailView {
    return {
      id: plan.id,
      revision: plan.revision,
      title: plan.title,
      project: plan.project,
      stage: plan.stage,
      level: plan.level,
      targetVersion: plan.targetVersion,
      archivedAt: plan.archivedAt ? plan.archivedAt.toISOString() : null,
      createdAt: plan.createdAt.toISOString(),
      updatedAt: plan.updatedAt.toISOString(),
      raw: plan.raw,
      goal: plan.goal,
      criteria: plan.criteria,
      issue,
      hasConversation: flags?.hasConversation ?? false,
      hasPendingPublication: flags?.hasPendingPublication ?? false,
    };
  }

  private isDuplicateKeyError(error: unknown): boolean {
    const err = error as {
      code?: string;
      errno?: number;
      driverError?: { code?: string; errno?: number };
    } | null;
    const code = err?.driverError?.code ?? err?.code;
    const errno = err?.driverError?.errno ?? err?.errno;
    return code === 'ER_DUP_ENTRY' || errno === 1062;
  }
}
