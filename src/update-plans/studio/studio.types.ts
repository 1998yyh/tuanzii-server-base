import type {
  AnswerSnapshotPayload,
  InteractionPayload,
  PlanMessageRole,
} from '../entities/admin-update-plan-message.entity';
import type {
  PlanSuggestionPayload,
  PlanTurnStatus,
} from '../entities/admin-update-plan-turn.entity';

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
  issue: null;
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
