import { Injectable, Logger } from '@nestjs/common';
import { YixinClient } from './yixin.client';
import {
  YIXIN_SOCIAL_FETCH_SOURCES,
  YixinApiError,
  YixinCallerContext,
  YixinFetchRequest,
  YixinFetchResponse,
  YixinFinDbRequest,
  YixinFinDbResponse,
  YixinIndustryRequest,
  YixinIndustryResponse,
  YixinSearchRequest,
  YixinSearchResponse,
} from './yixin.types';

const TWITTER_DOC_ID_RE = /^[0-9]{1,25}$/;

/**
 * Yixin 金融数据业务服务层：
 * 封装入参校验、默认值归一化与脱敏审计日志，供 Yixin MCP 模块及 Base 其他业务模块复用。
 */
@Injectable()
export class YixinService {
  private readonly logger = new Logger(YixinService.name);

  constructor(private readonly client: YixinClient) {}

  isConfigured(): boolean {
    return this.client.isConfigured();
  }

  async search(
    input: YixinSearchRequest,
    context?: YixinCallerContext,
    signal?: AbortSignal,
  ): Promise<YixinSearchResponse> {
    const query = input.query?.trim();
    if (!query) {
      throw new YixinApiError('query 不能为空', { status: 400, code: 'INVALID_ARGUMENT' });
    }

    const source = input.source ?? 'web';
    if (source === 'telegram' && !input.channel?.trim()) {
      throw new YixinApiError('source 为 telegram 时必须提供公开频道 channel', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (
      (source === 'weibo' || source === 'image') &&
      (input.published_after || input.published_before)
    ) {
      throw new YixinApiError('weibo 和 image 来源不支持 published_after / published_before 筛选', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }

    const payload: YixinSearchRequest = {
      query,
      source,
      search_mode: input.search_mode ?? 'fast',
      ...(input.count !== undefined
        ? { count: Math.min(50, Math.max(1, Math.trunc(input.count))) }
        : {}),
      ...(input.timeout !== undefined
        ? { timeout: Math.min(120, Math.max(1, Math.trunc(input.timeout))) }
        : {}),
      ...(input.time_range?.trim() ? { time_range: input.time_range.trim() } : {}),
      ...(input.content_type ? { content_type: input.content_type } : {}),
      ...(input.channel?.trim() ? { channel: input.channel.trim() } : {}),
      ...(input.published_after?.trim() ? { published_after: input.published_after.trim() } : {}),
      ...(input.published_before?.trim()
        ? { published_before: input.published_before.trim() }
        : {}),
    };

    return this.executeWithAudit('search', { source, mode: payload.search_mode }, context, () =>
      this.client.search(payload, signal),
    );
  }

  async queryFinDb(
    input: YixinFinDbRequest,
    context?: YixinCallerContext,
    signal?: AbortSignal,
  ): Promise<YixinFinDbResponse> {
    const query = input.query?.trim();
    if (!query) {
      throw new YixinApiError('query 不能为空', { status: 400, code: 'INVALID_ARGUMENT' });
    }
    if (query.length > 2000) {
      throw new YixinApiError('query 长度不能超过 2000 字符', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }

    const payload: YixinFinDbRequest = {
      query,
      data_sources: input.data_sources ?? 'auto',
      mode: input.mode ?? 'fast',
    };

    return this.executeWithAudit('fin_db', { mode: payload.mode }, context, () =>
      this.client.queryFinDb(payload, signal),
    );
  }

  async fetchDocument(
    input: YixinFetchRequest,
    context?: YixinCallerContext,
    signal?: AbortSignal,
  ): Promise<YixinFetchResponse> {
    const url = input.url?.trim() || undefined;
    const docId = input.doc_id?.trim() || undefined;
    const source = input.source;

    if (!url && !docId) {
      throw new YixinApiError('url 与 doc_id 必须二选一提供', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (url && docId) {
      throw new YixinApiError('url 与 doc_id 不能同时传入', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (url && url.length > 2048) {
      throw new YixinApiError('url 长度不能超过 2048 字符', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (docId && !source) {
      throw new YixinApiError('传入 doc_id 时必须同时指定 source', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (source === 'twitter') {
      if (!docId || !TWITTER_DOC_ID_RE.test(docId)) {
        throw new YixinApiError('source 为 twitter 时必须传 1-25 位数字 doc_id，且不能传 url', {
          status: 400,
          code: 'INVALID_ARGUMENT',
        });
      }
    }
    if (source === 'wechat_mp' && !url) {
      throw new YixinApiError('微信公众号仅支持通过 url 获取正文，不支持 doc_id', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (source === 'zhihu' && docId && !input.content_type) {
      throw new YixinApiError(
        '知乎按 doc_id 获取正文时必须指定 content_type（article 或 answer）',
        {
          status: 400,
          code: 'INVALID_ARGUMENT',
        },
      );
    }
    if (source === 'telegram' && docId && !input.channel?.trim()) {
      throw new YixinApiError('Telegram 按 doc_id 获取正文时必须指定 channel', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }
    if (input.keyword?.trim()) {
      if (url || (source && YIXIN_SOCIAL_FETCH_SOURCES.has(source))) {
        throw new YixinApiError(
          'keyword 仅支持公告（announcement）、研报（report）或纪要（meeting/expert）的 doc_id 请求',
          { status: 400, code: 'INVALID_ARGUMENT' },
        );
      }
    }

    const payload: YixinFetchRequest = {
      ...(url ? { url } : {}),
      ...(docId ? { doc_id: docId } : {}),
      ...(source ? { source } : {}),
      ...(input.keyword?.trim() ? { keyword: input.keyword.trim() } : {}),
      ...(input.page !== undefined ? { page: Math.max(1, Math.trunc(input.page)) } : {}),
      ...(input.max_chars !== undefined
        ? { max_chars: Math.min(12000, Math.max(500, Math.trunc(input.max_chars))) }
        : {}),
      ...(input.public_image_url !== undefined ? { public_image_url: input.public_image_url } : {}),
      ...(input.content_type ? { content_type: input.content_type } : {}),
      ...(input.channel?.trim() ? { channel: input.channel.trim() } : {}),
    };

    return this.executeWithAudit(
      'fetch',
      { target: docId ? 'doc_id' : 'url', source: source ?? 'web' },
      context,
      () => this.client.fetchDocument(payload, signal),
    );
  }

  async queryIndustry(
    input: YixinIndustryRequest,
    context?: YixinCallerContext,
    signal?: AbortSignal,
  ): Promise<YixinIndustryResponse> {
    const question = input.question?.trim();
    if (!question) {
      throw new YixinApiError('question 不能为空', { status: 400, code: 'INVALID_ARGUMENT' });
    }
    if (question.length > 500) {
      throw new YixinApiError('question 长度不能超过 500 字符', {
        status: 400,
        code: 'INVALID_ARGUMENT',
      });
    }

    const payload: YixinIndustryRequest = {
      question,
      module: input.module ?? 'auto',
      ...(input.report_period?.trim() ? { report_period: input.report_period.trim() } : {}),
      ...(input.limit !== undefined
        ? { limit: Math.min(1000, Math.max(1, Math.trunc(input.limit))) }
        : {}),
      include_graph: input.include_graph ?? false,
    };

    return this.executeWithAudit('industry', { module: payload.module }, context, () =>
      this.client.queryIndustry(payload, signal),
    );
  }

  private async executeWithAudit<T extends { success?: boolean }>(
    action: string,
    meta: Record<string, unknown>,
    context: YixinCallerContext | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    const start = Date.now();
    try {
      const result = await fn();
      const durationMs = Date.now() - start;
      this.logger.log(
        `yixin.${action} ok=${Boolean(result?.success)} durationMs=${durationMs} actor=${context?.actorUserId ?? '-'} agent=${context?.agentId ?? '-'} meta=${JSON.stringify(meta)}`,
      );
      return result;
    } catch (error) {
      const durationMs = Date.now() - start;
      const code = error instanceof YixinApiError ? error.code : 'UNKNOWN';
      this.logger.warn(
        `yixin.${action} failed code=${code ?? 'UNKNOWN'} durationMs=${durationMs} actor=${context?.actorUserId ?? '-'} agent=${context?.agentId ?? '-'}`,
      );
      throw error;
    }
  }
}
