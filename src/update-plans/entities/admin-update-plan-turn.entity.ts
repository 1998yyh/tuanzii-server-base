import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type PlanTurnStatus = 'running' | 'succeeded' | 'failed' | 'undone';

export interface PlanSuggestionPayload {
  title: string;
  body: string;
}

export interface PlanTurnBeforeSnapshot {
  draftTitle: string;
  draftBody: string;
  draftRepositoryId: string | null;
  draftLabel: string | null;
  manual: boolean;
  openQuestionId: string | null;
  reselectAnswerId: string | null;
  pendingSuggestionTurnId: string | null;
}

@Entity('admin_update_plan_turns')
@Index('UQ_plan_turns_request', ['userId', 'clientRequestId'], { unique: true })
@Index('UQ_plan_turns_run', ['runId'], { unique: true })
@Index('IDX_plan_turns_owner_plan', ['userId', 'planId', 'createdAt', 'id'])
@Index('IDX_plan_turns_lease', ['status', 'leaseUntil'])
@Index('IDX_plan_turns_replacement', ['planId', 'replacesAnswerId', 'status'])
export class AdminUpdatePlanTurn {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @Column({ name: 'plan_id', type: 'varchar', length: 36 })
  planId: string;

  @Column({ name: 'client_request_id', type: 'varchar', length: 36 })
  clientRequestId: string;

  @Column({ name: 'request_digest', type: 'char', length: 64 })
  requestDigest: string;

  @Column({ name: 'run_id', type: 'varchar', length: 36 })
  runId: string;

  @Column({ name: 'plan_revision', type: 'int', unsigned: true })
  planRevision: number;

  @Column({ name: 'begin_version', type: 'int', unsigned: true })
  beginVersion: number;

  @Column({ type: 'varchar', length: 16 })
  status: PlanTurnStatus;

  @Column({ name: 'lease_until', type: 'datetime', precision: 3 })
  leaseUntil: Date;

  @Column({ name: 'model_name', type: 'varchar', length: 255, nullable: true })
  modelName: string | null;

  @Column({ name: 'error_code', type: 'varchar', length: 64, nullable: true })
  errorCode: string | null;

  @Column({ type: 'json', nullable: true })
  suggestion: PlanSuggestionPayload | null;

  @Column({ name: 'before_snapshot', type: 'json', nullable: true })
  beforeSnapshot: PlanTurnBeforeSnapshot | null;

  @Column({ name: 'replaces_answer_id', type: 'varchar', length: 36, nullable: true })
  replacesAnswerId: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'finished_at', type: 'datetime', precision: 3, nullable: true })
  finishedAt: Date | null;

  @Column({ name: 'undone_at', type: 'datetime', precision: 3, nullable: true })
  undoneAt: Date | null;
}
