import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { InternalChannelsService } from 'src/internal-agent/internal-channels.service';
import { InternalAgentController } from 'src/internal-agent/internal-agent.controller';
import { AiChannelsService } from 'src/ai-generation/ai-channels.service';
import { ApiFormat, ModelCapability } from 'src/ai-generation/entities/ai-channel.entity';
import { AgentRuntimeControlService } from 'src/common/runtime/agent-runtime-control.service';
import { HEADERS_METADATA } from '@nestjs/common/constants';

describe('InternalChannelsService & AiChannelsService 渠道引用保护（ADR-012）', () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const channelId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const agentId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  const ownedChannel = {
    id: channelId,
    userId,
    name: 'OpenAI 主渠道',
    apiFormat: ApiFormat.OPENAI,
    baseUrl: 'https://api.openai.com/v1',
    apiKeyEncrypted: 'secret-cipher',
    isActive: true,
    models: [{ name: 'gpt-4o', capability: ModelCapability.CHAT }],
  };

  it('metadata 仅返回当前 actor 所属渠道的非密钥投影', async () => {
    const channelRepo = {
      find: jest.fn(async () => [ownedChannel]),
    };
    const service = new InternalChannelsService(channelRepo as never, {} as never, {} as never);

    const res = await service.getMetadata(userId, [channelId, 'other-channel-id']);
    expect(channelRepo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ userId }),
      }),
    );
    expect(res.items).toHaveLength(1);
    expect(res.items[0]).not.toHaveProperty('apiKeyEncrypted');
    expect(res.items[0]).not.toHaveProperty('apiKey');
  });

  it('resolve-chat 必须提供 agent_id 与 run_id，且控制器声明 Cache-Control: no-store', async () => {
    const aiChannelsService = {
      resolveChatModel: jest.fn(async () => ({
        channelId,
        apiFormat: ApiFormat.OPENAI,
        baseUrl: ownedChannel.baseUrl,
        apiKey: 'sk-plain',
        model: 'gpt-4o',
      })),
    };
    const service = new InternalChannelsService(
      {} as never,
      {} as never,
      aiChannelsService as never,
    );

    await expect(service.resolveChat(userId, channelId, 'gpt-4o')).rejects.toThrow(
      BadRequestException,
    );
    const resolved = await service.resolveChat(userId, channelId, 'gpt-4o', agentId, 'run-1');
    expect(resolved.apiKey).toBe('sk-plain');

    const headers = Reflect.getMetadata(
      HEADERS_METADATA,
      InternalAgentController.prototype.resolveChatChannel,
    );
    expect(headers).toEqual(expect.arrayContaining([{ name: 'Cache-Control', value: 'no-store' }]));
  });

  it('版本化 reserve/release：延迟到达的旧版本 release 不会误删新绑定', async () => {
    let storedRef: Record<string, unknown> | null = null;
    const channelRepo = { findOne: jest.fn(async () => ownedChannel) };
    const refRepo = {
      findOne: jest.fn(async () => storedRef),
      create: jest.fn((data: Record<string, unknown>) => ({ id: 'ref-1', ...data })),
      save: jest.fn(async (data: Record<string, unknown>) => {
        storedRef = { ...data };
        return storedRef;
      }),
      remove: jest.fn(async () => {
        storedRef = null;
      }),
    };
    const service = new InternalChannelsService(
      channelRepo as never,
      refRepo as never,
      {} as never,
    );

    const r1 = await service.reserveReference(userId, {
      agentId,
      channelId,
      modelName: 'gpt-4o',
      agentName: '助手 A',
    });
    expect(r1.bindingVersion).toBe('1');

    const r2 = await service.reserveReference(userId, {
      agentId,
      channelId,
      modelName: 'gpt-4o',
      agentName: '助手 A',
    });
    expect(r2.bindingVersion).toBe('2');

    // 乱序/延迟到达的旧版本 release(bindingVersion='1') 必须被拒绝删除
    const staleRelease = await service.releaseReference(userId, {
      agentId,
      channelId,
      bindingVersion: '1',
    });
    expect(staleRelease).toEqual({
      released: false,
      reason: 'stale_version',
      bindingVersion: '2',
    });
    expect(refRepo.remove).not.toHaveBeenCalled();

    // 当前版本 release(bindingVersion='2') 正常释放
    const validRelease = await service.releaseReference(userId, {
      agentId,
      channelId,
      bindingVersion: '2',
    });
    expect(validRelease).toEqual({ released: true, bindingVersion: '2' });
    expect(refRepo.remove).toHaveBeenCalledTimes(1);
  });

  it('AiChannelsService.remove 尊重维护冻结开关、检查新引用表并兜底 FK RESTRICT', async () => {
    const runtimeControl = new AgentRuntimeControlService();
    const channelRepo = {
      findOne: jest.fn(async () => ownedChannel),
      remove: jest.fn(),
    };
    const agentRepo = { find: jest.fn(async () => []) };
    const channelRefRepo = {
      find: jest.fn(async () => [{ agentConfigId: agentId, agentName: '新 Agent' }]),
    };

    const service = new AiChannelsService(
      channelRepo as never,
      agentRepo as never,
      '0'.repeat(64),
      channelRefRepo as never,
      undefined,
      runtimeControl,
    );

    // 1. 维护窗口冻结删除
    runtimeControl.updateFlags({ channelDeleteFrozen: true });
    await expect(service.remove({ id: userId } as never, channelId)).rejects.toThrow(
      ServiceUnavailableException,
    );

    // 2. 解冻后，新引用表拦截删除并返回引用者清单
    runtimeControl.updateFlags({ channelDeleteFrozen: false });
    await expect(service.remove({ id: userId } as never, channelId)).rejects.toThrow(
      BadRequestException,
    );

    // 3. 引用表为空但 DB 旧表 FK RESTRICT 触发时，转换为可控 400 而非裸 500
    channelRefRepo.find.mockResolvedValueOnce([]);
    channelRepo.remove.mockRejectedValueOnce({ code: 'ER_ROW_IS_REFERENCED_2', errno: 1451 });
    await expect(service.remove({ id: userId } as never, channelId)).rejects.toThrow(
      BadRequestException,
    );
  });
});
