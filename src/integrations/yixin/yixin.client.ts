import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  YixinApiError,
  YixinFetchRequest,
  YixinFetchResponse,
  YixinFinDbRequest,
  YixinFinDbResponse,
  YixinIndustryRequest,
  YixinIndustryResponse,
  YixinSearchRequest,
  YixinSearchResponse,
} from './yixin.types';

export const YIXIN_CLIENT_OPTIONS = Symbol('YIXIN_CLIENT_OPTIONS');

export const DEFAULT_YIXIN_BASE_URL = 'https://openapi.billionsintelligence.com/api';
export const DEFAULT_YIXIN_TIMEOUT_MS = 140_000;

export type YixinFetchFn = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface YixinClientOptions {
  apiKey?: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchFn?: YixinFetchFn;
}

/**
 * Yixin OpenAPI 底层 HTTP 客户端：
 * - 统一管理 X-API-KEY 鉴权与超时控制（默认 140s，满足 fin_db / 深度检索建议的 120s+）；
 * - 严禁向日志或错误消息输出 API Key；
 * - 兼容 fin_db 响应 JSON 前可能出现空白字符的网关特性。
 */
@Injectable()
export class YixinClient {
  private readonly logger = new Logger(YixinClient.name);
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchFn: YixinFetchFn;

  constructor(
    @Optional() config?: ConfigService,
    @Optional() @Inject(YIXIN_CLIENT_OPTIONS) opts?: YixinClientOptions,
  ) {
    this.apiKey = (
      opts?.apiKey ??
      config?.get<string>('YIXIN_API_KEY') ??
      process.env.YIXIN_API_KEY ??
      ''
    ).trim();

    const rawBaseUrl = (
      opts?.baseUrl ??
      config?.get<string>('YIXIN_BASE_URL') ??
      process.env.YIXIN_BASE_URL ??
      DEFAULT_YIXIN_BASE_URL
    ).trim();
    this.baseUrl = rawBaseUrl.replace(/\/+$/, '');

    const rawTimeout =
      opts?.timeoutMs ??
      Number(
        config?.get<string>('YIXIN_TIMEOUT_MS') ??
          process.env.YIXIN_TIMEOUT_MS ??
          DEFAULT_YIXIN_TIMEOUT_MS,
      );
    this.defaultTimeoutMs =
      Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_YIXIN_TIMEOUT_MS;

    this.fetchFn = opts?.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  }

  isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  async search(req: YixinSearchRequest, signal?: AbortSignal): Promise<YixinSearchResponse> {
    // 检索接口支持服务端 timeout（1-120s），客户端 HTTP 超时需大于服务端等待时间
    const requestedMs = req.timeout ? (req.timeout + 15) * 1000 : this.defaultTimeoutMs;
    const timeoutMs = Math.max(this.defaultTimeoutMs, requestedMs);
    return this.post<YixinSearchRequest, YixinSearchResponse>('/v2/search', req, {
      timeoutMs,
      signal,
    });
  }

  async queryFinDb(req: YixinFinDbRequest, signal?: AbortSignal): Promise<YixinFinDbResponse> {
    return this.post<YixinFinDbRequest, YixinFinDbResponse>('/v1/fin_db', req, {
      timeoutMs: this.defaultTimeoutMs,
      signal,
    });
  }

  async fetchDocument(req: YixinFetchRequest, signal?: AbortSignal): Promise<YixinFetchResponse> {
    return this.post<YixinFetchRequest, YixinFetchResponse>('/v2/fetch', req, {
      timeoutMs: this.defaultTimeoutMs,
      signal,
    });
  }

  async queryIndustry(
    req: YixinIndustryRequest,
    signal?: AbortSignal,
  ): Promise<YixinIndustryResponse> {
    return this.post<YixinIndustryRequest, YixinIndustryResponse>(
      '/v2/ominigraphsearch/query',
      req,
      {
        timeoutMs: this.defaultTimeoutMs,
        signal,
      },
    );
  }

