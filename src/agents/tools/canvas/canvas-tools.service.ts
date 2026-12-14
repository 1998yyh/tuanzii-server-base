// Adapted from infinite-canvas (https://github.com/basketikun/infinite-canvas), AGPL-3.0. See NOTICE.
// Gate 1 本地适配器：保留原有 19 个工具名称、description、Zod schema 与返回结构，
// 实际业务执行委托给 BusinessToolHandlersService（单点实现，无重复业务逻辑）。
import { Injectable, Logger, OnModuleInit, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { AgentConfig } from '../../entities/agent-config.entity';
import { ToolRegistryService } from '../tool-registry.service';
import { CanvasService } from '../../../canvas/canvas.service';
import { CanvasOpsService } from '../../../canvas/canvas-ops.service';
import { GenerationService } from '../../../ai-generation/generation.service';
import { PromptsService } from '../../../prompts/prompts.service';
import { AssetsService } from '../../../assets/assets.service';
import { BusinessToolHandlersService } from '../../../internal-agent/business-tool-handlers.service';
import { CANVAS_BUSINESS_TOOL_DEFINITIONS } from '../../../internal-agent/business-tool-schemas';

@Injectable()
export class CanvasToolsService implements OnModuleInit {
  private readonly logger = new Logger(CanvasToolsService.name);
  private readonly resolvedHandlers: BusinessToolHandlersService;

  constructor(
    @InjectRepository(AgentConfig)
    private readonly agentRepo: Repository<AgentConfig>,
    private readonly toolRegistry: ToolRegistryService,
    private readonly canvasService: CanvasService,
    private readonly canvasOpsService: CanvasOpsService,
    private readonly generationService: GenerationService,
    private readonly promptsService: PromptsService,
    private readonly assetsService: AssetsService,
    @Optional() businessToolHandlers?: BusinessToolHandlersService,
  ) {
    // 兼容历史单测直接注入底层业务服务而不注入 BusinessToolHandlersService 的写法
    this.resolvedHandlers =
      businessToolHandlers ??
      new BusinessToolHandlersService(
        canvasService,
        canvasOpsService,
        generationService,
        promptsService,
        assetsService,
      );
  }

  onModuleInit() {
    for (const def of CANVAS_BUSINESS_TOOL_DEFINITIONS) {
      this.toolRegistry.registerAgentScopedTool(
        def.name,
        (agentConfigId) =>
          new DynamicStructuredTool({
            name: def.name,
            description: def.description,
            schema: def.schema,
            func: async (args) => {
              try {
                const userId = await this.resolveUserId(agentConfigId);
                return await this.resolvedHandlers.invoke(
                  def.name,
                  { id: userId },
                  args as Record<string, unknown>,
                );
              } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.warn(`画布工具 ${def.name} 执行失败：${message}`);
                return JSON.stringify({ success: false, error: message });
              }
            },
          }),
      );
    }
  }

  private async resolveUserId(agentConfigId: string): Promise<string> {
    const agent = await this.agentRepo.findOne({ where: { id: agentConfigId } });
    if (!agent) throw new Error('Agent 配置不存在');
    return agent.userId;
  }
}
