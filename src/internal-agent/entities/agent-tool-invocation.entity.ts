import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';

export enum ToolInvocationState {
  RUNNING = 'running',
  SUCCEEDED = 'succeeded',
  FAILED = 'failed',
  UNKNOWN = 'unknown',
}

/**
 * 远程写/生成工具幂等回执表（ADR-011）：
 * - operation_id 为主键，原子认领防并发/超时重复执行；
 * - lease_expires_at 超期后自动收敛为 unknown，禁止自动重试收费/写入操作。
 */
@Entity('agent_tool_invocations')
@Index(['actorUserId', 'createdAt'])
@Index(['state', 'leaseExpiresAt'])
export class AgentToolInvocation {
  @PrimaryColumn({ name: 'operation_id', type: 'varchar', length: 64 })
  operationId: string;

  @Column({ name: 'actor_user_id', length: 36 })
  actorUserId: string;

  @Column({ name: 'agent_id', type: 'varchar', length: 36, nullable: true })
  agentId: string | null;

  @Column({ name: 'tool_name', length: 100 })
  toolName: string;

  @Column({ name: 'args_hash', type: 'char', length: 64 })
  argsHash: string;

  @Column({
    type: 'enum',
    enum: ToolInvocationState,
    default: ToolInvocationState.RUNNING,
  })
  state: ToolInvocationState;

  @Column({ name: 'lease_expires_at', type: 'datetime', precision: 6 })
  leaseExpiresAt: Date;

  @Column({ name: 'result_json', type: 'mediumtext', nullable: true })
  resultJson: string | null;

  @Column({ name: 'error_code', type: 'varchar', length: 64, nullable: true })
  errorCode: string | null;

  @Column({ name: 'error_message', type: 'varchar', length: 500, nullable: true })
  errorMessage: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
