import { Injectable } from '@nestjs/common';

export interface GitHubRestResponse<T> {
  status: number;
  data: T | null;
  etag: string | null;
  hasNextPage: boolean;
  retryAfterSeconds: number | null;
  isRateLimited: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  networkError?: boolean;
}

export interface GitHubUserDto {
  login: string;
  id: number;
}

export interface GitHubRepoDto {
  id: number;
  full_name: string;
  private?: boolean;
  visibility?: string;
  has_issues?: boolean;
  archived?: boolean;
  disabled?: boolean;
  permissions?: {
    admin?: boolean;
    push?: boolean;
    pull?: boolean;
  };
}

export interface GitHubLabelDto {
  name: string;
  color?: string;
}

export interface GitHubIssueDto {
  id: number;
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  html_url: string;
  repository_url?: string;
  updated_at: string;
  created_at: string;
  labels: Array<{ name: string } | string>;
  user?: { login?: string } | null;
  pull_request?: unknown;
}

export interface GitHubSearchIssuesDto {
  total_count: number;
  incomplete_results: boolean;
  items: GitHubIssueDto[];
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_VERSION = '2026-03-10';
const READ_TIMEOUT_MS = 10_000;
const WRITE_TIMEOUT_MS = 15_000;

@Injectable()
export class GitHubRestClient {
  private readonly fetchImpl: FetchLike;

  constructor(fetchImpl?: FetchLike) {
    this.fetchImpl = fetchImpl ?? ((url, init) => fetch(url, init));
  }

  async verifyViewer(token: string): Promise<GitHubRestResponse<GitHubUserDto>> {
    return this.request<GitHubUserDto>(token, '/user', {
      method: 'GET',
      timeoutMs: READ_TIMEOUT_MS,
    });
  }

  async listViewerRepositories(
    token: string,
    page: number,
  ): Promise<GitHubRestResponse<GitHubRepoDto[]>> {
    const qs = new URLSearchParams({
      sort: 'updated',
      direction: 'desc',
      per_page: '100',
      page: String(page),
    });
    return this.request<GitHubRepoDto[]>(token, `/user/repos?${qs.toString()}`, {
      method: 'GET',
      timeoutMs: READ_TIMEOUT_MS,
    });
  }

  async getRepository(
    token: string,
    owner: string,
    repo: string,
  ): Promise<GitHubRestResponse<GitHubRepoDto>> {
    return this.request<GitHubRepoDto>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      { method: 'GET', timeoutMs: READ_TIMEOUT_MS },
    );
  }

