import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { PlanRepoVisibility } from './admin-update-plan-publication.entity';

@Entity('admin_update_plan_repositories')
@Index('UQ_plan_repos_owner_name', ['userId', 'fullName'], { unique: true })
@Index('IDX_plan_repos_owner_created', ['userId', 'createdAt'])
export class AdminUpdatePlanRepository {
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @PrimaryColumn({ name: 'repository_id', type: 'varchar', length: 32 })
  repositoryId: string;

  @Column({ name: 'full_name', type: 'varchar', length: 255 })
  fullName: string;

  @Column({ type: 'varchar', length: 12 })
  visibility: PlanRepoVisibility;

  @Column({ name: 'has_issues', type: 'tinyint', unsigned: true, default: 1 })
  hasIssues: number;

  @Column({ type: 'tinyint', unsigned: true, default: 0 })
  archived: number;

  @Column({ type: 'tinyint', unsigned: true, default: 0 })
  disabled: number;

  @Column({ name: 'can_create', type: 'tinyint', unsigned: true, default: 1 })
  canCreate: number;

  @Column({ name: 'last_verified_at', type: 'datetime', precision: 3 })
  lastVerifiedAt: Date;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
