import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

export type PlanIssueSource = 'created' | 'existing' | 'reconciled';
export type PlanIssueState = 'open' | 'closed';
export type PlanIssueSyncStatus = 'ok' | 'stale' | 'inaccessible' | 'rate_limited';

@Entity('admin_update_plan_issues')
@Index('UQ_plan_issues_plan', ['planId'], { unique: true })
@Index('UQ_plan_issues_repo_number', ['userId', 'repositoryId', 'issueNumber'], { unique: true })
@Index('UQ_plan_issues_stable_id', ['userId', 'githubIssueId'], { unique: true })
@Index('IDX_plan_issues_owner_number', ['userId', 'issueNumber'])
@Index('IDX_plan_issues_owner_sync', ['userId', 'lastCheckedAt'])
export class AdminUpdatePlanIssue {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string;

  @Column({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @Column({ name: 'plan_id', type: 'varchar', length: 36 })
  planId: string;

  @Column({ type: 'varchar', length: 16 })
  source: PlanIssueSource;

  @Column({ name: 'repository_id', type: 'varchar', length: 32 })
  repositoryId: string;

  @Column({ name: 'repository_name', type: 'varchar', length: 255 })
  repositoryName: string;

  @Column({ name: 'github_issue_id', type: 'varchar', length: 32 })
  githubIssueId: string;

  @Column({ name: 'issue_number', type: 'int', unsigned: true })
  issueNumber: number;

  @Column({ name: 'issue_title', type: 'text' })
  issueTitle: string;

  @Column({ name: 'issue_state', type: 'varchar', length: 12 })
  issueState: PlanIssueState;

  @Column({ name: 'issue_labels', type: 'json' })
  issueLabels: string[];

  @Column({ name: 'html_url', type: 'varchar', length: 1024 })
  htmlUrl: string;

  @Column({ name: 'remote_updated_at', type: 'datetime', precision: 3 })
  remoteUpdatedAt: Date;

  @Column({ type: 'varchar', length: 255, nullable: true })
  etag: string | null;

  @Column({ name: 'sync_version', type: 'int', unsigned: true, default: 1 })
  syncVersion: number;

  @Column({ name: 'sync_status', type: 'varchar', length: 24 })
  syncStatus: PlanIssueSyncStatus;

  @Column({ name: 'last_synced_at', type: 'datetime', precision: 3 })
  lastSyncedAt: Date;

  @Column({ name: 'last_checked_at', type: 'datetime', precision: 3 })
  lastCheckedAt: Date;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;
}
