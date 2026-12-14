import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { User } from '../users/users.entity';
import { AGENT_ENCRYPTION_KEY } from '../common/providers/encryption-key.provider';
import { AgentRuntimeControlService } from '../common/runtime/agent-runtime-control.service';
import { AgentConfig } from '../agents/entities/agent-config.entity';
import { AgentChannelReference } from '../internal-agent/entities/agent-channel-reference.entity';
import { decrypt, encrypt, maskApiKey } from '../common/utils/crypto.util';
import {
  AiChannel,
  AiChannelView,
  ApiFormat,
  ChannelModel,
  ModelCapability,
} from './entities/ai-channel.entity';
import { CreateAiChannelDto } from './dto/create-ai-channel.dto';
import { UpdateAiChannelDto } from './dto/update-ai-channel.dto';

import {
  getVideoPresets,
  resolveVideoModelConfig,
  validateVideoModelConfig,
} from './video-presets';

type CurrentUser = Omit<User, 'password'>;

/** 对话模型解析结果（apiKey 已解密，只活在调用方栈帧） */
export interface ResolvedChatModel {
  channelId: string;
  apiFormat: ApiFormat;
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** AI 生成渠道管理：CRUD + API Key 加解密（复用 Agent 模块的 AES-256-GCM 基础设施） */
@Injectable()
export class AiChannelsService {
  constructor(
    @InjectRepository(AiChannel)
    private readonly channelRepo: Repository<AiChannel>,
    @InjectRepository(AgentConfig)
    private readonly agentRepo: Repository<AgentConfig>,
    @Inject(AGENT_ENCRYPTION_KEY)
    private readonly encryptionKey: string,
    @Optional()
    @InjectRepository(AgentChannelReference)
    private readonly channelRefRepo?: Repository<AgentChannelReference>,
    @Optional()
    private readonly dataSource?: DataSource,
    @Optional()
    private readonly runtimeControl?: AgentRuntimeControlService,
  ) {}

  /** 支持「对话」用途的协议格式：chat 走 LangChain ChatModel，仅这两类有对应实现 */
  private static readonly CHAT_CAPABLE_FORMATS: ReadonlySet<ApiFormat> = new Set([
    ApiFormat.OPENAI,
    ApiFormat.ANTHROPIC,
  ]);

  /** 「对话」用途的模型只允许挂在 openai / anthropic 格式的渠道上 */
  private validateModels(apiFormat: ApiFormat, models: ChannelModel[]): void {
    for (const m of models) {
      if (m.videoConfig) {
        if (m.capability !== ModelCapability.VIDEO || apiFormat !== ApiFormat.OPENAI) {
          throw new BadRequestException('视频模型调用规则仅适用于 openai 格式渠道的视频用途模型');
        }
        validateVideoModelConfig(m.videoConfig);
      }
      if (
        m.capability === ModelCapability.CHAT &&
        !AiChannelsService.CHAT_CAPABLE_FORMATS.has(apiFormat)
      ) {
        throw new BadRequestException(
          `apiFormat 为 "${apiFormat}" 的渠道不支持「对话」用途的模型（「对话」用途仅支持 openai / anthropic 格式）`,
        );
      }
    }
  }

  getPresets() {
    return getVideoPresets();
  }

  async create(user: CurrentUser, dto: CreateAiChannelDto): Promise<AiChannelView> {
    this.validateModels(dto.apiFormat, dto.models);
    const channel = await this.channelRepo.save(
      this.channelRepo.create({
        userId: user.id,
        name: dto.name,
        apiFormat: dto.apiFormat,
        baseUrl: dto.baseUrl,
        apiKeyEncrypted: encrypt(dto.apiKey, this.encryptionKey),
        models: dto.models,
        isActive: dto.isActive ?? true,
      }),
    );
    return this.toView(channel);
  }

  async findAll(user: CurrentUser): Promise<AiChannelView[]> {
    const channels = await this.channelRepo.find({
      where: { userId: user.id },
      order: { createdAt: 'DESC' },
    });
    return channels.map((c) => this.toView(c));
  }

  async update(user: CurrentUser, id: string, dto: UpdateAiChannelDto): Promise<AiChannelView> {
    const channel = await this.findOwned(id, user.id);

    // 按「合并后」的 apiFormat + models 校验（dto 只传其一时用现值兜底）
    this.validateModels(dto.apiFormat ?? channel.apiFormat, dto.models ?? channel.models);

    if (dto.name !== undefined) channel.name = dto.name;
    if (dto.apiFormat !== undefined) channel.apiFormat = dto.apiFormat;
    if (dto.baseUrl !== undefined) channel.baseUrl = dto.baseUrl;
    if (dto.models !== undefined) channel.models = dto.models;
    if (dto.isActive !== undefined) channel.isActive = dto.isActive;
    if (dto.apiKey !== undefined) {
      channel.apiKeyEncrypted = encrypt(dto.apiKey, this.encryptionKey);
    }

    const saved = await this.channelRepo.save(channel);
    return this.toView(saved);
  }

