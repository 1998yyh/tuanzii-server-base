import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type PlanRepoVisibility = 'private' | 'public' | 'internal';
export type PlanPublicationStatus = 'sending' | 'linked' | 'rejected' | 'unknown' | 'released';
export type PlanPublicationResolution = 'bind' | 'release';

@Entity('admin_update_plan_publications')
@Index('UQ_plan_publications_request', ['userId', 'clientRequestId'], { unique: true })
@Index('IDX_plan_publications_owner_plan', ['userId', 'planId', 'createdAt'])
@Index('IDX_plan_publications_lease', ['status', 'leaseUntil'])
export class AdminUpdatePlanPublication {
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

  @Column({ name: 'plan_revision', type: 'int', unsigned: true })
  planRevision: number;

  @Column({ name: 'workspace_version', type: 'int', unsigned: true })
  workspaceVersion: number;

  @Column({ name: 'repository_id', type: 'varchar', length: 32 })
  repositoryId: string;

  @Column({ name: 'repository_name', type: 'varchar', length: 255 })
  repositoryName: string;

  @Column({ type: 'varchar', length: 12 })
  visibility: PlanRepoVisibility;

  @Column({ name: 'approved_title', type: 'varchar', length: 120 })
  approvedTitle: string;

  @Column({ name: 'approved_body', type: 'mediumtext' })
  approvedBody: string;

  @Column({ name: 'approved_label', type: 'varchar', length: 100, nullable: true })
  approvedLabel: string | null;

  @Column({ type: 'varchar', length: 16 })
  status: PlanPublicationStatus;

  @Column({ name: 'lease_until', type: 'datetime', precision: 3 })
  leaseUntil: Date;

  @Column({ name: 'error_code', type: 'varchar', length: 64, nullable: true })
  errorCode: string | null;

  @Column({ name: 'github_issue_id', type: 'varchar', length: 32, nullable: true })
  githubIssueId: string | null;

  @Column({ name: 'issue_number', type: 'int', unsigned: true, nullable: true })
  issueNumber: number | null;

  @Column({ name: 'link_id', type: 'varchar', length: 36, nullable: true })
  linkId: string | null;

  @Column({ name: 'label_applied', type: 'tinyint', unsigned: true, nullable: true })
  labelApplied: number | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  resolution: PlanPublicationResolution | null;

  @Column({ name: 'resolved_at', type: 'datetime', precision: 3, nullable: true })
  resolvedAt: Date | null;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
