import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, In, Repository } from 'typeorm';
import { AiChannelsService, ResolvedChatModel } from '../ai-generation/ai-channels.service';
import {
  AiChannel,
  ApiFormat,
  ChannelModel,
  ModelCapability,
} from '../ai-generation/entities/ai-channel.entity';
import { AgentChannelReference } from './entities/agent-channel-reference.entity';
import { ReleaseChannelRefDto, ReserveChannelRefDto } from './dto/internal-agent.dto';

export interface ChannelMetadataProjection {
  id: string;
  name: string;
  apiFormat: ApiFormat;
  isActive: boolean;
  models: ChannelModel[];
}

/**
 * Base 内部 AI 渠道与版本化引用保护服务（ADR-012）：
 * - metadata 仅返回当前 actor 所属渠道的非密钥投影，杜绝跨用户批量越权；
 * - resolve-chat 强制要求 agent_id 与 run_id，明文 key 仅活在响应帧，不写日志；
 * - reserve / release 通过 ai_channels 行锁与 bindingVersion 防止并发删渠道与乱序误删。
 */
@Injectable()
export class InternalChannelsService {
  constructor(
    @InjectRepository(AiChannel)
    private readonly channelRepo: Repository<AiChannel>,
    @InjectRepository(AgentChannelReference)
    private readonly refRepo: Repository<AgentChannelReference>,
    private readonly aiChannelsService: AiChannelsService,
    @Optional() private readonly dataSource?: DataSource,
  ) {}

  async getMetadata(
    userId: string,
    channelIds: string[],
  ): Promise<{ items: ChannelMetadataProjection[] }> {
    const uniqueIds = [...new Set(channelIds)];
    if (!uniqueIds.length) return { items: [] };
    const channels = await this.channelRepo.find({
      where: { id: In(uniqueIds), userId },
    });
    return {
      items: channels.map((c) => ({
        id: c.id,
        name: c.name,
        apiFormat: c.apiFormat,
        isActive: c.isActive,
        models: c.models,
      })),
    };
  }

  async validateChat(
    userId: string,
    channelId: string,
    modelName: string,
  ): Promise<{ valid: true; channelId: string; apiFormat: ApiFormat; modelName: string }> {
    const channel = await this.channelRepo.findOne({ where: { id: channelId } });
    this.assertOwnedActiveChatModel(channel, userId, channelId, modelName);
    return {
      valid: true,
      channelId: channel.id,
      apiFormat: channel.apiFormat,
      modelName,
    };
  }

  async resolveChat(
    userId: string,
    channelId: string,
    modelName: string,
    agentId?: string,
    runId?: string,
  ): Promise<ResolvedChatModel> {
    if (!agentId?.trim() || !runId?.trim()) {
      throw new BadRequestException('resolve-chat 必须在服务声明中提供 agent_id 与 run_id');
    }
    return this.aiChannelsService.resolveChatModel(userId, channelId, modelName);
  }

  async reserveReference(
    userId: string,
    dto: ReserveChannelRefDto,
  ): Promise<{ agentId: string; channelId: string; bindingVersion: string }> {
    const exec = async (manager?: EntityManager) => {
      const chRepo = manager ? manager.getRepository(AiChannel) : this.channelRepo;
      const rRepo = manager ? manager.getRepository(AgentChannelReference) : this.refRepo;

      const channel = manager
        ? await chRepo.findOne({
            where: { id: dto.channelId },
            lock: { mode: 'pessimistic_write' },
          })
        : await chRepo.findOne({ where: { id: dto.channelId } });

      this.assertOwnedActiveChatModel(channel, userId, dto.channelId, dto.modelName);

      const existing = await rRepo.findOne({
        where: { agentConfigId: dto.agentId, channelId: dto.channelId },
      });

      if (existing) {
        if (existing.userId !== userId) {
          throw new ForbiddenException('无权操作其他用户的渠道引用');
        }
        const nextVersion = (BigInt(existing.bindingVersion || '1') + 1n).toString();
        existing.bindingVersion = nextVersion;
        if (dto.agentName !== undefined) {
          existing.agentName = dto.agentName;
        }
        const saved = await rRepo.save(existing);
        return {
          agentId: saved.agentConfigId,
          channelId: saved.channelId,
          bindingVersion: saved.bindingVersion,
        };
      }

      const created = await rRepo.save(
        rRepo.create({
          agentConfigId: dto.agentId,
          channelId: dto.channelId,
          userId,
          agentName: dto.agentName ?? null,
          bindingVersion: '1',
        }),
      );
      return {
        agentId: created.agentConfigId,
        channelId: created.channelId,
        bindingVersion: created.bindingVersion,
      };
    };

    if (this.dataSource) {
      return this.dataSource.transaction((manager) => exec(manager));
    }
    return exec();
  }

  async releaseReference(
    userId: string,
    dto: ReleaseChannelRefDto,
  ): Promise<{ released: boolean; reason?: string; bindingVersion?: string }> {
    const exec = async (manager?: EntityManager) => {
      const rRepo = manager ? manager.getRepository(AgentChannelReference) : this.refRepo;
      const existing = manager
        ? await rRepo.findOne({
            where: { agentConfigId: dto.agentId, channelId: dto.channelId },
            lock: { mode: 'pessimistic_write' },
          })
        : await rRepo.findOne({
            where: { agentConfigId: dto.agentId, channelId: dto.channelId },
          });

      if (!existing) {
        return { released: false, reason: 'not_found' };
      }
      if (existing.userId !== userId) {
        throw new ForbiddenException('无权释放其他用户的渠道引用');
      }

      if (dto.bindingVersion !== undefined) {
        if (!/^\d+$/.test(dto.bindingVersion)) {
          throw new BadRequestException('bindingVersion 必须为非负整数字符串');
        }
        const currentVer = BigInt(existing.bindingVersion || '1');
        const targetVer = BigInt(dto.bindingVersion);
        if (currentVer > targetVer) {
          return {
            released: false,
            reason: 'stale_version',
            bindingVersion: existing.bindingVersion,
          };
        }
      }

      await rRepo.remove(existing);
      return { released: true, bindingVersion: existing.bindingVersion };
    };

    if (this.dataSource) {
      return this.dataSource.transaction((manager) => exec(manager));
    }
    return exec();
  }

  async updateReferenceMetadata(
    userId: string,
    agentId: string,
    agentName: string,
  ): Promise<{ updated: number }> {
    const result = await this.refRepo.update({ agentConfigId: agentId, userId }, { agentName });
    return { updated: result.affected ?? 0 };
  }

  private assertOwnedActiveChatModel(
    channel: AiChannel | null,
    userId: string,
    channelId: string,
    modelName: string,
  ): asserts channel is AiChannel {
    if (!channel) {
      throw new NotFoundException(`AI 渠道 #${channelId} 不存在`);
    }
    if (channel.userId !== userId) {
      throw new ForbiddenException('只能使用自己的 AI 渠道');
    }
    if (!channel.isActive) {
      throw new BadRequestException(`渠道 "${channel.name}" 已停用`);
    }
    const model = channel.models.find(
      (m) => m.name === modelName && m.capability === ModelCapability.CHAT,
    );
    if (!model) {
      if (channel.models.some((m) => m.name === modelName)) {
        throw new BadRequestException(`模型 "${modelName}" 的用途不是「对话」`);
      }
      throw new BadRequestException(`渠道 "${channel.name}" 下不存在模型 "${modelName}"`);
    }
  }
}
