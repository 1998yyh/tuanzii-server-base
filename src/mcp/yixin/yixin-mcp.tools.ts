import { Injectable } from '@nestjs/common';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { YixinService } from '../../integrations/yixin/yixin.service';
import {
  YIXIN_FETCH_SOURCES,
  YIXIN_FIN_DB_DATA_SOURCES,
  YIXIN_FIN_DB_MODES,
  YIXIN_INDUSTRY_MODULES,
  YIXIN_SEARCH_MODES,
  YIXIN_SEARCH_SOURCES,
  YixinApiError,
  YixinCallerContext,
} from '../../integrations/yixin/yixin.types';

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

/**
 * Yixin MCP 工具注册器：
 * 为每次无状态 MCP 请求创建带独立调用上下文（actorUserId / agentId / runId / signal）的 McpServer，
 * 暴露 yixin_search、yixin_fin_db、yixin_fetch、yixin_industry 四个只读金融数据工具。
 */
@Injectable()
export class YixinMcpTools {
  constructor(private readonly yixinService: YixinService) {}

  createServer(context: YixinCallerContext, signal?: AbortSignal): McpServer {
    const server = new McpServer({
      name: 'yixin-financial-mcp',
      version: '1.0.0',
    });

    server.registerTool(
      'yixin_search',
      {
        title: 'Yixin 多源金融信息检索',
        description:
          '检索互联网新闻/网页（web）、上市公司公告（announcement）、券商研报（report）、专家访谈/业绩会纪要（expert）、市场传闻（rumour，待核实线索）及社交媒体。建议默认先用 fast 模式获取摘要，再按需调用 yixin_fetch 读取正文。',
        inputSchema: {
          query: z.string().min(1).describe('搜索关键词或自然语言问题'),
          source: z
            .enum(YIXIN_SEARCH_SOURCES)
            .optional()
            .describe(
              '信息来源，默认 web。金融研究常用：web（新闻网页）、announcement（公告）、report（研报）、expert（专家/业绩会纪要）、rumour（市场传闻，需与公告交叉核验）。',
            ),
          search_mode: z
            .enum(YIXIN_SEARCH_MODES)
            .optional()
            .describe(
              '检索模式：fast（最快，默认）、advanced（多子查询更全面）、expert（深度检索最耗时）。',
            ),
          count: z
            .number()
            .int()
            .min(1)
            .max(50)
            .optional()
            .describe('返回最大条数（1-50，默认 10）。'),
          timeout: z
            .number()
            .int()
            .min(1)
            .max(120)
            .optional()
            .describe('服务端检索超时秒数（1-120，默认 15；advanced/expert 可设 60-100）。'),
          time_range: z
            .string()
            .optional()
            .describe('相对时间范围，如 "past 7 days"、"past 2 weeks"、"past 1 month"。'),
          published_after: z
            .string()
            .optional()
            .describe('发布时间下界（ISO 8601 日期或时间，如 2026-11-01；weibo/image 不支持）。'),
          published_before: z
            .string()
            .optional()
            .describe('发布时间上界（ISO 8601 日期或时间，如 2026-11-30；weibo/image 不支持）。'),
          content_type: z
            .enum(['article', 'answer'])
            .optional()
            .describe('仅 source=zhihu 时使用：article（默认）或 answer。'),
          channel: z
            .string()
            .optional()
            .describe('仅 source=telegram 时必填：公开频道用户名（可带 @）。'),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) =>
        this.runTool(async () => {
          const res = await this.yixinService.search(args, context, signal);
          if (args.source === 'rumour') {
            return {
              ...res,
              disclaimer:
                'source=rumour 为未经证实的市场传闻线索，请务必结合公告与原始披露交叉核验。',
            };
          }
          return res;
        }),
    );

    server.registerTool(
      'yixin_fin_db',
      {
        title: 'Yixin 金融数据库自然语言问数',
        description:
          '用自然语言查询 A 股财务行情数据库、海外财务行情数据库与宏观行业数据库，返回结构化表格（如营收、净利润、毛利率、ROE、估值、行情及宏观指标）。多期、多指标复杂问题建议使用 mode=deep。',
        inputSchema: {
          query: z
            .string()
            .min(1)
            .max(2000)
            .describe(
              '自然语言金融数据查询问题，如“宁德时代最近四个季度的营业收入、净利润和毛利率”。',
            ),
          data_sources: z
            .array(z.enum(YIXIN_FIN_DB_DATA_SOURCES))
            .optional()
            .describe(
              '目标数据源列表，可省略或传 ["auto"] 自动路由。可选：A股财务行情数据库、海外财务行情数据库、宏观行业数据库、auto。',
            ),
          mode: z
            .enum(YIXIN_FIN_DB_MODES)
            .optional()
            .describe(
              '问数模式：fast（默认，标准模板查询）或 deep（适合多期、多指标复杂查询，耗时更长）。',
            ),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) =>
        this.runTool(() =>
          this.yixinService.queryFinDb(
            {
              query: args.query,
              data_sources: args.data_sources?.length ? args.data_sources : 'auto',
              mode: args.mode,
            },
            context,
            signal,
          ),
        ),
    );

    server.registerTool(
      'yixin_fetch',
      {
        title: 'Yixin 全文获取',
        description:
          '配合 yixin_search 使用，按公开网页 url 或平台文档 doc_id + source 获取正文。注意：每次调用独立计次，请先阅读检索摘要再按需取全文；研报与纪要全文需账号白名单。',
        inputSchema: {
          url: z
            .string()
            .max(2048)
            .optional()
            .describe('公开网页 URL（http/https），与 doc_id 二选一。'),
          doc_id: z
            .string()
            .optional()
            .describe('yixin_search 返回的 extra.doc_id，与 url 二选一，且必须同时传 source。'),
          source: z
            .enum(YIXIN_FETCH_SOURCES)
            .optional()
            .describe(
              '文档或社交媒体来源。传 doc_id 或社交媒体 URL 时必填：announcement（公告）、report（研报）、meeting/expert（纪要）或对应社交平台。',
            ),
          keyword: z
            .string()
            .optional()
            .describe('仅公告/研报/纪要的 doc_id 请求可用，用于筛选包含该关键词的文档。'),
          page: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe('分页页码（从 1 开始）；传入即开启分页模式。'),
          max_chars: z
            .number()
            .int()
            .min(500)
            .max(12000)
            .optional()
            .describe('分页每页最大字符数（500-12000）；传入即开启分页模式。'),
          public_image_url: z
            .boolean()
            .optional()
            .describe('仅公告/研报/纪要有效，true 时返回可访问的临时签名图片链接，默认 false。'),
          content_type: z
            .enum(['article', 'answer'])
            .optional()
            .describe('知乎按 doc_id 取文时必填。'),
          channel: z.string().optional().describe('Telegram 按 doc_id 取文时必填。'),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => this.runTool(() => this.yixinService.fetchDocument(args, context, signal)),
    );

    server.registerTool(
      'yixin_industry',
      {
        title: 'Yixin 产业数据检索',
        description:
          '自然语言查询上市公司产业链上下游（供应链客户/供应商）、产能产量与经营数据，返回结构化表格及口径说明。',
        inputSchema: {
          question: z
            .string()
            .min(1)
            .max(500)
            .describe(
              '自然语言产业数据问题（最长 500 字符），如“宁德时代2024年的主要客户和供应商有哪些？”。',
            ),
          module: z
            .enum(YIXIN_INDUSTRY_MODULES)
            .optional()
            .describe(
              '查询范围：auto（自动路由，默认）、supply（供应链）、capacity（产能产量）、operation（经营数据）。',
            ),
          report_period: z
            .string()
            .optional()
            .describe(
              '可选报告期，如 2024-12-31、2024、2024H1、FY2024、2024Q3；留空则默认最新报告期。',
            ),
          limit: z.number().int().min(1).max(1000).optional().describe('返回行数上限（1-1000）。'),
          include_graph: z
            .boolean()
            .optional()
            .describe('是否同时返回图谱节点与边（数据量较大，默认 false）。'),
        },
        annotations: READ_ONLY_ANNOTATIONS,
      },
      async (args) => this.runTool(() => this.yixinService.queryIndustry(args, context, signal)),
    );

    return server;
  }

  private async runTool(fn: () => Promise<{ success: boolean }>) {
    try {
      const data = await fn();
      return {
        // 亿信查询规划失败时仍可能返回 HTTP 200，错误标记与原始诊断信息都应传给 MCP 客户端。
        isError: data.success === false,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(data),
          },
        ],
      };
    } catch (error) {
      const message =
        error instanceof YixinApiError ? error.message : 'Yixin 工具执行失败，请稍后重试';
      const code = error instanceof YixinApiError ? error.code : 'YIXIN_INTERNAL_ERROR';
      return {
        isError: true,
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({
              success: false,
              code,
              error: message,
              retryable: error instanceof YixinApiError ? error.retryable : undefined,
            }),
          },
        ],
      };
    }
  }
}