  private async post<TReq, TRes>(
    path: string,
    payload: TReq,
    options: { timeoutMs: number; signal?: AbortSignal },
  ): Promise<TRes> {
    if (!this.apiKey) {
      throw new YixinApiError('Yixin API Key 未配置，请在服务端设置 YIXIN_API_KEY', {
        status: 503,
        code: 'YIXIN_NOT_CONFIGURED',
      });
    }

    const url = `${this.baseUrl}${path.startsWith('/') ? path : `/${path}`}`;
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs);
    const combinedSignal = options.signal
      ? AbortSignal.any([timeoutSignal, options.signal])
      : timeoutSignal;

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-API-KEY': this.apiKey,
        },
        body: JSON.stringify(payload),
        signal: combinedSignal,
      });
    } catch (error) {
      const isTimeout =
        timeoutSignal.aborted ||
        (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'));
      if (isTimeout) {
        if (options.signal?.aborted && !timeoutSignal.aborted) {
          throw new YixinApiError('Yixin 请求已取消', {
            status: 499,
            code: 'YIXIN_ABORTED',
          });
        }
        throw new YixinApiError(`Yixin 接口请求超时（${Math.round(options.timeoutMs / 1000)}s）`, {
          status: 504,
          code: 'YIXIN_TIMEOUT',
          retryable: true,
          isTimeout: true,
        });
      }
      this.logger.warn(
        `Yixin 网络请求异常 path=${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
      throw new YixinApiError('Yixin 服务暂时不可达，请稍后重试', {
        status: 502,
        code: 'YIXIN_NETWORK_ERROR',
        retryable: true,
      });
    }

    const rawText = await response.text();
    const trimmed = rawText.trim();
    let parsed: Record<string, unknown> | null = null;
    if (trimmed) {
      try {
        parsed = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
    }

    if (!response.ok) {
      throw this.buildHttpError(response.status, path, parsed);
    }

    if (!parsed) {
      throw new YixinApiError('Yixin 返回了无法解析的响应内容', {
        status: 502,
        code: 'YIXIN_INVALID_JSON',
      });
    }

    return parsed as unknown as TRes;
  }

  private buildHttpError(
    status: number,
    path: string,
    body: Record<string, unknown> | null,
  ): YixinApiError {
    const upstreamMsg =
      (typeof body?.error === 'string' && body.error) ||
      (typeof body?.message === 'string' && body.message) ||
      (typeof body?.detail === 'string' && body.detail) ||
      '';
    const upstreamCode = typeof body?.code === 'string' ? body.code : undefined;

    this.logger.warn(
      `Yixin 上游返回非 2xx status=${status} path=${path}${upstreamCode ? ` code=${upstreamCode}` : ''}`,
    );

    switch (status) {
      case 401:
        return new YixinApiError('Yixin API Key 无效或未通过认证', {
          status,
          code: upstreamCode ?? 'YIXIN_UNAUTHORIZED',
        });
      case 403:
        return new YixinApiError(
          upstreamMsg || '当前 Yixin API Key 无权访问该接口或来源（可能需要开通权限/白名单）',
          {
            status,
            code: upstreamCode ?? 'YIXIN_FORBIDDEN',
          },
        );
      case 429:
        return new YixinApiError(upstreamMsg || 'Yixin 调用频率或配额超限，请稍后重试', {
          status,
          code: upstreamCode ?? 'YIXIN_RATE_LIMITED',
          retryable: true,
        });
      case 504:
        return new YixinApiError(
          upstreamMsg || 'Yixin 网关等待上游查询超时，请简化问题或稍后重试',
          {
            status,
            code: upstreamCode ?? 'YIXIN_GATEWAY_TIMEOUT',
            retryable: true,
            isTimeout: true,
          },
        );
      default:
        return new YixinApiError(upstreamMsg || `Yixin 接口请求失败（HTTP ${status}）`, {
          status,
          code: upstreamCode ?? `YIXIN_HTTP_${status}`,
          retryable: status >= 500,
        });
    }
  }
}
