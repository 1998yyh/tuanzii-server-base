import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomUUID } from 'node:crypto';
import { DataSource, EntityManager, In, LessThan, Repository } from 'typeorm';
import { AdminUpdatePlan } from '../entities/admin-update-plan.entity';
import { AdminUpdatePlanWorkspace } from '../entities/admin-update-plan-workspace.entity';
import {
  AdminUpdatePlanTurn,
  PlanSuggestionPayload,
  PlanTurnBeforeSnapshot,
} from '../entities/admin-update-plan-turn.entity';
import {
  AdminUpdatePlanMessage,
  AnswerSnapshotPayload,
  InteractionChoice,
  InteractionPayload,
  OptionId,
} from '../entities/admin-update-plan-message.entity';
import { AdminUpdatePlanIssue } from '../entities/admin-update-plan-issue.entity';
import { AdminUpdatePlanPublication } from '../entities/admin-update-plan-publication.entity';
import { AdminUpdatePlanRepoDefault } from '../entities/admin-update-plan-repo-default.entity';
import { AdminUpdatePlanRepository } from '../entities/admin-update-plan-repository.entity';
import {
  FinishTurnDto,
  QueryStudioDto,
  QuestionDraftDto,
  SaveStudioDto,
  StudioPlanPatchDto,
  SubmitTurnDto,
  TurnInputDto,
  UndoTurnDto,
} from '../dto/update-plan-studio.dto';
import { DEFAULT_PROJECT } from '../update-plans.constants';
import { StudioHttpException } from './studio-errors';
import {
  BeginTurnResultView,
  IssueSummaryView,
  PlanMessageView,
  PromptContextHistoryItem,
  PromptContextView,
  StudioActivePublicationView,
  StudioDraftView,
  StudioPageView,
  StudioReselectView,
  StudioStateView,
  TurnResultView,
  projectIssueSummary,
} from './studio.types';

const TURN_LEASE_MS = 60_000;
const MAX_HISTORY_TURNS = 6;
const MAX_HISTORY_CHARS = 12_000;
const DEFAULT_PAGE_LIMIT = 30;
const OPTION_ID_ORDER: readonly OptionId[] = ['o1', 'o2', 'o3'];
const CONFIRM_OPTIONS: readonly InteractionChoice[] = [
  { id: 'o1', label: '确认' },
  { id: 'o2', label: '继续修改' },
  { id: 'o3', label: '取消' },
];
const FORBIDDEN_OPTION_RE = /(?:https?:\/\/|\/api\/|javascript:|data:)/i;
const MAX_DEADLOCK_RETRIES = 2;
const PLAN_PATCH_KEYS: ReadonlyArray<keyof StudioPlanPatchDto> = [
  'title',
  'goal',
  'criteria',
  'project',
  'stage',
  'level',
  'targetVersion',
];

@Injectable()
export class UpdatePlanStudioService {
  private readonly logger = new Logger(UpdatePlanStudioService.name);

  constructor(
    @InjectRepository(AdminUpdatePlan)
    private readonly planRepo: Repository<AdminUpdatePlan>,
    @InjectRepository(AdminUpdatePlanWorkspace)
    private readonly workspaceRepo: Repository<AdminUpdatePlanWorkspace>,
    @InjectRepository(AdminUpdatePlanTurn)
    private readonly turnRepo: Repository<AdminUpdatePlanTurn>,
    @InjectRepository(AdminUpdatePlanMessage)
    private readonly messageRepo: Repository<AdminUpdatePlanMessage>,
    @Optional()
    private readonly dataSource?: DataSource,
    @Optional()
    @InjectRepository(AdminUpdatePlanIssue)
    private readonly issueRepo?: Repository<AdminUpdatePlanIssue>,
    @Optional()
    @InjectRepository(AdminUpdatePlanPublication)
    private readonly publicationRepo?: Repository<AdminUpdatePlanPublication>,
    @Optional()
    @InjectRepository(AdminUpdatePlanRepoDefault)
    private readonly repoDefaultRepo?: Repository<AdminUpdatePlanRepoDefault>,
    @Optional()
    @InjectRepository(AdminUpdatePlanRepository)
    private readonly githubRepoRepo?: Repository<AdminUpdatePlanRepository>,
  ) {}

  async getStudio(userId: string, planId: string, query: QueryStudioDto): Promise<StudioPageView> {
    const limit = query.limit ?? DEFAULT_PAGE_LIMIT;
    await this.reclaimExpiredActiveTurnIfNeeded(userId, planId);
    await this.reclaimExpiredActivePublicationIfNeeded(userId, planId);

    const run = async (manager?: EntityManager): Promise<StudioPageView> => {
      const repos = this.getRepos(manager);
      const plan = await repos.plan.findOne({ where: { id: planId, userId } });
      if (!plan) {
        throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '更新计划不存在');
      }

      const workspace = await repos.workspace.findOne({ where: { planId, userId } });
      if (!workspace) {
        return {
          state: await this.buildVirtualStateWithLookup(repos, plan),
          messages: [],
          nextBeforeSeq: null,
        };
      }

      const rawMessages = await repos.message.find({
        where: {
          userId,
          planId,
          ...(query.beforeSeq !== undefined ? { seq: LessThan(query.beforeSeq) } : {}),
        },
        order: { seq: 'DESC' },
        take: limit + 1,
      });

      const hasMore = rawMessages.length > limit;
      const pageDesc = hasMore ? rawMessages.slice(0, limit) : rawMessages;
      const pageAsc = [...pageDesc].reverse();
      const nextBeforeSeq = hasMore && pageAsc.length ? pageAsc[0].seq : null;

      const [state, messages] = await Promise.all([
        this.buildStudioState(repos, plan, workspace),
        this.projectMessages(repos, planId, pageAsc),
      ]);

      return { state, messages, nextBeforeSeq };
    };

