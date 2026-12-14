import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { AiChannel } from '../../ai-generation/entities/ai-channel.entity';

/**
 * Base 端本地渠道引用保护表（ADR-012）：
 * - 与 ai_channels 同库并建 FK ON DELETE RESTRICT，不依赖新 Agent schema 的跨库外键；
 * - bindingVersion 单调递增，防止乱序/延迟到达的旧 release 误删新绑定。
 */
@Entity('agent_channel_references')
@Index(['agentConfigId', 'channelId'], { unique: true })
@Index(['channelId'])
@Index(['userId'])
export class AgentChannelReference {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'agent_config_id', length: 36 })
  agentConfigId: string;

  @ManyToOne(() => AiChannel, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'channel_id' })
  channel: AiChannel;

  @Column({ name: 'channel_id', length: 36 })
  channelId: string;

  @Column({ name: 'user_id', length: 36 })
  userId: string;

  @Column({ name: 'agent_name', type: 'varchar', length: 100, nullable: true })
  agentName: string | null;

  @Column({ name: 'binding_version', type: 'bigint', default: '1' })
  bindingVersion: string;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
