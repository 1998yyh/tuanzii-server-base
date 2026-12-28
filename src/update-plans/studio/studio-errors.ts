import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { logContext } from '../../logs/file-logger';

export interface StudioErrorPayload {
  code: string;
  message: string;
  requestId: string;
  retryAfterSeconds?: number;
  revision?: number;
  version?: number;
}

export interface StudioErrorMeta {
  retryAfterSeconds?: number;
  revision?: number;
  version?: number;
}

export class StudioHttpException extends HttpException {
  readonly code: string;
  readonly meta: StudioErrorMeta;

  constructor(status: HttpStatus, code: string, message: string, meta: StudioErrorMeta = {}) {
    super({ code, message, ...meta }, status);
    this.code = code;
    this.meta = meta;
  }
}

function defaultCodeForStatus(status: number): string {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'VALIDATION_ERROR';
    case HttpStatus.UNAUTHORIZED:
      return 'UNAUTHORIZED';
    case HttpStatus.FORBIDDEN:
      return 'FORBIDDEN';
    case HttpStatus.NOT_FOUND:
      return 'NOT_FOUND';
    case HttpStatus.CONFLICT:
      return 'CONFLICT';
    case HttpStatus.UNPROCESSABLE_ENTITY:
      return 'UNPROCESSABLE_ENTITY';
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'RATE_LIMITED';
    case HttpStatus.BAD_GATEWAY:
      return 'UPSTREAM_ERROR';
    case HttpStatus.SERVICE_UNAVAILABLE:
      return 'SERVICE_UNAVAILABLE';
    case HttpStatus.GATEWAY_TIMEOUT:
      return 'UPSTREAM_TIMEOUT';
    default:
      return 'INTERNAL_ERROR';
  }
}

/**
 * 局部异常过滤器：仅用于更新计划工作区及内部轮次接口，
 * 保证错误体严格符合 OpenAPI Error 契约，不影响既有接口格式。
 */
@Catch()
export class UpdatePlanStudioExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(UpdatePlanStudioExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const request = ctx.getRequest<Request>();
    const response = ctx.getResponse<Response>();

    const store = logContext.getStore();
    const headerReqId = request.header('x-request-id');
    const requestId =
      store?.requestId ||
      (typeof headerReqId === 'string' && headerReqId.trim() ? headerReqId.trim() : '') ||
      randomUUID();

    if (exception instanceof StudioHttpException) {
      const status = exception.getStatus();
      const payload: StudioErrorPayload = {
        code: exception.code,
        message: exception.message.slice(0, 500),
        requestId,
        ...(exception.meta.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: exception.meta.retryAfterSeconds }
          : {}),
        ...(exception.meta.revision !== undefined ? { revision: exception.meta.revision } : {}),
        ...(exception.meta.version !== undefined ? { version: exception.meta.version } : {}),
      };
      response.status(status).json(payload);
      return;
    }

    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const body = exception.getResponse();
      let message = exception.message || '请求失败';
      let code = defaultCodeForStatus(status);
      let extra: StudioErrorMeta = {};

      if (typeof body === 'string') {
        message = body;
      } else if (body && typeof body === 'object') {
        const obj = body as Record<string, unknown>;
        if (typeof obj.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(obj.code)) {
          code = obj.code;
        }
        if (Array.isArray(obj.message)) {
          message = obj.message.map(String).join('；');
        } else if (typeof obj.message === 'string' && obj.message.trim()) {
          message = obj.message;
        }
        if (typeof obj.retryAfterSeconds === 'number') {
          extra = { ...extra, retryAfterSeconds: obj.retryAfterSeconds };
        }
        if (typeof obj.revision === 'number') {
          extra = { ...extra, revision: obj.revision };
        }
        if (typeof obj.version === 'number') {
          extra = { ...extra, version: obj.version };
        }
      }

      const payload: StudioErrorPayload = {
        code,
        message: message.slice(0, 500),
        requestId,
        ...extra,
      };
      response.status(status).json(payload);
      return;
    }

    // 数据库或上游异常的 message 可能含令牌、原话或草稿，日志仅保留分类与请求号。
    this.logger.error({
      event: 'update_plan.workspace_failed',
      requestId,
      errorType: exception instanceof Error ? exception.name : 'unknown',
    });
    const payload: StudioErrorPayload = {
      code: 'INTERNAL_ERROR',
      message: '服务暂时不可用，请稍后重试',
      requestId,
    };
    response.status(HttpStatus.INTERNAL_SERVER_ERROR).json(payload);
  }
}