    return this.runReadTransaction(run);
  }

  async saveStudio(userId: string, planId: string, dto: SaveStudioDto): Promise<StudioStateView> {
    this.validateSaveDto(dto);

    return this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      let workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      const now = new Date();

      if (workspace) {
        await this.expireTurnInTx(repos, workspace, now);
        await this.expirePublicationInTx(repos, workspace, now);
      }

      await this.assertNotLinked(repos, userId, planId, plan.revision, workspace?.version ?? 0);

      if (workspace?.activeTurnId || workspace?.activePublicationId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'BUSY',
          '当前计划有正在进行的操作，请稍候完成后再试',
          { revision: plan.revision, version: workspace.version },
        );
      }

      const currentVersion = workspace?.version ?? 0;
      if (plan.revision !== dto.revision || currentVersion !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '工作区或计划已被更新，请刷新核对最新内容',
          { revision: plan.revision, version: currentVersion },
        );
      }

      if (dto.action === 'accept' || dto.action === 'keep') {
        if (!workspace || workspace.pendingSuggestionTurnId !== dto.suggestionTurnId) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'STALE_VERSION',
            '待处理建议已变化，请刷新后重试',
            { revision: plan.revision, version: currentVersion },
          );
        }

        const pendingTurn = await repos.turn.findOne({
          where: { id: dto.suggestionTurnId, userId, planId },
        });
        if (!pendingTurn) {
          throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '待处理建议不存在');
        }

        if (dto.action === 'accept') {
          if (!pendingTurn.suggestion) {
            throw new StudioHttpException(
              HttpStatus.CONFLICT,
              'STALE_VERSION',
              '该建议已处理，请刷新页面',
              { revision: plan.revision, version: workspace.version },
            );
          }
          workspace.draftTitle = pendingTurn.suggestion.title;
          workspace.draftBody = pendingTurn.suggestion.body;
          // 采用建议后仍保留手改保护标记
          workspace.manual = 1;
        }

        workspace.pendingSuggestionTurnId = null;
        workspace.version += 1;
        workspace.updatedAt = now;
        pendingTurn.suggestion = null;

        await repos.turn.save(pendingTurn);
        await repos.workspace.save(workspace);
        return this.buildStudioState(repos, plan, workspace);
      }

      // action === 'save'
      if (workspace?.pendingSuggestionTurnId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'PENDING_SUGGESTION_REQUIRED',
          '当前有待确认的新草稿建议，请先选择采用或保留现有草稿',
          { revision: plan.revision, version: workspace.version },
        );
      }

      const draft = dto.draft!;
      const normalizedTitle = draft.title.replace(/\r\n/g, '\n').trim();
      const normalizedBody = draft.body.replace(/\r\n/g, '\n');
      const normalizedRepoId = draft.repositoryId ?? null;
      const normalizedLabel = draft.label ? draft.label.trim() : null;

      if (normalizedRepoId === null && normalizedLabel !== null) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'VALIDATION_ERROR',
          '未选择仓库时不能设置标签',
        );
      }

      if (normalizedRepoId !== null && repos.githubRepo) {
        const repoExists = await repos.githubRepo.findOne({
          where: { userId, repositoryId: normalizedRepoId },
        });
        if (!repoExists) {
          throw new StudioHttpException(
            HttpStatus.UNPROCESSABLE_ENTITY,
            'VALIDATION_ERROR',
            '所选仓库未添加或不属于当前账号',
          );
        }
      }

      if (!workspace) {
        const initialDraft = this.buildInitialDraft(plan);
        const textEdited =
          normalizedTitle !== initialDraft.title || normalizedBody !== initialDraft.body;
        workspace = repos.workspace.create({
          planId: plan.id,
          userId,
          version: 1,
          nextSeq: 1,
          draftTitle: normalizedTitle,
          draftBody: normalizedBody,
          draftRepositoryId: normalizedRepoId,
          draftLabel: normalizedLabel,
          manual: textEdited ? 1 : 0,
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
        const textEdited =
          normalizedTitle !== workspace.draftTitle || normalizedBody !== workspace.draftBody;
        if (textEdited) {
          workspace.manual = 1;
        }
        workspace.draftTitle = normalizedTitle;
        workspace.draftBody = normalizedBody;
        workspace.draftRepositoryId = normalizedRepoId;
        workspace.draftLabel = normalizedLabel;
        if (workspace.undoableTurnId) {
          await this.clearTurnSnapshot(repos.turn, userId, planId, workspace.undoableTurnId);
          workspace.undoableTurnId = null;
        }
        workspace.version += 1;
        workspace.updatedAt = now;
      }

      let updatedPlan = plan;
      if (dto.planPatch) {
        updatedPlan = await this.applyPlanPatch(repos.plan, plan, dto.planPatch, now);
      }

      await repos.workspace.save(workspace);
      return this.buildStudioState(repos, updatedPlan, workspace);
    });
  }

  async getTurn(userId: string, planId: string, clientRequestId: string): Promise<TurnResultView> {
    await this.reclaimExpiredActiveTurnIfNeeded(userId, planId);
    await this.reclaimExpiredActivePublicationIfNeeded(userId, planId);

    return this.runReadTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await repos.plan.findOne({ where: { id: planId, userId } });
      if (!plan) {
        throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '更新计划不存在');
      }

      const turn = await repos.turn.findOne({
        where: { userId, planId, clientRequestId },
      });
      if (!turn) {
        throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '未找到对应对话轮次');
      }

      const workspace = await repos.workspace.findOne({ where: { planId, userId } });
      const state = workspace
        ? await this.buildStudioState(repos, plan, workspace)
        : await this.buildVirtualStateWithLookup(repos, plan);
      const messages = await this.loadTurnMessages(repos, planId, turn);

      return this.toTurnResultView(turn, messages, state);
    });
  }

  async undoTurn(userId: string, planId: string, dto: UndoTurnDto): Promise<StudioStateView> {
    return this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      const now = new Date();

      if (!workspace) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'TURN_NOT_UNDOABLE',
          '当前没有可撤回的轮次',
          { revision: plan.revision, version: 0 },
        );
      }

      await this.expireTurnInTx(repos, workspace, now);
      await this.expirePublicationInTx(repos, workspace, now);
      await this.assertNotLinked(repos, userId, planId, plan.revision, workspace.version);

      if (workspace.activeTurnId || workspace.activePublicationId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'BUSY',
          '当前计划有正在进行的操作，暂不可撤回',
          { revision: plan.revision, version: workspace.version },
        );
      }

      if (plan.revision !== dto.revision || workspace.version !== dto.version) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '工作区已被更新，请刷新后再试',
          { revision: plan.revision, version: workspace.version },
        );
      }

      if (workspace.undoableTurnId !== dto.turnId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'TURN_NOT_UNDOABLE',
          '该轮次已不可撤回',
          { revision: plan.revision, version: workspace.version },
        );
      }

      const turn = await this.lockTurn(repos.turn, userId, planId, dto.turnId);
      const commitNow = new Date();
      if (!turn || turn.status !== 'succeeded' || !turn.beforeSnapshot) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'TURN_NOT_UNDOABLE',
          '该轮次状态已变更，无法撤回',
          { revision: plan.revision, version: workspace.version },
        );
      }

      const snap = turn.beforeSnapshot;
      workspace.draftTitle = snap.draftTitle;
      workspace.draftBody = snap.draftBody;
      workspace.draftRepositoryId = snap.draftRepositoryId;
      workspace.draftLabel = snap.draftLabel;
      workspace.manual = snap.manual ? 1 : 0;
      workspace.openQuestionId = snap.openQuestionId;
      workspace.reselectAnswerId = snap.reselectAnswerId;
      workspace.pendingSuggestionTurnId = snap.pendingSuggestionTurnId;
      workspace.undoableTurnId = null;
      workspace.version += 1;
      workspace.updatedAt = commitNow;

      turn.status = 'undone';
      turn.undoneAt = commitNow;
      turn.beforeSnapshot = null;
      turn.suggestion = null;

      await repos.turn.save(turn);
      await repos.workspace.save(workspace);

      this.logger.log({
        event: 'update_plan_turn.undone',
        planId,
        turnId: turn.id,
        version: workspace.version,
      });

      return this.buildStudioState(repos, plan, workspace);
    });
  }

  async beginTurn(
    userId: string,
    planId: string,
    runId: string,
    dto: SubmitTurnDto,
  ): Promise<BeginTurnResultView> {
    this.validateTurnInput(dto.input);
    const requestDigest = this.computeTurnDigest(planId, dto);

    try {
      return await this.runWriteTransaction(async (manager) => {
        const repos = this.getRepos(manager);
        const plan = await this.lockPlan(repos.plan, userId, planId);
        let workspace = await this.lockWorkspace(repos.workspace, userId, planId);
        const now = new Date();

        if (workspace) {
          await this.expireTurnInTx(repos, workspace, now);
          await this.expirePublicationInTx(repos, workspace, now);
        }

        // 先查同一账号、同一请求号的既有轮次（幂等重放优先于版本校验）
        const existingTurn = await repos.turn.findOne({
          where: { userId, clientRequestId: dto.clientRequestId },
        });
        if (existingTurn) {
          return this.resolveExistingBeginTurn(
            repos,
            plan,
            workspace,
            existingTurn,
            planId,
            requestDigest,
          );
        }

        await this.assertNotLinked(repos, userId, planId, plan.revision, workspace?.version ?? 0);

        if (workspace?.activeTurnId || workspace?.activePublicationId) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'BUSY',
            '当前计划正在整理中，请等待本轮完成后再发送',
            { revision: plan.revision, version: workspace.version },
          );
        }

        if (workspace?.pendingSuggestionTurnId) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'PENDING_SUGGESTION_REQUIRED',
            '请先处理上一轮的新草稿建议，再继续对话',
            { revision: plan.revision, version: workspace.version },
          );
        }

        const currentVersion = workspace?.version ?? 0;
        if (plan.revision !== dto.revision || currentVersion !== dto.version) {
          throw new StudioHttpException(
            HttpStatus.CONFLICT,
            'STALE_VERSION',
            '工作区或计划已被更新，已保留你的输入，请同步后重试',
            { revision: plan.revision, version: currentVersion },
          );
        }

        if (!workspace) {
          const defaultRepositoryId = await this.resolveDefaultRepositoryId(
            repos,
            userId,
            plan.project,
          );
          const initialDraft = this.buildInitialDraft(plan, defaultRepositoryId);
          workspace = repos.workspace.create({
            planId: plan.id,
            userId,
            version: 0,
            nextSeq: 1,
            draftTitle: initialDraft.title,
            draftBody: initialDraft.body,
            draftRepositoryId: defaultRepositoryId,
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
        }

        const resolvedInput = await this.resolveTurnUserInput(
          repos,
          userId,
          plan,
          workspace,
          dto.input,
        );

        const beforeSnapshot: PlanTurnBeforeSnapshot = {
          draftTitle: workspace.draftTitle,
          draftBody: workspace.draftBody,
          draftRepositoryId: workspace.draftRepositoryId,
          draftLabel: workspace.draftLabel,
          manual: Boolean(workspace.manual),
          openQuestionId: workspace.openQuestionId,
          reselectAnswerId: workspace.reselectAnswerId,
          pendingSuggestionTurnId: workspace.pendingSuggestionTurnId,
        };

        const turnId = randomUUID();
        const userMsgId = randomUUID();
        const seq = workspace.nextSeq;
        const beginVersion = workspace.version + 1;
        const leaseUntil = new Date(now.getTime() + TURN_LEASE_MS);

        const context = await this.buildPromptContext(
          repos,
          userId,
          plan,
          workspace,
          resolvedInput.promptInput,
          resolvedInput.replacesAnswerId,
        );

        workspace.nextSeq = seq + 1;
        workspace.version = beginVersion;
        workspace.activeTurnId = turnId;
        workspace.updatedAt = now;

        const turn = repos.turn.create({
          id: turnId,
          userId,
          planId,
          clientRequestId: dto.clientRequestId,
          requestDigest,
          runId,
          planRevision: plan.revision,
          beginVersion,
          status: 'running',
          leaseUntil,
          modelName: null,
          errorCode: null,
          suggestion: null,
          beforeSnapshot,
          replacesAnswerId: resolvedInput.replacesAnswerId,
          createdAt: now,
          finishedAt: null,
          undoneAt: null,
        });

        const userMessage = repos.message.create({
          id: userMsgId,
          userId,
          planId,
          turnId,
          seq,
          role: 'user',
          content: resolvedInput.displayContent,
          payloadVersion: 1,
          interaction: null,
          answer: resolvedInput.answerSnapshot,
          createdAt: now,
        });

        await repos.workspace.save(workspace);
        await repos.turn.save(turn);
        await repos.message.save(userMessage);

        this.logger.log({
          event: 'update_plan_turn.started',
          planId,
          turnId,
          clientRequestId: dto.clientRequestId,
          beginVersion,
        });

        return {
          action: 'execute',
          turnId,
          beginVersion,
          leaseUntil: leaseUntil.toISOString(),
          context,
        };
      });
    } catch (error) {
      if (this.isDuplicateKeyError(error)) {
        const winner = await this.turnRepo.findOne({
          where: { userId, clientRequestId: dto.clientRequestId },
        });
        if (winner) {
          return this.runReadTransaction(async (manager) => {
            const repos = this.getRepos(manager);
            const plan = await repos.plan.findOne({ where: { id: planId, userId } });
            if (!plan) {
              throw new StudioHttpException(
                HttpStatus.CONFLICT,
                'REQUEST_MISMATCH',
                '该请求号已被用于不同参数，请刷新后重新发起',
              );
            }
            const workspace = await repos.workspace.findOne({ where: { planId, userId } });
            return this.resolveExistingBeginTurn(
              repos,
              plan,
              workspace,
              winner,
              planId,
              requestDigest,
            );
          });
        }
      }
      throw error;
    }
  }

  async finishTurn(
    userId: string,
    planId: string,
    turnId: string,
    runId: string,
    dto: FinishTurnDto,
  ): Promise<TurnResultView> {
    this.validateFinishDto(dto);

    const txResult = await this.runWriteTransaction<
      | { expired: true; revision: number; version: number }
      | { expired: false; view: TurnResultView }
    >(async (manager) => {
      const repos = this.getRepos(manager);
      const plan = await this.lockPlan(repos.plan, userId, planId);
      const workspace = await this.lockWorkspace(repos.workspace, userId, planId);
      const turn = await this.lockTurn(repos.turn, userId, planId, turnId);
      // 取得全部锁后再读取当前时钟，防止等锁期间租约已过期仍被误放行
      const now = new Date();

      if (!workspace || !turn) {
        throw new StudioHttpException(HttpStatus.NOT_FOUND, 'NOT_FOUND', '对应轮次不存在');
      }

      if (turn.runId !== runId) {
        throw new StudioHttpException(
          HttpStatus.FORBIDDEN,
          'FORBIDDEN',
          '运行号不匹配，禁止结算该轮次',
        );
      }

      // 同一 run_id 对已终态轮次重复结算，幂等返回原结果
      if (turn.status !== 'running') {
        const state = await this.buildStudioState(repos, plan, workspace);
        const messages = await this.loadTurnMessages(repos, planId, turn);
        return { expired: false, view: this.toTurnResultView(turn, messages, state) };
      }

      if (
        workspace.activeTurnId !== turnId ||
        workspace.version !== dto.beginVersion ||
        turn.beginVersion !== dto.beginVersion
      ) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'STALE_VERSION',
          '轮次执行权已失效，迟到结果不可写回',
          { revision: plan.revision, version: workspace.version },
        );
      }

      if (turn.leaseUntil.getTime() <= now.getTime()) {
        turn.status = 'failed';
        turn.errorCode = 'TURN_LEASE_EXPIRED';
        turn.finishedAt = now;
        turn.beforeSnapshot = null;
        turn.suggestion = null;
        workspace.activeTurnId = null;
        workspace.version += 1;
        workspace.updatedAt = now;
        await repos.turn.save(turn);
        await repos.workspace.save(workspace);
        // 正常返回让事务提交失败状态并释放占用，在事务外再抛出 409
        return { expired: true, revision: plan.revision, version: workspace.version };
      }

      if (dto.outcome === 'failure') {
        turn.status = 'failed';
        turn.errorCode = dto.errorCode!;
        turn.finishedAt = now;
        turn.beforeSnapshot = null;
        turn.suggestion = null;

        workspace.activeTurnId = null;
        workspace.version += 1;
        workspace.updatedAt = now;

        await repos.turn.save(turn);
        await repos.workspace.save(workspace);

        const state = await this.buildStudioState(repos, plan, workspace);
        const messages = await this.loadTurnMessages(repos, planId, turn);
        this.logger.warn({
          event: 'update_plan_turn.failed',
          planId,
          turnId,
          errorCode: turn.errorCode,
        });
        return { expired: false, view: this.toTurnResultView(turn, messages, state) };
      }

      // outcome === 'success'
      const userMessage = await repos.message.findOne({
        where: { userId, planId, turnId, role: 'user' },
      });

      let isConfirmCancelled = false;
      if (
        userMessage?.answer &&
        userMessage.answer.optionIds.length === 1 &&
        userMessage.answer.optionIds[0] === 'o3'
      ) {
        const qMsg = await repos.message.findOne({
          where: { id: userMessage.answer.questionId, userId, planId },
        });
        if (qMsg?.role === 'assistant' && qMsg.interaction?.kind === 'confirm') {
          isConfirmCancelled = true;
        }
      }

      const assistantMsgId = randomUUID();
      const assistantSeq = workspace.nextSeq;
      workspace.nextSeq = assistantSeq + 1;

      const interaction = dto.question
        ? this.buildSafeInteraction(assistantMsgId, dto.question)
        : null;

      const assistantMessage = repos.message.create({
        id: assistantMsgId,
        userId,
        planId,
        turnId,
        seq: assistantSeq,
        role: 'assistant',
        content: dto.reply!.trim(),
        payloadVersion: 1,
        interaction,
        answer: null,
        createdAt: now,
      });

      // 清理上一轮可撤回快照，避免每轮长期留存完整草稿
      if (workspace.undoableTurnId && workspace.undoableTurnId !== turnId) {
        await this.clearTurnSnapshot(repos.turn, userId, planId, workspace.undoableTurnId);
      }

      workspace.undoableTurnId = turnId;
      workspace.openQuestionId = interaction ? assistantMsgId : null;

      if (dto.suggestion && !isConfirmCancelled) {
        const cleanSuggestion: PlanSuggestionPayload = {
          title: dto.suggestion.title.replace(/\r\n/g, '\n').trim(),
          body: dto.suggestion.body.replace(/\r\n/g, '\n').trim(),
        };
        const planChangedDuringRun = plan.revision !== turn.planRevision;
        if (workspace.manual || planChangedDuringRun) {
          turn.suggestion = cleanSuggestion;
          workspace.pendingSuggestionTurnId = turnId;
        } else {
          workspace.draftTitle = cleanSuggestion.title;
          workspace.draftBody = cleanSuggestion.body;
          workspace.pendingSuggestionTurnId = null;
          turn.suggestion = null;
        }
      } else if (isConfirmCancelled) {
        turn.suggestion = null;
      }

      workspace.activeTurnId = null;
      workspace.version += 1;
      workspace.updatedAt = now;

      turn.status = 'succeeded';
      turn.modelName = dto.modelName!.trim();
      turn.errorCode = null;
      turn.finishedAt = now;

      await repos.message.save(assistantMessage);
      await repos.turn.save(turn);

      // 重算最近一条仍生效且包含可选项的用户回答指针
      workspace.reselectAnswerId = await this.recomputeReselectAnswerId(repos, userId, planId);
      await repos.workspace.save(workspace);

      const state = await this.buildStudioState(repos, plan, workspace);
      const messages = await this.loadTurnMessages(repos, planId, turn);

      this.logger.log({
        event: 'update_plan_turn.succeeded',
        planId,
        turnId,
        hasInteraction: Boolean(interaction),
        hasSuggestion: Boolean(dto.suggestion && !isConfirmCancelled),
        confirmCancelled: isConfirmCancelled,
        pendingSuggestion: Boolean(workspace.pendingSuggestionTurnId),
        version: workspace.version,
      });

      return { expired: false, view: this.toTurnResultView(turn, messages, state) };
    });

    if (txResult.expired) {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'STALE_VERSION',
        '本轮租约已超期，结果已丢弃',
        { revision: txResult.revision, version: txResult.version },
      );
    }

    return txResult.view;
  }

  /**
   * 批量查询指定计划列表中哪些计划已有对话记录（nextSeq > 1），供清单与看板附加 hasConversation。
   */
  async findConversationPlanIds(
    userId: string,
    planIds: string[],
    manager?: EntityManager,
  ): Promise<Set<string>> {
    if (!planIds.length) return new Set();
    const repo = manager ? manager.getRepository(AdminUpdatePlanWorkspace) : this.workspaceRepo;
    const rows = await repo.find({
      where: { userId, planId: In(planIds) },
      select: { planId: true, nextSeq: true },
    });
    const set = new Set<string>();
    for (const row of rows) {
      if (row.nextSeq > 1) set.add(row.planId);
    }
    return set;
  }

  private getRepos(manager?: EntityManager) {
    return {
      plan: manager ? manager.getRepository(AdminUpdatePlan) : this.planRepo,
      workspace: manager ? manager.getRepository(AdminUpdatePlanWorkspace) : this.workspaceRepo,
      turn: manager ? manager.getRepository(AdminUpdatePlanTurn) : this.turnRepo,
      message: manager ? manager.getRepository(AdminUpdatePlanMessage) : this.messageRepo,
      issue: manager ? manager.getRepository(AdminUpdatePlanIssue) : this.issueRepo,
      publication: manager
        ? manager.getRepository(AdminUpdatePlanPublication)
        : this.publicationRepo,
      repoDefault: manager
        ? manager.getRepository(AdminUpdatePlanRepoDefault)
        : this.repoDefaultRepo,
      githubRepo: manager ? manager.getRepository(AdminUpdatePlanRepository) : this.githubRepoRepo,
    };
  }

  private async runReadTransaction<T>(fn: (manager?: EntityManager) => Promise<T>): Promise<T> {
    if (this.dataSource) {
      return this.dataSource.transaction('REPEATABLE READ', (manager) => fn(manager));
    }
    return fn();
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
        if (this.isDeadlockError(error) && attempt < MAX_DEADLOCK_RETRIES) {
          attempt += 1;
          this.logger.warn({
            event: 'update_plan_studio.deadlock_retry',
            attempt,
          });
          continue;
        }
        throw error;
      }
    }
  }

  private async resolveExistingBeginTurn(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    plan: AdminUpdatePlan,
    workspace: AdminUpdatePlanWorkspace | null,
    existingTurn: AdminUpdatePlanTurn,
    planId: string,
    requestDigest: string,
  ): Promise<BeginTurnResultView> {
    if (existingTurn.planId !== planId || existingTurn.requestDigest !== requestDigest) {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'REQUEST_MISMATCH',
        '该请求号已被用于不同参数，请刷新后重新发起',
        { revision: plan.revision, version: workspace?.version ?? 0 },
      );
    }
    const state = workspace
      ? await this.buildStudioState(repos, plan, workspace)
      : await this.buildVirtualStateWithLookup(repos, plan);
    const messages = await this.loadTurnMessages(repos, planId, existingTurn);
    return {
      action: 'replay',
      result: this.toTurnResultView(existingTurn, messages, state),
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

  private isDeadlockError(error: unknown): boolean {
    const err = error as {
      code?: string;
      errno?: number;
      sqlState?: string;
      driverError?: { code?: string; errno?: number; sqlState?: string };
    } | null;
    const code = err?.driverError?.code ?? err?.code;
    const errno = err?.driverError?.errno ?? err?.errno;
    const sqlState = err?.driverError?.sqlState ?? err?.sqlState;
    return code === 'ER_LOCK_DEADLOCK' || errno === 1213 || sqlState === '40001';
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
    // 父计划行已持有排他锁，先普通读取避免对不存在的工作区行加主键间隙锁引发死锁
    const existing = await repo.findOne({ where: { planId, userId } });
    if (!existing) {
      return null;
    }
    if (!this.dataSource) {
      return existing;
    }
    return repo.findOne({
      where: { planId, userId },
      lock: { mode: 'pessimistic_write' as const },
    });
  }

  private async lockTurn(
    repo: Repository<AdminUpdatePlanTurn>,
    userId: string,
    planId: string,
    turnId: string,
  ): Promise<AdminUpdatePlanTurn | null> {
    return repo.findOne({
      where: { id: turnId, userId, planId },
      ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });
  }

  private async reclaimExpiredActiveTurnIfNeeded(userId: string, planId: string): Promise<void> {
    const ws = await this.workspaceRepo.findOne({ where: { planId, userId } });
    if (!ws?.activeTurnId) return;
    const activeTurn = await this.turnRepo.findOne({
      where: { id: ws.activeTurnId, userId, planId },
    });
    const now = new Date();
    if (
      !activeTurn ||
      activeTurn.status !== 'running' ||
      activeTurn.leaseUntil.getTime() > now.getTime()
    ) {
      return;
    }

    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      await repos.plan.findOne({
        where: { id: planId, userId },
        ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      const lockedWs = await this.lockWorkspace(repos.workspace, userId, planId);
      if (lockedWs) {
        await this.expireTurnInTx(repos, lockedWs, new Date());
      }
    });
  }

  private async expireTurnInTx(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    workspace: AdminUpdatePlanWorkspace,
    now: Date,
  ): Promise<void> {
    if (!workspace.activeTurnId) return;
    const activeTurn = await this.lockTurn(
      repos.turn,
      workspace.userId,
      workspace.planId,
      workspace.activeTurnId,
    );
    if (!activeTurn) {
      workspace.activeTurnId = null;
      workspace.version += 1;
      workspace.updatedAt = now;
      await repos.workspace.save(workspace);
      return;
    }
    if (activeTurn.status !== 'running') {
      workspace.activeTurnId = null;
      workspace.version += 1;
      workspace.updatedAt = now;
      await repos.workspace.save(workspace);
      return;
    }
    if (activeTurn.leaseUntil.getTime() > now.getTime()) {
      return;
    }

    activeTurn.status = 'failed';
    activeTurn.errorCode = 'TURN_LEASE_EXPIRED';
    activeTurn.finishedAt = now;
    activeTurn.beforeSnapshot = null;
    workspace.activeTurnId = null;
    workspace.version += 1;
    workspace.updatedAt = now;

    await repos.turn.save(activeTurn);
    await repos.workspace.save(workspace);
    this.logger.warn({
      event: 'update_plan_turn.lease_expired',
      planId: workspace.planId,
      turnId: activeTurn.id,
    });
  }

  private async assertNotLinked(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    userId: string,
    planId: string,
    revision: number,
    version: number,
  ): Promise<void> {
    if (!repos.issue) return;
    const linked = await repos.issue.findOne({ where: { userId, planId } });
    if (linked) {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'ALREADY_LINKED',
        '当前计划已关联 GitHub Issue，如需继续修改草稿或对话请先解除关联',
        { revision, version },
      );
    }
  }

  private async resolveDefaultRepositoryId(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    userId: string,
    project: string,
  ): Promise<string | null> {
    if (!repos.repoDefault || !repos.githubRepo) return null;
    const def = await repos.repoDefault.findOne({ where: { userId, project } });
    if (!def?.repositoryId) return null;
    const existingRepo = await repos.githubRepo.findOne({
      where: { userId, repositoryId: def.repositoryId },
    });
    return existingRepo ? existingRepo.repositoryId : null;
  }

  private async reclaimExpiredActivePublicationIfNeeded(
    userId: string,
    planId: string,
  ): Promise<void> {
    if (!this.publicationRepo) return;
    const ws = await this.workspaceRepo.findOne({ where: { planId, userId } });
    if (!ws?.activePublicationId) return;
    const pub = await this.publicationRepo.findOne({
      where: { id: ws.activePublicationId, userId, planId },
    });
    const now = new Date();
    const needExpire =
      !pub ||
      (pub.status === 'sending' && pub.leaseUntil.getTime() <= now.getTime()) ||
      (pub.status !== 'sending' && pub.status !== 'unknown');
    if (!needExpire) return;

    await this.runWriteTransaction(async (manager) => {
      const repos = this.getRepos(manager);
      await repos.plan.findOne({
        where: { id: planId, userId },
        ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
      });
      const lockedWs = await this.lockWorkspace(repos.workspace, userId, planId);
      if (lockedWs) {
        await this.expirePublicationInTx(repos, lockedWs, new Date());
      }
    });
  }

  private async expirePublicationInTx(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    workspace: AdminUpdatePlanWorkspace,
    now: Date,
  ): Promise<void> {
    if (!workspace.activePublicationId || !repos.publication) return;
    const pub = await repos.publication.findOne({
      where: {
        id: workspace.activePublicationId,
        userId: workspace.userId,
        planId: workspace.planId,
      },
      ...(this.dataSource ? { lock: { mode: 'pessimistic_write' as const } } : {}),
    });

    if (!pub) {
      workspace.activePublicationId = null;
      workspace.version += 1;
      workspace.updatedAt = now;
      await repos.workspace.save(workspace);
      return;
    }

    if (pub.status === 'sending' && pub.leaseUntil.getTime() <= now.getTime()) {
      // 超期仅转为 unknown，保留 activePublicationId 锁，绝不自动释放或重发
      pub.status = 'unknown';
      pub.errorCode = pub.errorCode ?? 'PUBLICATION_LEASE_EXPIRED';
      pub.updatedAt = now;
      await repos.publication.save(pub);
      this.logger.warn({
        event: 'update_plan_publication.lease_expired',
        planId: workspace.planId,
        publicationId: pub.id,
      });
      return;
    }

    if (pub.status !== 'sending' && pub.status !== 'unknown') {
      workspace.activePublicationId = null;
      workspace.version += 1;
      workspace.updatedAt = now;
      await repos.workspace.save(workspace);
    }
  }

  private async clearTurnSnapshot(
    repo: Repository<AdminUpdatePlanTurn>,
    userId: string,
    planId: string,
    turnId: string,
  ): Promise<void> {
    const turn = await repo.findOne({ where: { id: turnId, userId, planId } });
    if (turn && turn.beforeSnapshot !== null) {
      turn.beforeSnapshot = null;
      await repo.save(turn);
    }
  }

  private buildInitialDraft(
    plan: AdminUpdatePlan,
    defaultRepositoryId: string | null = null,
  ): StudioDraftView {
    const goal = plan.goal.trim();
    const criteria = plan.criteria.trim();
    const sections: string[] = [];
    if (goal) {
      sections.push(`## 预期行为\n${goal}`);
    }
    if (criteria) {
      const lines = criteria
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => (line.startsWith('- ') || line.startsWith('* ') ? line : `- [ ] ${line}`));
      if (lines.length) {
        sections.push(`## 验收\n${lines.join('\n')}`);
      }
    }
    const body = sections.length ? sections.join('\n\n') : plan.raw.trim();
    return {
      title: plan.title,
      body: body.slice(0, 16000),
      repositoryId: defaultRepositoryId,
      label: null,
    };
  }

  private async buildVirtualStateWithLookup(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    plan: AdminUpdatePlan,
  ): Promise<StudioStateView> {
    const [defaultRepositoryId, issueRow] = await Promise.all([
      this.resolveDefaultRepositoryId(repos, plan.userId, plan.project),
      repos.issue
        ? repos.issue.findOne({ where: { userId: plan.userId, planId: plan.id } })
        : Promise.resolve(null),
    ]);
    return {
      planId: plan.id,
      revision: plan.revision,
      version: 0,
      draft: this.buildInitialDraft(plan, defaultRepositoryId),
      manual: false,
      openQuestion: null,
      reselect: null,
      pendingSuggestion: null,
      undoableTurnId: null,
      activeTurn: null,
      activePublication: null,
      issue: issueRow ? projectIssueSummary(issueRow) : null,
    };
  }

  private buildVirtualState(plan: AdminUpdatePlan): StudioStateView {
    return {
      planId: plan.id,
      revision: plan.revision,
      version: 0,
      draft: this.buildInitialDraft(plan),
      manual: false,
      openQuestion: null,
      reselect: null,
      pendingSuggestion: null,
      undoableTurnId: null,
      activeTurn: null,
      activePublication: null,
      issue: null,
    };
  }

  private async buildStudioState(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    plan: AdminUpdatePlan,
    workspace: AdminUpdatePlanWorkspace,
  ): Promise<StudioStateView> {
    let openQuestion: InteractionPayload | null = null;
    if (workspace.openQuestionId) {
      const qMsg = await repos.message.findOne({
        where: { id: workspace.openQuestionId, userId: plan.userId, planId: plan.id },
      });
      if (qMsg?.role === 'assistant' && qMsg.interaction) {
        openQuestion = qMsg.interaction;
      }
    }

    let reselect: StudioReselectView | null = null;
    if (workspace.reselectAnswerId) {
      const aMsg = await repos.message.findOne({
        where: { id: workspace.reselectAnswerId, userId: plan.userId, planId: plan.id },
      });
      if (aMsg?.role === 'user' && aMsg.answer && aMsg.answer.optionIds.length > 0) {
        const replaced = await repos.turn.findOne({
          where: {
            planId: plan.id,
            replacesAnswerId: aMsg.id,
            status: 'succeeded',
          },
        });
        if (!replaced) {
          const qMsg = await repos.message.findOne({
            where: { id: aMsg.answer.questionId, userId: plan.userId, planId: plan.id },
          });
          if (qMsg?.role === 'assistant' && qMsg.interaction) {
            reselect = {
              answerId: aMsg.id,
              question: qMsg.interaction,
              answer: aMsg.answer,
            };
          }
        }
      }
    }

    let pendingSuggestion: StudioStateView['pendingSuggestion'] = null;
    if (workspace.pendingSuggestionTurnId) {
      const pTurn = await repos.turn.findOne({
        where: { id: workspace.pendingSuggestionTurnId, userId: plan.userId, planId: plan.id },
      });
      if (pTurn?.suggestion) {
        pendingSuggestion = {
          turnId: pTurn.id,
          suggestion: pTurn.suggestion,
        };
      }
    }

    let activeTurn: StudioStateView['activeTurn'] = null;
    if (workspace.activeTurnId) {
      const aTurn = await repos.turn.findOne({
        where: { id: workspace.activeTurnId, userId: plan.userId, planId: plan.id },
      });
      if (aTurn && aTurn.status === 'running') {
        activeTurn = {
          turnId: aTurn.id,
          clientRequestId: aTurn.clientRequestId,
          leaseUntil: aTurn.leaseUntil.toISOString(),
        };
      }
    }

    let activePublication: StudioActivePublicationView | null = null;
    if (workspace.activePublicationId && repos.publication) {
      const pub = await repos.publication.findOne({
        where: { id: workspace.activePublicationId, userId: plan.userId, planId: plan.id },
      });
      if (pub && (pub.status === 'sending' || pub.status === 'unknown')) {
        activePublication = {
          clientRequestId: pub.clientRequestId,
          status: pub.status,
        };
      }
    }

    let issue: IssueSummaryView | null = null;
    if (repos.issue) {
      const issueRow = await repos.issue.findOne({
        where: { userId: plan.userId, planId: plan.id },
      });
      if (issueRow) {
        issue = projectIssueSummary(issueRow);
      }
    }

    const lockedByIssueOrPub = Boolean(issue || activePublication);

    return {
      planId: plan.id,
      revision: plan.revision,
      version: workspace.version,
      draft: {
        title: workspace.draftTitle,
        body: workspace.draftBody,
        repositoryId: workspace.draftRepositoryId,
        label: workspace.draftLabel,
      },
      manual: Boolean(workspace.manual),
      openQuestion: lockedByIssueOrPub ? null : openQuestion,
      reselect: lockedByIssueOrPub ? null : reselect,
      pendingSuggestion: lockedByIssueOrPub ? null : pendingSuggestion,
      undoableTurnId: activeTurn || lockedByIssueOrPub ? null : workspace.undoableTurnId,
      activeTurn,
      activePublication,
      issue,
    };
  }

  private async projectMessages(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    planId: string,
    messages: AdminUpdatePlanMessage[],
  ): Promise<PlanMessageView[]> {
    if (!messages.length) return [];

    const turnIds = [...new Set(messages.map((m) => m.turnId))];
    const turns = await repos.turn.find({
      where: { planId, id: In(turnIds) },
    });
    const turnMap = new Map(turns.map((t) => [t.id, t]));

    const userMsgIds = messages.filter((m) => m.role === 'user').map((m) => m.id);
    const supersededIds = new Set<string>();
    if (userMsgIds.length) {
      const replacements = await repos.turn.find({
        where: {
          planId,
          replacesAnswerId: In(userMsgIds),
          status: 'succeeded',
        },
        select: { replacesAnswerId: true },
      });
      for (const rep of replacements) {
        if (rep.replacesAnswerId) supersededIds.add(rep.replacesAnswerId);
      }
    }

    return messages.map((msg) => {
      const status = turnMap.get(msg.turnId)?.status ?? 'succeeded';
      const view: PlanMessageView = {
        id: msg.id,
        seq: msg.seq,
        turnId: msg.turnId,
        role: msg.role,
        content: msg.content,
        status,
        createdAt: msg.createdAt.toISOString(),
      };
      if (msg.role === 'assistant' && msg.interaction) {
        view.interaction = msg.interaction;
      }
      if (msg.role === 'user' && msg.answer) {
        view.answer = msg.answer;
      }
      if (msg.role === 'user' && supersededIds.has(msg.id)) {
        view.superseded = true;
      }
      return view;
    });
  }

  private async loadTurnMessages(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    planId: string,
    turn: AdminUpdatePlanTurn,
  ): Promise<PlanMessageView[]> {
    const raw = await repos.message.find({
      where: { userId: turn.userId, planId, turnId: turn.id },
      order: { seq: 'ASC' },
    });
    return this.projectMessages(repos, planId, raw);
  }

  private toTurnResultView(
    turn: AdminUpdatePlanTurn,
    messages: PlanMessageView[],
    state: StudioStateView,
  ): TurnResultView {
    return {
      turnId: turn.id,
      clientRequestId: turn.clientRequestId,
      status: turn.status,
      ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
      messages,
      state,
    };
  }

  private async resolveTurnUserInput(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    userId: string,
    plan: AdminUpdatePlan,
    workspace: AdminUpdatePlanWorkspace,
    input: TurnInputDto,
  ): Promise<{
    displayContent: string;
    promptInput: string;
    answerSnapshot: AnswerSnapshotPayload | null;
    replacesAnswerId: string | null;
  }> {
    if (input.kind === 'start') {
      if (workspace.nextSeq > 1) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'CONFLICT',
          '该计划已开始对话，请直接继续输入或回答当前问题',
          { revision: plan.revision, version: workspace.version },
        );
      }
      const raw = plan.raw.trim();
      return {
        displayContent: raw,
        promptInput: raw,
        answerSnapshot: null,
        replacesAnswerId: null,
      };
    }

    if (input.kind === 'text') {
      const text = input.text!.replace(/\r\n/g, '\n').trim();
      return {
        displayContent: text,
        promptInput: text,
        answerSnapshot: null,
        replacesAnswerId: null,
      };
    }

    // kind === 'answer'
    const questionId = input.questionId!;
    const replacesAnswerId = input.replacesAnswerId ?? null;
    let oldAnswerSummary = '';

    if (replacesAnswerId) {
      if (workspace.reselectAnswerId !== replacesAnswerId) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'QUESTION_STALE',
          '仅支持重新选择最近一次有效选项回答，请刷新页面',
          { revision: plan.revision, version: workspace.version },
        );
      }
      const oldAnswerMsg = await repos.message.findOne({
        where: { id: replacesAnswerId, userId, planId: plan.id },
      });
      if (
        !oldAnswerMsg ||
        oldAnswerMsg.role !== 'user' ||
        !oldAnswerMsg.answer ||
        oldAnswerMsg.answer.questionId !== questionId
      ) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'INVALID_OPTION',
          '重选目标与对应问题不匹配',
        );
      }
      const [oldTurn, alreadyReplaced] = await Promise.all([
        repos.turn.findOne({
          where: { id: oldAnswerMsg.turnId, userId, planId: plan.id },
        }),
        repos.turn.findOne({
          where: { planId: plan.id, replacesAnswerId, status: 'succeeded' },
        }),
      ]);
      if (!oldTurn || oldTurn.status !== 'succeeded' || alreadyReplaced) {
        throw new StudioHttpException(
          HttpStatus.CONFLICT,
          'QUESTION_STALE',
          '该回答已失效或已被重新选择，请刷新页面',
          { revision: plan.revision, version: workspace.version },
        );
      }
      oldAnswerSummary = oldAnswerMsg.content;
    } else if (workspace.openQuestionId !== questionId) {
      throw new StudioHttpException(
        HttpStatus.CONFLICT,
        'QUESTION_STALE',
        '该问题已过期或已被回答，请同步最新对话',
        { revision: plan.revision, version: workspace.version },
      );
    }

    const questionMsg = await repos.message.findOne({
      where: { id: questionId, userId, planId: plan.id },
    });
    if (!questionMsg || questionMsg.role !== 'assistant' || !questionMsg.interaction) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INVALID_OPTION',
        '原问题不存在或不包含可选项',
      );
    }

    const interaction = questionMsg.interaction;
    const requestedIds = input.optionIds ?? [];
    const text = input.text ? input.text.replace(/\r\n/g, '\n').trim() : '';

    if (requestedIds.length === 0 && !text) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INVALID_OPTION',
        '请至少选择一个选项或填写文字回答',
      );
    }

    if (
      (interaction.kind === 'single' || interaction.kind === 'confirm') &&
      requestedIds.length > 1
    ) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INVALID_OPTION',
        '该问题最多只能选择一项',
      );
    }

    const optionMap = new Map(interaction.options.map((opt) => [opt.id, opt.label]));
    for (const id of requestedIds) {
      if (!optionMap.has(id)) {
        throw new StudioHttpException(
          HttpStatus.UNPROCESSABLE_ENTITY,
          'INVALID_OPTION',
          '提交了无效的选项编号',
        );
      }
    }

    // 按原问题选项顺序规范化 optionIds 与 labels
    const requestedSet = new Set(requestedIds);
    const orderedIds: OptionId[] = [];
    const orderedLabels: string[] = [];
    for (const opt of interaction.options) {
      if (requestedSet.has(opt.id)) {
        orderedIds.push(opt.id);
        orderedLabels.push(opt.label);
      }
    }

    const displayContent = this.formatAnswerReceipt(orderedLabels, text);
    const answerSnapshot: AnswerSnapshotPayload = {
      questionId,
      optionIds: orderedIds,
      labels: orderedLabels,
      ...(text ? { text } : {}),
      ...(replacesAnswerId ? { replacesAnswerId } : {}),
    };

    const isConfirmCancel =
      interaction.kind === 'confirm' && orderedIds.length === 1 && orderedIds[0] === 'o3';
    const promptInput = replacesAnswerId
      ? `用户重新选择了问题「${interaction.prompt}」的答案。原回答为「${oldAnswerSummary}」，已失效；请以新回答「${displayContent}」为准更新需求和草稿。`
      : isConfirmCancel
        ? `针对确认问题「${interaction.prompt}」，用户选择了「取消」${text ? `（补充：${text}）` : ''}。请放弃当轮提议并保持现有草稿不变，不要改动或生成新的草稿建议。`
        : `针对问题「${interaction.prompt}」，用户回答：${displayContent}`;

    return {
      displayContent,
      promptInput,
      answerSnapshot,
      replacesAnswerId,
    };
  }

  private formatAnswerReceipt(labels: string[], text: string): string {
    const labelPart = labels.join('、');
    if (labelPart && text) {
      return `${labelPart}。${text}`;
    }
    return labelPart || text;
  }

  private async buildPromptContext(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    userId: string,
    plan: AdminUpdatePlan,
    workspace: AdminUpdatePlanWorkspace,
    currentInput: string,
    replacesAnswerId: string | null,
  ): Promise<PromptContextView> {
    const succeededTurns = await repos.turn.find({
      where: { userId, planId: plan.id, status: 'succeeded' },
      order: { createdAt: 'ASC', id: 'ASC' },
    });

    if (!succeededTurns.length) {
      return {
        raw: plan.raw,
        title: plan.title,
        goal: plan.goal,
        criteria: plan.criteria,
        draft: {
          title: workspace.draftTitle,
          body: workspace.draftBody,
        },
        decisions: [],
        history: [],
        currentInput,
        omittedHistory: false,
      };
    }

    const turnIds = succeededTurns.map((t) => t.id);
    const allMessages = await repos.message.find({
      where: { userId, planId: plan.id, turnId: In(turnIds) },
      order: { seq: 'ASC' },
    });

    const msgById = new Map(allMessages.map((m) => [m.id, m]));
    const msgsByTurn = new Map<
      string,
      { user?: AdminUpdatePlanMessage; assistant?: AdminUpdatePlanMessage }
    >();
    for (const msg of allMessages) {
      const pair = msgsByTurn.get(msg.turnId) ?? {};
      if (msg.role === 'user') pair.user = msg;
      else pair.assistant = msg;
      msgsByTurn.set(msg.turnId, pair);
    }

    // 收集已被替代的旧回答 ID（含本次即将替代的）
    const supersededAnswerIds = new Set<string>();
    for (const t of succeededTurns) {
      if (t.replacesAnswerId) supersededAnswerIds.add(t.replacesAnswerId);
    }
    if (replacesAnswerId) {
      supersededAnswerIds.add(replacesAnswerId);
    }

    const decisions: string[] = [];
    const fullHistory: PromptContextHistoryItem[] = [];

    for (const turn of succeededTurns) {
      const pair = msgsByTurn.get(turn.id);
      if (!pair?.user || !pair?.assistant) continue;
      // 已重选替代的旧问答不再混入普通历史或已确认决定
      if (supersededAnswerIds.has(pair.user.id)) continue;

      fullHistory.push({
        user: pair.user.content,
        assistant: pair.assistant.content,
      });

      if (pair.user.answer) {
        const qMsg = msgById.get(pair.user.answer.questionId);
        const prompt = qMsg?.interaction?.prompt;
        decisions.push(prompt ? `${prompt} → ${pair.user.content}` : pair.user.content);
      }
    }

    // 从最旧历史开始裁剪：最多 6 轮，且控制在字符预算内
    let omittedHistory = fullHistory.length > MAX_HISTORY_TURNS;
    const sliced = fullHistory.slice(-MAX_HISTORY_TURNS);
    let totalChars = sliced.reduce(
      (acc, item) => acc + item.user.length + item.assistant.length,
      0,
    );
    while (sliced.length > 1 && totalChars > MAX_HISTORY_CHARS) {
      const removed = sliced.shift()!;
      totalChars -= removed.user.length + removed.assistant.length;
      omittedHistory = true;
    }

    return {
      raw: plan.raw,
      title: plan.title,
      goal: plan.goal,
      criteria: plan.criteria,
      draft: {
        title: workspace.draftTitle,
        body: workspace.draftBody,
      },
      decisions,
      history: sliced,
      currentInput,
      omittedHistory,
    };
  }

  private buildSafeInteraction(
    assistantMsgId: string,
    question: QuestionDraftDto,
  ): InteractionPayload | null {
    const prompt = question.prompt.replace(/\r\n/g, '\n').trim();
    if (!prompt || prompt.length > 300 || FORBIDDEN_OPTION_RE.test(prompt)) {
      return null;
    }

    if (question.kind === 'confirm') {
      return {
        questionId: assistantMsgId,
        kind: 'confirm',
        prompt,
        options: CONFIRM_OPTIONS.map((item) => ({ ...item })),
      };
    }

    const rawOptions = question.options ?? [];
    const seen = new Set<string>();
    const cleanLabels: string[] = [];
    for (const raw of rawOptions) {
      const label = raw.replace(/\s+/g, ' ').trim();
      if (!label || label.length > 60) continue;
      if (FORBIDDEN_OPTION_RE.test(label)) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      cleanLabels.push(label);
      if (cleanLabels.length === 3) break;
    }

    if (cleanLabels.length < 2) {
      return null;
    }

    return {
      questionId: assistantMsgId,
      kind: question.kind,
      prompt,
      options: cleanLabels.map((label, idx) => ({
        id: OPTION_ID_ORDER[idx],
        label,
      })),
    };
  }

  private async recomputeReselectAnswerId(
    repos: ReturnType<UpdatePlanStudioService['getRepos']>,
    userId: string,
    planId: string,
  ): Promise<string | null> {
    const succeededTurns = await repos.turn.find({
      where: { userId, planId, status: 'succeeded' },
    });
    if (!succeededTurns.length) return null;

    const supersededIds = new Set<string>();
    for (const t of succeededTurns) {
      if (t.replacesAnswerId) supersededIds.add(t.replacesAnswerId);
    }

    const turnIds = succeededTurns.map((t) => t.id);
    const userMessages = await repos.message.find({
      where: { userId, planId, turnId: In(turnIds), role: 'user' },
      order: { seq: 'DESC' },
    });

    for (const msg of userMessages) {
      if (!msg.answer) continue;
      if (supersededIds.has(msg.id)) continue;
      return msg.answer.optionIds.length > 0 ? msg.id : null;
    }
    return null;
  }

  private async applyPlanPatch(
    repo: Repository<AdminUpdatePlan>,
    plan: AdminUpdatePlan,
    patch: StudioPlanPatchDto,
    now: Date,
  ): Promise<AdminUpdatePlan> {
    let changed = false;
    if (patch.title !== undefined) {
      const trimmed = patch.title.trim();
      if (trimmed) {
        plan.title = trimmed;
        changed = true;
      }
    }
    if (patch.goal !== undefined) {
      plan.goal = patch.goal.replace(/\r\n/g, '\n');
      changed = true;
    }
    if (patch.criteria !== undefined) {
      plan.criteria = patch.criteria.replace(/\r\n/g, '\n');
      changed = true;
    }
    if (patch.project !== undefined) {
      plan.project = patch.project.trim() || DEFAULT_PROJECT;
      changed = true;
    }
    if (patch.stage !== undefined) {
      plan.stage = patch.stage;
      changed = true;
    }
    if (patch.level !== undefined) {
      plan.level = patch.level;
      changed = true;
    }
    if (patch.targetVersion !== undefined) {
      plan.targetVersion = patch.targetVersion === null ? null : patch.targetVersion.trim();
      changed = true;
    }
    if (!changed) {
      return plan;
    }
    plan.revision += 1;
    plan.updatedAt = now;
    return repo.save(plan);
  }

  private computeTurnDigest(planId: string, dto: SubmitTurnDto): string {
    const normalizedInput =
      dto.input.kind === 'start'
        ? { kind: 'start' }
        : dto.input.kind === 'text'
          ? { kind: 'text', text: dto.input.text!.replace(/\r\n/g, '\n').trim() }
          : {
              kind: 'answer',
              questionId: dto.input.questionId,
              optionIds: [...(dto.input.optionIds ?? [])].sort(),
              text: dto.input.text ? dto.input.text.replace(/\r\n/g, '\n').trim() : '',
              replacesAnswerId: dto.input.replacesAnswerId ?? null,
            };

    return createHash('sha256')
      .update(
        JSON.stringify({
          planId,
          revision: dto.revision,
          version: dto.version,
          input: normalizedInput,
        }),
      )
      .digest('hex');
  }

  private validateSaveDto(dto: SaveStudioDto): void {
    if (dto.action === 'save') {
      if (!dto.draft) {
        throw new StudioHttpException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          '保存工作区必须提供 draft',
        );
      }
      if (dto.suggestionTurnId !== undefined) {
        throw new StudioHttpException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'action=save 时不允许提交 suggestionTurnId',
        );
      }
      if (dto.planPatch !== undefined) {
        const isPlainObj =
          typeof dto.planPatch === 'object' &&
          dto.planPatch !== null &&
          !Array.isArray(dto.planPatch);
        const validKeys = isPlainObj
          ? PLAN_PATCH_KEYS.filter((k) => dto.planPatch![k] !== undefined)
          : [];
        if (!isPlainObj || validKeys.length === 0) {
          throw new StudioHttpException(
            HttpStatus.BAD_REQUEST,
            'VALIDATION_ERROR',
            'planPatch 必须为包含至少一个有效修改字段的对象',
          );
        }
      }
      return;
    }

    if (!dto.suggestionTurnId) {
      throw new StudioHttpException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        '处理待定建议必须提供 suggestionTurnId',
      );
    }
    if (dto.draft !== undefined || dto.planPatch !== undefined) {
      throw new StudioHttpException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        '处理待定建议时不允许同时提交 draft 或 planPatch',
      );
    }
  }

  private validateTurnInput(input: TurnInputDto): void {
    if (input.kind === 'start') {
      if (
        input.text !== undefined ||
        input.questionId !== undefined ||
        input.optionIds !== undefined ||
        input.replacesAnswerId !== undefined
      ) {
        throw new StudioHttpException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'start 输入不接受额外参数',
        );
      }
      return;
    }

    if (input.kind === 'text') {
      if (
        !input.text?.trim() ||
        input.questionId !== undefined ||
        input.optionIds !== undefined ||
        input.replacesAnswerId !== undefined
      ) {
        throw new StudioHttpException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          '普通文字输入只允许提供非空 text',
        );
      }
      return;
    }

    if (!input.questionId || !Array.isArray(input.optionIds)) {
      throw new StudioHttpException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        '选项回答必须提供 questionId 和 optionIds',
      );
    }
    if (input.optionIds.length === 0 && !input.text?.trim()) {
      throw new StudioHttpException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        'INVALID_OPTION',
        '请至少选择一个选项或输入补充文字',
      );
    }
  }

  private validateFinishDto(dto: FinishTurnDto): void {
    if (dto.outcome === 'success') {
      if (!dto.modelName?.trim() || !dto.reply?.trim() || dto.errorCode !== undefined) {
        throw new StudioHttpException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          '成功结算必须提供 modelName 与 reply，且不能携带 errorCode',
        );
      }
      if (dto.question?.kind === 'confirm' && dto.question.options !== undefined) {
        throw new StudioHttpException(
          HttpStatus.BAD_REQUEST,
          'VALIDATION_ERROR',
          'confirm 类型问题的选项由服务端固定生成',
        );
      }
      return;
    }

    if (
      !dto.errorCode ||
      dto.modelName !== undefined ||
      dto.reply !== undefined ||
      dto.suggestion !== undefined ||
      dto.question !== undefined
    ) {
      throw new StudioHttpException(
        HttpStatus.BAD_REQUEST,
        'VALIDATION_ERROR',
        '失败结算必须且仅提供 errorCode',
      );
    }
  }
}
