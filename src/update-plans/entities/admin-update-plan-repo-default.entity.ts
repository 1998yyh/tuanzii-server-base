import { Column, Entity, PrimaryColumn } from 'typeorm';

@Entity('admin_update_plan_repo_defaults')
export class AdminUpdatePlanRepoDefault {
  @PrimaryColumn({ name: 'user_id', type: 'varchar', length: 36 })
  userId: string;

  @PrimaryColumn({ name: 'project', type: 'varchar', length: 64 })
  project: string;

  @Column({ name: 'repository_id', type: 'varchar', length: 32, nullable: true })
  repositoryId: string | null;

  @Column({ type: 'int', unsigned: true, default: 1 })
  version: number;

  @Column({ name: 'created_at', type: 'datetime', precision: 3 })
  createdAt: Date;

  @Column({ name: 'updated_at', type: 'datetime', precision: 3 })
  updatedAt: Date;
}
