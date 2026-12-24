import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type PlanMessageRole = 'user' | 'assistant';
export type InteractionKind = 'single' | 'multiple' | 'confirm';
export type OptionId = 'o1' | 'o2' | 'o3';

export interface InteractionChoice {
  id: OptionId;
  label: string;
}

export interface InteractionPayload {
  questionId: string;
  kind: InteractionKind;
  prompt: string;
  options: InteractionChoice[];
}

export interface AnswerSnapshotPayload {
  questionId: string;
  optionIds: OptionId[];
  labels: string[];
  text?: string;
  replacesAnswerId?: string;
}

@Entity('admin_update_plan_messages')
@Index('UQ_plan_messages_seq', ['planId', 'seq'], { unique: true })
@Index('UQ_plan_messages_turn_role', ['turnId', 'role'], { unique: true })
@Index('IDX_plan_messages_owner_page', ['userId', 'planId', 'seq'])
export class AdminUpdatePlanMessage {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @Column({ name: 'plan_id', type: 'varchar', length: 36 })
  planId: string;

  @Column({ name: 'turn_id', type: 'varchar', length: 36 })
  turnId: string;

  @Column({ type: 'int', unsigned: true })
  seq: number;

  @Column({ type: 'varchar', length: 12 })
  role: PlanMessageRole;

  @Column({ type: 'mediumtext' })
  content: string;

  @Column({ name: 'payload_version', type: 'smallint', unsigned: true, default: 1 })
  payloadVersion: number;

  @Column({ type: 'json', nullable: true })
  interaction: InteractionPayload | null;

  @Column({ type: 'json', nullable: true })
  answer: AnswerSnapshotPayload | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;
}