  async remove(user: CurrentUser, id: string): Promise<void> {
    this.runtimeControl?.assertChannelDeleteAllowed();

    const exec = async (manager?: EntityManager) => {
      const chRepo = manager ? manager.getRepository(AiChannel) : this.channelRepo;
      const agRepo = manager ? manager.getRepository(AgentConfig) : this.agentRepo;
      const refRepo = manager ? manager.getRepository(AgentChannelReference) : this.channelRefRepo;

      const channel = manager
        ? await chRepo.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } })
        : await chRepo.findOne({ where: { id } });
      if (!channel) {
        throw new NotFoundException(`AI 渠道 #${id} 不存在`);
      }
      if (channel.userId !== user.id) {
        throw new ForbiddenException('只能操作自己的 AI 渠道');
      }

      // 兼容旧 AgentConfig 与新 agent_channel_references 双重引用保护（ADR-009 / ADR-012）
      const referencingMap = new Map<string, { id: string; name: string }>();

      const legacyAgents = await agRepo.find({
        where: { channelId: id, isActive: true },
        select: ['id', 'name'],
      });
      for (const a of legacyAgents) {
        referencingMap.set(a.id, { id: a.id, name: a.name });
      }

      if (refRepo) {
        const refs = await refRepo.find({
          where: { channelId: id },
          select: ['agentConfigId', 'agentName'],
        });
        for (const r of refs) {
          if (!referencingMap.has(r.agentConfigId)) {
            referencingMap.set(r.agentConfigId, {
              id: r.agentConfigId,
              name: r.agentName || `Agent(${r.agentConfigId.slice(0, 8)})`,
            });
          }
        }
      }

      const referencingAgents = [...referencingMap.values()];
      if (referencingAgents.length > 0) {
        throw new BadRequestException({
          message: `该渠道正被 ${referencingAgents.length} 个 Agent 引用，请先修改或删除相关 Agent`,
          referencingAgents,
        });
      }

      try {
        await chRepo.remove(channel);
      } catch (error) {
        const code =
          (error as { code?: string; driverError?: { code?: string; errno?: number } })?.code ??
          (error as { driverError?: { code?: string } })?.driverError?.code;
        const errno =
          (error as { errno?: number; driverError?: { errno?: number } })?.errno ??
          (error as { driverError?: { errno?: number } })?.driverError?.errno;
        if (code === 'ER_ROW_IS_REFERENCED_2' || errno === 1451) {
          throw new BadRequestException({
            message:
              '该渠道仍被历史或迁移观察期 Agent 归档记录引用，当前暂不允许删除（请等待历史清理完成后重试）',
            referencingAgents: [],
          });
        }
        throw error;
      }
    };

    if (this.dataSource) {
      await this.dataSource.transaction((manager) => exec(manager));
      return;
    }
    await exec();
  }

  /** 执行用：解密后的渠道实体（apiKey 只活在调用方栈帧） */
  async findWithKey(id: string): Promise<{ channel: AiChannel; apiKey: string }> {
    const channel = await this.channelRepo.findOne({ where: { id } });
    if (!channel) {
      throw new NotFoundException(`AI 渠道 #${id} 不存在`);
    }
    return { channel, apiKey: decrypt(channel.apiKeyEncrypted, this.encryptionKey) };
  }

  /** 轻量查询（不解密）：供 Agent 响应拼装渠道名/格式 */
  async getById(id: string): Promise<AiChannel | null> {
    return this.channelRepo.findOne({ where: { id } });
  }

  /** 执行用：解析对话模型，做归属/启用/存在性/能力校验，返回解密后的渠道配置 */
  async resolveChatModel(
    userId: string,
    channelId: string,
    modelName: string,
  ): Promise<ResolvedChatModel> {
    const { channel, apiKey } = await this.findWithKey(channelId);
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
    return {
      channelId: channel.id,
      apiFormat: channel.apiFormat,
      baseUrl: channel.baseUrl,
      apiKey,
      model: model.name,
    };
  }

  private async findOwned(id: string, userId: string): Promise<AiChannel> {
    const channel = await this.channelRepo.findOne({ where: { id } });
    if (!channel) {
      throw new NotFoundException(`AI 渠道 #${id} 不存在`);
    }
    if (channel.userId !== userId) {
      throw new ForbiddenException('只能操作自己的 AI 渠道');
    }
    return channel;
  }

  /** 响应脱敏：显式挑选字段，密文不出现在响应中 */
  toView(channel: AiChannel): AiChannelView {
    const { user: _user, apiKeyEncrypted, ...rest } = channel;
    void _user;
    return {
      ...rest,
      models: channel.models.map((model) => {
        const config =
          model.capability === ModelCapability.VIDEO && channel.apiFormat === ApiFormat.OPENAI
            ? resolveVideoModelConfig(channel.baseUrl, model.name, model.videoConfig)
            : undefined;
        return config ? { ...structuredClone(model), videoConfig: config } : structuredClone(model);
      }),
      apiKeyMasked: maskApiKey(decrypt(apiKeyEncrypted, this.encryptionKey)),
    };
  }
}
