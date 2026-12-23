import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import { DEFAULT_PROJECT, UpdatePlanLevel, UpdatePlanStage } from '../update-plans.constants';

@Entity('admin_update_plans')
@Index('UQ_admin_update_plans_user_req', ['userId', 'clientRequestId'], { unique: true })
@Index('IDX_admin_update_plans_user_archived_updated', ['userId', 'archivedAt', 'updatedAt', 'id'])
@Index('IDX_admin_update_plans_user_archived_stage_updated', [
  'userId',
  'archivedAt',
  'stage',
  'updatedAt',
  'id',
])
export class AdminUpdatePlan {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @Column({ name: 'client_request_id', type: 'varchar', length: 36 })
  clientRequestId: string;

  @Column({ name: 'create_digest', type: 'char', length: 64 })
  createDigest: string;

  @Column({ type: 'text' })
  raw: string;

  @Column({ type: 'varchar', length: 120 })
  title: string;

  @Column({ type: 'text' })
  goal: string;

  @Column({ type: 'text' })
  criteria: string;

  @Column({ type: 'varchar', length: 64, default: DEFAULT_PROJECT })
  project: string;

  @Column({ type: 'varchar', length: 20, default: 'inbox' })
  stage: UpdatePlanStage;

  @Column({ type: 'varchar', length: 12, default: 'unset' })
  level: UpdatePlanLevel;

  @Column({ name: 'target_version', type: 'varchar', length: 40, nullable: true })
  targetVersion: string | null;

  @Column({ type: 'int', unsigned: true, default: 1 })
  revision: number;

  @Column({ name: 'archived_at', type: 'datetime', precision: 3, nullable: true })
  archivedAt: Date | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
