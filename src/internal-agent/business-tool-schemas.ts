// Adapted from infinite-canvas (https://github.com/basketikun/infinite-canvas), AGPL-3.0. See NOTICE.
import { z } from 'zod';

const projectIdSchema = z.string().uuid().describe('目标画布 ID（从 canvas_list_projects 获取）');
const recordSchema = z.record(z.string(), z.unknown());
const generationModeSchema = z.enum(['image', 'video', 'audio']).describe('生成模式');

/** 各画布工具共用的生成参数 */
const generationOptionFields = {
  model: z
    .string()
    .optional()
    .describe('模型引用 "channelId::modelName"（从渠道配置获知；不填则生成时报错）'),
  size: z.string().optional().describe('尺寸/比例，如 1024x1024、16:9'),
  quality: z.string().optional().describe('图片质量：low/medium/high'),
  count: z.number().int().min(1).max(4).optional().describe('图片张数'),
  seconds: z.string().optional().describe('视频时长（秒）'),
  vquality: z.string().optional().describe('视频清晰度：480p/720p/1080p'),
  generateAudio: z.string().optional().describe('视频是否生成配音："true"/"false"'),
  watermark: z.string().optional().describe('视频是否加水印："true"/"false"'),
  audioVoice: z.string().optional().describe('音频音色'),
  audioFormat: z.string().optional().describe('音频格式：mp3/wav/opus/aac/flac/pcm'),
  audioSpeed: z.string().optional().describe('语速（0.25-4）'),
  audioInstructions: z.string().optional().describe('音频附加指令'),
};

export interface BusinessToolDefinition {
  name: string;
  description: string;
  schema: z.ZodTypeAny;
}

