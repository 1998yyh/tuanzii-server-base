import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('admin_update_plan_github_configs')
export class AdminUpdatePlanGitHubConfig {
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @Column({ name: 'token_encrypted', type: 'text', nullable: true })
  tokenEncrypted: string | null;

  @Column({ name: 'token_masked', type: 'varchar', length: 64, nullable: true })
  tokenMasked: string | null;

  @Column({ name: 'github_login', type: 'varchar', length: 100, nullable: true })
  githubLogin: string | null;

  @Column({ name: 'verified_at', type: 'datetime', precision: 3, nullable: true })
  verifiedAt: Date | null;

  @Column({ name: 'projects_configured', type: 'tinyint', unsigned: true, default: 0 })
  projectsConfigured: number;

  @Column({ type: 'int', unsigned: true, default: 1 })
  version: number;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
