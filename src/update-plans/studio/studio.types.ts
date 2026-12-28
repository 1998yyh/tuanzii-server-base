import type {
  AdminUpdatePlanIssue,
  PlanIssueState,
  PlanIssueSyncStatus,
} from '../entities/admin-update-plan-issue.entity';
import type {
  AnswerSnapshotPayload,
  InteractionPayload,
  PlanMessageRole,
} from '../entities/admin-update-plan-message.entity';
import type {
  PlanSuggestionPayload,
  PlanTurnStatus,
} from '../entities/admin-update-plan-turn.entity';

export interface AccessibleIssueSummaryView {
  linkId: string;
  repositoryId: string;
  repositoryName: string;
  issueId: string;
  number: number;
  title: string;
  state: PlanIssueState;
  url: string;
  labels: string[];
  remoteUpdatedAt: string;
  syncStatus: Exclude<PlanIssueSyncStatus, 'inaccessible'>;
  lastSyncedAt: string;
}

export interface InaccessibleIssueSummaryView {
  linkId: string;
  syncStatus: 'inaccessible';
  lastSyncedAt: string;
}

export type IssueSummaryView = AccessibleIssueSummaryView | InaccessibleIssueSummaryView;

export function projectIssueSummary(entity: AdminUpdatePlanIssue): IssueSummaryView {
  if (entity.syncStatus === 'inaccessible') {
    return {
      linkId: entity.id,
      syncStatus: 'inaccessible',
      lastSyncedAt: entity.lastSyncedAt.toISOString(),
    };
  }
  return {
    linkId: entity.id,
    repositoryId: entity.repositoryId,
    repositoryName: entity.repositoryName,
    issueId: entity.githubIssueId,
    number: entity.issueNumber,
    title: entity.issueTitle,
    state: entity.issueState,
    url: entity.htmlUrl,
    labels: Array.isArray(entity.issueLabels) ? entity.issueLabels : [],
    remoteUpdatedAt: entity.remoteUpdatedAt.toISOString(),
    syncStatus: entity.syncStatus,
    lastSyncedAt: entity.lastSyncedAt.toISOString(),
  };
}

export interface StudioDraftView {
  title: string;
  body: string;
  repositoryId: string | null;
  label: string | null;
}

export interface StudioReselectView {
  answerId: string;
  question: InteractionPayload;
  answer: AnswerSnapshotPayload;
}

export interface StudioPendingSuggestionView {
  turnId: string;
  suggestion: PlanSuggestionPayload;
}

export interface StudioActiveTurnView {
  turnId: string;
  clientRequestId: string;
  leaseUntil: string;
}

export interface StudioActivePublicationView {
  clientRequestId: string;
  status: 'sending' | 'unknown';
}

export interface StudioStateView {
  planId: string;
  revision: number;
  version: number;
  draft: StudioDraftView;
  manual: boolean;
  openQuestion: InteractionPayload | null;
  reselect: StudioReselectView | null;
  pendingSuggestion: StudioPendingSuggestionView | null;
  undoableTurnId: string | null;
  activeTurn: StudioActiveTurnView | null;
  activePublication: StudioActivePublicationView | null;
  issue: IssueSummaryView | null;
}

export interface PlanMessageView {
  id: string;
  seq: number;
  turnId: string;
  role: PlanMessageRole;
  content: string;
  status: PlanTurnStatus;
  interaction?: InteractionPayload;
  answer?: AnswerSnapshotPayload;
  superseded?: boolean;
  createdAt: string;
}

export interface StudioPageView {
  state: StudioStateView;
  messages: PlanMessageView[];
  nextBeforeSeq: number | null;
}

export interface TurnResultView {
  turnId: string;
  clientRequestId: string;
  status: PlanTurnStatus;
  errorCode?: string;
  messages: PlanMessageView[];
  state: StudioStateView;
}

export interface PromptContextHistoryItem {
  user: string;
  assistant: string;
}

export interface PromptContextView {
  raw: string;
  title: string;
  goal: string;
  criteria: string;
  draft: {
    title: string;
    body: string;
  };
  decisions: string[];
  history: PromptContextHistoryItem[];
  currentInput: string;
  omittedHistory: boolean;
}

export type BeginTurnResultView =
  | {
      action: 'execute';
      turnId: string;
      beginVersion: number;
      leaseUntil: string;
      context: PromptContextView;
    }
  | {
      action: 'replay';
      result: TurnResultView;
    };
