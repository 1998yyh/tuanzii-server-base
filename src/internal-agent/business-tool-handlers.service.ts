// Adapted from infinite-canvas (https://github.com/basketikun/infinite-canvas), AGPL-3.0. See NOTICE.
import { BadRequestException, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { CanvasService } from '../canvas/canvas.service';
import { CanvasOpsService } from '../canvas/canvas-ops.service';
import { CanvasDocument, CanvasNodeData } from '../canvas/canvas.types';
import { CanvasAgentOp } from '../canvas/lib/canvas-ops';
import { GenerationService } from '../ai-generation/generation.service';
import { GenerationTaskSource } from '../ai-generation/entities/generation-task.entity';
import { ModelCapability } from '../ai-generation/entities/ai-channel.entity';
import { PromptsService } from '../prompts/prompts.service';
import { AssetsService } from '../assets/assets.service';
import { AssetKind } from '../assets/asset.entity';
import { DailyReportsService } from '../daily-reports/daily-reports.service';
import { DailyReportType } from '../daily-reports/daily-reports.entity';
import { buildCanvasOps, CanvasToolName } from '../agents/tools/canvas/canvas-operations';

/** 可信调用者投影（由服务认证或本地适配器提供，不依赖 AgentConfig Repo） */
export interface TrustedActor {
  id: string;
  role?: string;
  username?: string;
}

const MAX_DAILY_REPORT_CONTENT_LENGTH = 64 * 1024;
const SHANGHAI_TZ = 'Asia/Shanghai';

export const BUSINESS_READ_TOOL_NAMES = new Set<string>([
  'canvas_list_projects',
  'canvas_get_state',
  'generation_get_status',
  'prompts_search',
  'assets_list',
]);

export const BUSINESS_WRITE_TOOL_NAMES = new Set<string>([
  'canvas_create_node',
  'canvas_create_text_node',
  'canvas_create_text_nodes',
  'canvas_create_config_node',
  'canvas_create_image_prompt_flow',
  'canvas_update_node',
  'canvas_update_node_text',
  'canvas_move_nodes',
  'canvas_resize_node',
  'canvas_delete_nodes',
  'canvas_connect_nodes',
  'canvas_apply_ops',
  'canvas_run_generation',
  'assets_add',
  'write_daily_report',
]);

export const ALL_BUSINESS_TOOL_NAMES = new Set<string>([
  ...BUSINESS_READ_TOOL_NAMES,
  ...BUSINESS_WRITE_TOOL_NAMES,
]);

/**
 * 纯业务工具 Handler Facade（Gate 1 抽离）：
 * 覆盖全部 19 个画布/生成/提示词/素材工具 + write_daily_report。
 * 接收可信 Actor，不依赖 AgentConfig Repository，供旧 CanvasToolsService 本地 adapter
 * 与新 InternalAgentToolsController 共同复用，避免业务逻辑双份复制。
 */
@Injectable()
export class BusinessToolHandlersService {
  constructor(
    private readonly canvasService: CanvasService,
    private readonly canvasOpsService: CanvasOpsService,
    private readonly generationService: GenerationService,
    private readonly promptsService: PromptsService,
    private readonly assetsService: AssetsService,
    @Optional() private readonly dailyReportsService?: DailyReportsService,
  ) {}

  isAllowedTool(name: string): boolean {
    return ALL_BUSINESS_TOOL_NAMES.has(name);
  }

  isWriteTool(name: string): boolean {
    return BUSINESS_WRITE_TOOL_NAMES.has(name);
  }

  /** 统一执行入口：返回与原工具完全一致的 JSON 字符串或结构化对象 */
  async invoke(
    name: string,
    actor: TrustedActor,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args: Record<string, any>,
  ): Promise<string> {
    if (!this.isAllowedTool(name)) {
      throw new BadRequestException(`不支持的业务工具: ${name}`);
    }
    const userId = actor.id;
    const user = { id: userId } as never;

    switch (name) {
      case 'canvas_list_projects': {
        const result = await this.canvasService.findAll(user, {
          keyword: args.keyword,
          page: args.page ?? 1,
          limit: args.pageSize ?? 20,
        } as never);
        return JSON.stringify(result);
      }

      case 'canvas_get_state': {
        const project = await this.canvasService.findOwned(args.projectId, userId);
        return JSON.stringify({
          id: project.id,
          name: project.name,
          version: project.version,
          nodes: project.document.nodes ?? [],
          connections: project.document.connections ?? [],
          viewport: project.document.viewport ?? null,
        });
      }

      case 'canvas_create_node':
      case 'canvas_create_text_node':
      case 'canvas_create_text_nodes':
      case 'canvas_create_config_node':
      case 'canvas_create_image_prompt_flow':
      case 'canvas_update_node':
      case 'canvas_update_node_text':
      case 'canvas_move_nodes':
      case 'canvas_resize_node':
      case 'canvas_delete_nodes':
      case 'canvas_connect_nodes':
      case 'canvas_apply_ops':
        return this.runOpsTool(userId, args.projectId, name as CanvasToolName, args);

      case 'canvas_run_generation': {
        const project = await this.canvasService.findOwned(args.projectId, userId);
        const result = await this.executeGeneration(userId, args.projectId, project.document, {
          nodeId: args.nodeId,
          mode: args.mode,
          prompt: args.prompt,
        });
        return JSON.stringify(result);
      }

      case 'generation_get_status': {
        if (args.taskId) {
          return JSON.stringify(await this.generationService.findTask(user, args.taskId));
        }
        const result = await this.generationService.findTasks(user, {
          page: 1,
          limit: args.limit ?? 10,
          capability: args.capability as ModelCapability | undefined,
        } as never);
        return JSON.stringify(result.items);
      }

      case 'prompts_search': {
        const result = await this.promptsService.fetchPrompts(user, {
          keyword: args.keyword,
          category: args.category,
          tag: args.tags?.join(','),
          page: args.page ?? 1,
          pageSize: args.pageSize ?? 20,
        } as never);
        return JSON.stringify(result);
      }

      case 'assets_list': {
        const result = await this.assetsService.findAll(user, {
          kind: args.kind as AssetKind | undefined,
          keyword: args.keyword,
          page: args.page ?? 1,
          limit: args.pageSize ?? 20,
        } as never);
        return JSON.stringify(result);
      }

      case 'assets_add': {
        if (args.kind === 'text') {
          if (!args.content?.trim()) {
            return JSON.stringify({ success: false, error: '文本素材必须提供 content' });
          }
          const asset = await this.assetsService.create(user, {
            kind: AssetKind.TEXT,
            title: args.title,
            textContent: args.content,
            tags: args.tags,
            source: args.source,
            note: args.note,
          });
          return JSON.stringify({ success: true, asset });
        }
        if (!args.imageUrl) {
          return JSON.stringify({ success: false, error: '图片素材必须提供 imageUrl' });
        }
        const asset = await this.assetsService.addImageFromUrl(user, {
          title: args.title,
          imageUrl: args.imageUrl,
          tags: args.tags,
          source: args.source,
          note: args.note,
        });
        return JSON.stringify({ success: true, asset });
      }

      case 'write_daily_report': {
        const res = await this.writeDailyReport({
          type: args.type,
          title: args.title,
          content: args.content,
          date: args.date,
        });
        return JSON.stringify(res);
      }

      default:
        throw new BadRequestException(`不支持的业务工具: ${name}`);
    }
  }

  /** write_daily_report 业务校验与 upsert（保留原校验与共享覆盖语义） */
  async writeDailyReport(params: {
    type: string;
    title: string;
    content: string;
    date?: string;
  }): Promise<{ success: true; id: string }> {
    if (!this.dailyReportsService) {
      throw new BadRequestException('日报服务未初始化');
    }
    if (params.type !== DailyReportType.AI && params.type !== DailyReportType.STOCK) {
      throw new BadRequestException(`不支持的日报类型: ${params.type}`);
    }
    if (!params.title?.trim()) {
      throw new BadRequestException('标题不能为空');
    }
    if (params.title.length > 255) {
      throw new BadRequestException('标题最长 255 字符');
    }
    if (!params.content?.trim()) {
      throw new BadRequestException('内容不能为空');
    }
    if (params.content.length > MAX_DAILY_REPORT_CONTENT_LENGTH) {
      throw new BadRequestException('内容过长（最大 64KB）');
    }
    const date = params.date ?? this.todayInShanghai();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(new Date(date).getTime())) {
      throw new BadRequestException('日期格式错误，应为 YYYY-MM-DD');
    }

    const report = await this.dailyReportsService.upsert({
      type: params.type,
      title: params.title.trim(),
      content: params.content,
      date,
    });
    return { success: true, id: report.id };
  }

  private todayInShanghai(): string {
    return new Intl.DateTimeFormat('sv-SE', {
      timeZone: SHANGHAI_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
  }

  /** 高层工具统一入口：编译 ops → 校验 → 应用 → 执行其中的生成请求 */
  private async runOpsTool(
    userId: string,
    projectId: string,
    name: CanvasToolName,
    input: Record<string, unknown>,
  ): Promise<string> {
    const project = await this.canvasService.findOwned(projectId, userId);
    const ops = buildCanvasOps(name, input, project.document);
    const validated = this.canvasOpsService.validateOps(ops);
    const result = await this.canvasOpsService.applyOps(projectId, validated);

    const generations: Record<string, unknown>[] = [];
    for (const request of result.generationRequests) {
      generations.push(await this.executeGeneration(userId, projectId, result.document, request));
    }

    return JSON.stringify({
      success: true,
      summary: result.summary,
      version: result.version,
      touchedNodeIds: result.touchedNodeIds,
      ...(generations.length ? { generations } : {}),
    });
  }

  /** 执行 run_generation：收集节点输入 → 调生成服务 → 结果节点回填 */
  private async executeGeneration(
    userId: string,
    projectId: string,
    document: CanvasDocument,
    request: { nodeId: string; mode?: string; prompt?: string },
  ): Promise<Record<string, unknown>> {
    const node = (document.nodes ?? []).find((n) => n.id === request.nodeId);
    if (!node) {
      return { nodeId: request.nodeId, success: false, error: `节点 #${request.nodeId} 不存在` };
    }
    const meta = node.metadata || {};
    const mode = request.mode || meta.generationMode || 'image';
    if (mode === 'text') {
      return {
        nodeId: node.id,
        success: false,
        error: '文本生成模式暂未接入（v1 支持图片/视频/音频）',
      };
    }
    if (!meta.model) {
      return {
        nodeId: node.id,
        success: false,
        error: '配置节点未选择模型，请先 canvas_update_node 设置 metadata.model',
      };
    }
    const prompt = request.prompt || this.collectPrompt(document, node);
    if (!prompt) return { nodeId: node.id, success: false, error: '缺少提示词' };
    const referenceMediaIds = this.collectReferenceMediaIds(document, node);
    const user = { id: userId } as never;

    try {
      if (mode === 'video') {
        const resultId = `video-${randomUUID()}`;
        await this.canvasOpsService.applyOps(projectId, [
          {
            type: 'add_node',
            id: resultId,
            nodeType: 'video',
            title: '视频生成中…',
            position: this.resultPosition(node, 0),
            metadata: { status: 'loading' },
          },
          { type: 'connect_nodes', fromNodeId: node.id, toNodeId: resultId },
        ]);
        const { task } = await this.generationService.generateVideo(user, {
          modelRef: meta.model,
          prompt,
          seconds: meta.seconds,
          size: meta.size,
          vquality: meta.vquality,
          generateAudio: meta.generateAudio,
          watermark: meta.watermark,
          referenceMediaIds: referenceMediaIds.length ? referenceMediaIds : undefined,
          nodeRef: { projectId, nodeId: resultId },
        } as never);
        await this.canvasOpsService.patchNodeMetadata(projectId, resultId, { taskId: task.id });
        return { success: true, mode, nodeId: resultId, taskId: task.id, status: 'processing' };
      }

      if (mode === 'audio') {
        const { media } = await this.generationService.generateAudio(user, {
          modelRef: meta.model,
          prompt,
          voice: meta.audioVoice,
          format: meta.audioFormat,
          speed: meta.audioSpeed,
          instructions: meta.audioInstructions,
        } as never);
        const resultId = `audio-${randomUUID()}`;
        await this.canvasOpsService.applyOps(projectId, [
          {
            type: 'add_node',
            id: resultId,
            nodeType: 'audio',
            title: node.title || '音频',
            position: this.resultPosition(node, 0),
            metadata: {
              content: media.url,
              storageKey: media.fileName,
              mediaId: media.id,
              status: 'success',
              mimeType: media.mimeType,
              bytes: media.bytes,
            },
          },
          { type: 'connect_nodes', fromNodeId: node.id, toNodeId: resultId },
        ]);
        return { success: true, mode, nodeId: resultId, mediaId: media.id };
      }

      const { media } = await this.generationService.generateImage(user, {
        modelRef: meta.model,
        prompt,
        count: meta.count,
        quality: meta.quality,
        size: meta.size,
        background: meta.background,
        referenceMediaIds: referenceMediaIds.length ? referenceMediaIds : undefined,
        source: GenerationTaskSource.CANVAS,
      } as never);
      const ops: CanvasAgentOp[] = media.flatMap((m, index) => {
        const resultId = `image-${randomUUID()}`;
        return [
          {
            type: 'add_node' as const,
            id: resultId,
            nodeType: 'image',
            title: node.title || '图片',
            position: this.resultPosition(node, index),
            metadata: {
              content: m.url,
              storageKey: m.fileName,
              mediaId: m.id,
              status: 'success' as const,
              naturalWidth: m.width || undefined,
              naturalHeight: m.height || undefined,
              bytes: m.bytes,
              mimeType: m.mimeType,
            },
          },
          { type: 'connect_nodes' as const, fromNodeId: node.id, toNodeId: resultId },
        ];
      });
      await this.canvasOpsService.applyOps(projectId, ops);
      return {
        success: true,
        mode: 'image',
        nodeIds: ops.filter((op) => op.type === 'add_node').map((op) => (op as { id: string }).id),
      };
    } catch (error) {
      return {
        nodeId: node.id,
        success: false,
        error: error instanceof Error ? error.message : '生成失败',
      };
    }
  }

  private collectPrompt(document: CanvasDocument, node: CanvasNodeData): string {
    const parts: string[] = [];
    const own = node.metadata?.prompt?.trim();
    if (own) parts.push(own);
    for (const conn of document.connections ?? []) {
      if (conn.toNodeId !== node.id) continue;
      const source = (document.nodes ?? []).find((n) => n.id === conn.fromNodeId);
      if (source?.type === 'text') {
        const text = source.metadata?.content?.trim();
        if (text) parts.push(text);
      }
    }
    return parts.join('\n');
  }

  private collectReferenceMediaIds(document: CanvasDocument, node: CanvasNodeData): string[] {
    const ids: string[] = [];
    for (const conn of document.connections ?? []) {
      if (conn.toNodeId !== node.id) continue;
      const source = (document.nodes ?? []).find((n) => n.id === conn.fromNodeId);
      const mediaId = source?.metadata?.mediaId;
      if (
        mediaId &&
        (source.type === 'image' || source.type === 'video' || source.type === 'audio')
      ) {
        ids.push(mediaId);
      }
    }
    return ids;
  }

  private resultPosition(node: CanvasNodeData, index: number): { x: number; y: number } {
    return {
      x: node.position.x + node.width + 80,
      y: node.position.y + index * 48,
    };
  }
}
