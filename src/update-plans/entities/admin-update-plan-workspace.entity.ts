import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('admin_update_plan_workspaces')
@Index('IDX_plan_workspaces_owner', ['userId', 'planId'])
export class AdminUpdatePlanWorkspace {
  @PrimaryColumn({ name: 'plan_id', type: 'varchar', length: 36 })
  planId: string;

  @Column({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @Column({ type: 'int', unsigned: true, default: 0 })
  version: number;

  @Column({ name: 'next_seq', type: 'int', unsigned: true, default: 1 })
  nextSeq: number;

  @Column({ name: 'draft_title', type: 'varchar', length: 120, default: '' })
  draftTitle: string;

  @Column({ name: 'draft_body', type: 'mediumtext' })
  draftBody: string;

  @Column({ name: 'draft_repository_id', type: 'varchar', length: 32, nullable: true })
  draftRepositoryId: string | null;

  @Column({ name: 'draft_label', type: 'varchar', length: 100, nullable: true })
  draftLabel: string | null;

  @Column({ type: 'tinyint', unsigned: true, default: 0 })
  manual: number;

  @Column({ name: 'open_question_id', type: 'varchar', length: 36, nullable: true })
  openQuestionId: string | null;

  @Column({ name: 'reselect_answer_id', type: 'varchar', length: 36, nullable: true })
  reselectAnswerId: string | null;

  @Column({ name: 'pending_suggestion_turn_id', type: 'varchar', length: 36, nullable: true })
  pendingSuggestionTurnId: string | null;

  @Column({ name: 'undoable_turn_id', type: 'varchar', length: 36, nullable: true })
  undoableTurnId: string | null;

  @Column({ name: 'active_turn_id', type: 'varchar', length: 36, nullable: true })
  activeTurnId: string | null;

  @Column({ name: 'active_publication_id', type: 'varchar', length: 36, nullable: true })
  activePublicationId: string | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