  async listLabels(
    token: string,
    owner: string,
    repo: string,
    page: number,
    perPage = 100,
  ): Promise<GitHubRestResponse<GitHubLabelDto[]>> {
    const qs = new URLSearchParams({
      per_page: String(perPage),
      page: String(page),
    });
    return this.request<GitHubLabelDto[]>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/labels?${qs.toString()}`,
      { method: 'GET', timeoutMs: READ_TIMEOUT_MS },
    );
  }

  async getLabel(
    token: string,
    owner: string,
    repo: string,
    name: string,
  ): Promise<GitHubRestResponse<GitHubLabelDto>> {
    return this.request<GitHubLabelDto>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/labels/${encodeURIComponent(name)}`,
      { method: 'GET', timeoutMs: READ_TIMEOUT_MS },
    );
  }

  async getIssue(
    token: string,
    owner: string,
    repo: string,
    issueNumber: number,
    etag?: string | null,
  ): Promise<GitHubRestResponse<GitHubIssueDto>> {
    const headers: Record<string, string> = {};
    if (etag) {
      headers['If-None-Match'] = etag;
    }
    return this.request<GitHubIssueDto>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues/${issueNumber}`,
      { method: 'GET', headers, timeoutMs: READ_TIMEOUT_MS },
    );
  }

  async listRecentIssues(
    token: string,
    owner: string,
    repo: string,
    page: number,
    perPage = 20,
  ): Promise<GitHubRestResponse<GitHubIssueDto[]>> {
    const qs = new URLSearchParams({
      state: 'all',
      sort: 'updated',
      direction: 'desc',
      per_page: String(perPage),
      page: String(page),
    });
    return this.request<GitHubIssueDto[]>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues?${qs.toString()}`,
      { method: 'GET', timeoutMs: READ_TIMEOUT_MS },
    );
  }

  async searchIssuesByTitle(
    token: string,
    owner: string,
    repo: string,
    keyword: string,
    page: number,
    perPage = 20,
  ): Promise<GitHubRestResponse<GitHubSearchIssuesDto>> {
    const sanitized = keyword.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim();
    const q = sanitized
      ? `repo:${owner}/${repo} is:issue in:title "${sanitized}"`
      : `repo:${owner}/${repo} is:issue`;
    const qs = new URLSearchParams({
      q,
      sort: 'updated',
      order: 'desc',
      per_page: String(perPage),
      page: String(page),
    });
    return this.request<GitHubSearchIssuesDto>(token, `/search/issues?${qs.toString()}`, {
      method: 'GET',
      timeoutMs: READ_TIMEOUT_MS,
    });
  }

  /**
   * 创建 Issue（写操作严禁任何自动重试）。
   */
  async createIssue(
    token: string,
    owner: string,
    repo: string,
    payload: { title: string; body: string; labels?: string[] },
  ): Promise<GitHubRestResponse<GitHubIssueDto>> {
    return this.request<GitHubIssueDto>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
        headers: { 'Content-Type': 'application/json' },
        timeoutMs: WRITE_TIMEOUT_MS,
      },
    );
  }

  private async request<T>(
    token: string,
    path: string,
    options: {
      method: 'GET' | 'POST';
      body?: string;
      headers?: Record<string, string>;
      timeoutMs: number;
    },
  ): Promise<GitHubRestResponse<T>> {
    const url = `${GITHUB_API_BASE}${path}`;
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': GITHUB_API_VERSION,
      'User-Agent': 'tuanzi-server-base',
      ...(options.headers ?? {}),
    };

    try {
      const response = await this.fetchImpl(url, {
        method: options.method,
        headers,
        body: options.body,
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs),
      });

      const status = response.status;
      const etag = response.headers?.get?.('etag') ?? null;
      const linkHeader = response.headers?.get?.('link') ?? '';
      const hasNextPage = /rel="next"/i.test(linkHeader);
      const retryAfterSeconds = this.parseRetryAfter(response);
      const remaining = response.headers?.get?.('x-ratelimit-remaining');
      const limitedByHeaders =
        status === 429 || (status === 403 && (remaining === '0' || retryAfterSeconds !== null));

      if (status === 304) {
        return {
          status,
          data: null,
          etag,
          hasNextPage: false,
          retryAfterSeconds: null,
          isRateLimited: false,
          errorCode: null,
          errorMessage: null,
        };
      }

      if (status >= 200 && status < 300) {
        let parsed: T | null = null;
        try {
          parsed = (await response.json()) as T;
        } catch {
          return {
            status,
            data: null,
            etag,
            hasNextPage: false,
            retryAfterSeconds: null,
            isRateLimited: false,
            errorCode: 'UPSTREAM_INVALID_JSON',
            errorMessage: 'GitHub 返回内容无法解析',
          };
        }
        return {
          status,
          data: parsed,
          etag,
          hasNextPage,
          retryAfterSeconds: null,
          isRateLimited: false,
          errorCode: null,
          errorMessage: null,
        };
      }

      // 仅读取安全摘要错误文案，绝不记录或原样暴露 token / headers
      let rawMsg = '';
      try {
        const body = (await response.json()) as { message?: unknown } | null;
        if (body && typeof body.message === 'string') {
          rawMsg = body.message.slice(0, 200);
        }
      } catch {
        rawMsg = '';
      }

      const isRateLimited =
        limitedByHeaders || (status === 403 && /(?:secondary )?rate limit/i.test(rawMsg));
      return {
        status,
        data: null,
        etag,
        hasNextPage: false,
        retryAfterSeconds,
        isRateLimited,
        errorCode: this.mapStatusErrorCode(status, isRateLimited, rawMsg),
        errorMessage: null,
      };
    } catch {
      return {
        status: 0,
        data: null,
        etag: null,
        hasNextPage: false,
        retryAfterSeconds: null,
        isRateLimited: false,
        errorCode: 'UPSTREAM_TIMEOUT',
        errorMessage: '连接 GitHub 超时或网络中断',
        networkError: true,
      };
    }
  }

  private parseRetryAfter(response: Response): number | null {
    const retryAfter = response.headers?.get?.('retry-after');
    if (retryAfter) {
      const num = Number(retryAfter);
      if (Number.isFinite(num) && num >= 0) {
        return Math.ceil(num);
      }
    }
    const reset = response.headers?.get?.('x-ratelimit-reset');
    const remaining = response.headers?.get?.('x-ratelimit-remaining');
    if (remaining === '0' && reset) {
      const resetSec = Number(reset);
      if (Number.isFinite(resetSec)) {
        const wait = Math.ceil(resetSec - Date.now() / 1000);
        return wait > 0 ? wait : 0;
      }
    }
    return null;
  }

  private mapStatusErrorCode(status: number, isRateLimited: boolean, message: string): string {
    if (isRateLimited) return 'RATE_LIMITED';
    if (status === 401) return 'GITHUB_TOKEN_INVALID';
    if (status === 403) {
      if (/issues are disabled/i.test(message)) return 'GITHUB_ISSUES_DISABLED';
      return 'GITHUB_FORBIDDEN';
    }
    if (status === 404 || status === 410) return 'GITHUB_NOT_FOUND';
    if (status === 422) return 'GITHUB_VALIDATION_FAILED';
    if (status >= 500) return 'UPSTREAM_ERROR';
    return 'GITHUB_ERROR';
  }
}