/** 19 个画布/生成/提示词/素材业务工具定义（单点真相，保证零漂移） */
export const CANVAS_BUSINESS_TOOL_DEFINITIONS: readonly BusinessToolDefinition[] = [
  {
    name: 'canvas_list_projects',
    description:
      '列出用户全部画布（标题、节点数、连线数、更新时间），支持 keyword 搜索与分页。返回的 id 用于其他画布工具的 projectId。',
    schema: z.object({
      keyword: z.string().optional().describe('按名称搜索'),
      page: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
    }),
  },
  {
    name: 'canvas_get_state',
    description:
      '读取指定画布的完整状态：节点（含 metadata）、连线、视口与版本号。修改画布前先调用本工具了解现状。',
    schema: z.object({ projectId: projectIdSchema }),
  },
  {
    name: 'canvas_create_node',
    description:
      '创建任意类型节点：text、image、config、video、audio、group。适合创建占位或自定义 metadata 节点。',
    schema: z.object({
      projectId: projectIdSchema,
      nodeType: z.enum(['image', 'text', 'config', 'video', 'audio', 'group']),
      title: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
      metadata: recordSchema.optional(),
    }),
  },
  {
    name: 'canvas_create_text_node',
    description: '在画布创建单个文本节点。',
    schema: z.object({
      projectId: projectIdSchema,
      text: z.string().optional().describe('文本内容'),
      title: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      width: z.number().optional(),
      height: z.number().optional(),
    }),
  },
  {
    name: 'canvas_create_text_nodes',
    description: '批量创建文本节点，适合生成标题、段落、脚本、说明等内容块。',
    schema: z.object({
      projectId: projectIdSchema,
      items: z
        .array(
          z.object({
            text: z.string(),
            title: z.string().optional(),
            x: z.number().optional(),
            y: z.number().optional(),
            width: z.number().optional(),
            height: z.number().optional(),
          }),
        )
        .min(1),
      x: z.number().optional(),
      y: z.number().optional(),
      gap: z.number().optional(),
      direction: z.enum(['row', 'column']).optional(),
    }),
  },
  {
    name: 'canvas_create_config_node',
    description:
      '创建生成配置节点，可指定 image/video/audio 模式和生成参数，autoRun=true 时立即触发生成。',
    schema: z.object({
      projectId: projectIdSchema,
      prompt: z.string().optional(),
      mode: generationModeSchema.optional(),
      title: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      autoRun: z.boolean().optional().describe('创建后立即触发生成'),
      ...generationOptionFields,
    }),
  },
  {
    name: 'canvas_create_image_prompt_flow',
    description:
      '创建提示词文本节点 + 图片生成配置节点并自动连线；autoRun=true 时立即触发生图。referenceNodeIds 可连入参考图节点。',
    schema: z.object({
      projectId: projectIdSchema,
      prompt: z.string().describe('生成提示词'),
      title: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      referenceNodeIds: z.array(z.string()).optional().describe('参考图节点 ID 列表'),
      autoRun: z.boolean().optional(),
      ...generationOptionFields,
    }),
  },
  {
    name: 'canvas_update_node',
    description: '更新节点基础字段（title/position/width/height）或 metadata。',
    schema: z.object({
      projectId: projectIdSchema,
      id: z.string().describe('节点 ID'),
      patch: recordSchema.optional(),
      metadata: recordSchema.optional(),
    }),
  },
  {
    name: 'canvas_update_node_text',
    description: '更新文本节点内容和标题。',
    schema: z.object({
      projectId: projectIdSchema,
      id: z.string().describe('文本节点 ID'),
      text: z.string(),
      title: z.string().optional(),
    }),
  },
  {
    name: 'canvas_move_nodes',
    description: '移动一个或多个节点，支持绝对坐标（x/y）或偏移（dx/dy）。',
    schema: z.object({
      projectId: projectIdSchema,
      items: z
        .array(
          z.object({
            id: z.string(),
            x: z.number().optional(),
            y: z.number().optional(),
            dx: z.number().optional(),
            dy: z.number().optional(),
          }),
        )
        .min(1),
    }),
  },
  {
    name: 'canvas_resize_node',
    description: '调整节点尺寸。',
    schema: z.object({
      projectId: projectIdSchema,
      id: z.string(),
      width: z.number().min(40),
      height: z.number().min(40),
      freeResize: z.boolean().optional(),
    }),
  },
  {
    name: 'canvas_delete_nodes',
    description: '删除指定节点及相关连线。',
    schema: z.object({ projectId: projectIdSchema, ids: z.array(z.string()).min(1) }),
  },
  {
    name: 'canvas_connect_nodes',
    description: '批量连接节点（from → to）。文本/媒体节点连入 config 节点即作为提示词/参考素材。',
    schema: z.object({
      projectId: projectIdSchema,
      connections: z.array(z.object({ fromNodeId: z.string(), toNodeId: z.string() })).min(1),
    }),
  },
  {
    name: 'canvas_apply_ops',
    description:
      '批量画布操作。ops 支持 add_node、update_node、delete_node、delete_connections、connect_nodes、set_viewport、run_generation。复杂批量改动用本工具一次提交。',
    schema: z.object({ projectId: projectIdSchema, ops: z.array(recordSchema).min(1) }),
  },
  {
    name: 'canvas_run_generation',
    description:
      '触发指定配置节点生成（图片/视频/音频）。提示词取节点 prompt + 连入的文本节点内容；参考素材取连入的媒体节点。视频为异步任务，返回 taskId 后用 generation_get_status 查询。',
    schema: z.object({
      projectId: projectIdSchema,
      nodeId: z.string().describe('配置节点 ID'),
      mode: generationModeSchema.optional(),
      prompt: z.string().optional().describe('覆盖提示词（不填用节点配置）'),
    }),
  },
  {
    name: 'generation_get_status',
    description:
      '查询生成任务状态。传 taskId 查单个任务；否则返回最近的任务列表（可按 capability 过滤）。',
    schema: z.object({
      taskId: z.string().uuid().optional(),
      capability: z.enum(['image', 'video', 'audio']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
  },
  {
    name: 'prompts_search',
    description:
      '搜索提示词库（开源图像提示词合集），支持 keyword、category、tags 过滤和分页，返回标题、提示词、分类、标签、封面等。',
    schema: z.object({
      keyword: z.string().optional(),
      category: z.string().optional(),
      tags: z.array(z.string()).optional(),
      page: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
    }),
  },
  {
    name: 'assets_list',
    description:
      '列出用户「我的素材」，支持 kind（text/image/video）过滤、keyword 搜索和分页。媒体素材只返回 URL 与元信息。',
    schema: z.object({
      kind: z.enum(['text', 'image', 'video']).optional(),
      keyword: z.string().optional(),
      page: z.number().int().min(1).optional(),
      pageSize: z.number().int().min(1).max(100).optional(),
    }),
  },
  {
    name: 'assets_add',
    description:
      '向「我的素材」新增素材。kind=text 时用 content 传文本内容；kind=image 时用 imageUrl 传图片地址或 dataURL。可附带 title、tags、source、note。',
    schema: z.object({
      kind: z.enum(['text', 'image']),
      title: z.string(),
      content: z.string().optional().describe('文本内容（kind=text）'),
      imageUrl: z.string().optional().describe('图片地址或 dataURL（kind=image）'),
      tags: z.array(z.string()).optional(),
      source: z.string().optional(),
      note: z.string().optional(),
    }),
  },
];

export const WRITE_DAILY_REPORT_TOOL_DEFINITION: BusinessToolDefinition = {
  name: 'write_daily_report',
  description: '把整理好的日报内容写入数据库（Markdown 格式）。同类型同日期的内容会覆盖旧记录。',
  schema: z.object({
    type: z.enum(['ai', 'stock']).describe('日报类型'),
    title: z.string().describe('日报标题'),
    content: z.string().describe('日报正文（Markdown）'),
    date: z.string().optional().describe('日期 YYYY-MM-DD，缺省为今天'),
  }),
};

export const BUSINESS_TOOL_SCHEMA_MAP: ReadonlyMap<string, z.ZodTypeAny> = new Map(
  [...CANVAS_BUSINESS_TOOL_DEFINITIONS, WRITE_DAILY_REPORT_TOOL_DEFINITION].map((d) => [
    d.name,
    d.schema,
  ]),
);
