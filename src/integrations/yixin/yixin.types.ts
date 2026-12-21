export const YIXIN_SEARCH_SOURCES = [
  'web',
  'announcement',
  'report',
  'expert',
  'rumour',
  'academic',
  'image',
  'video',
  'twitter',
  'weibo',
  'zhihu',
  'wechat_mp',
  'reddit',
  'threads',
  'telegram',
  'instagram',
  'pipixia',
  'lemon8',
] as const;

export type YixinSearchSource = (typeof YIXIN_SEARCH_SOURCES)[number];

export const YIXIN_SEARCH_MODES = ['fast', 'advanced', 'expert'] as const;
export type YixinSearchMode = (typeof YIXIN_SEARCH_MODES)[number];

export const YIXIN_FIN_DB_DATA_SOURCES = [
  'auto',
  'A股财务行情数据库',
  '海外财务行情数据库',
  '宏观行业数据库',
] as const;
export type YixinFinDbDataSource = (typeof YIXIN_FIN_DB_DATA_SOURCES)[number];

export const YIXIN_FIN_DB_MODES = ['fast', 'deep'] as const;
export type YixinFinDbMode = (typeof YIXIN_FIN_DB_MODES)[number];

export const YIXIN_FETCH_SOURCES = [
  'announcement',
  'report',
  'meeting',
  'expert',
  'twitter',
  'weibo',
  'zhihu',
  'wechat_mp',
  'reddit',
  'threads',
  'telegram',
  'instagram',
  'pipixia',
  'lemon8',
] as const;
export type YixinFetchSource = (typeof YIXIN_FETCH_SOURCES)[number];

export const YIXIN_SOCIAL_FETCH_SOURCES = new Set<string>([
  'twitter',
  'weibo',
  'zhihu',
  'wechat_mp',
  'reddit',
  'threads',
  'telegram',
  'instagram',
  'pipixia',
  'lemon8',
]);

export const YIXIN_INDUSTRY_MODULES = ['auto', 'supply', 'capacity', 'operation'] as const;
export type YixinIndustryModule = (typeof YIXIN_INDUSTRY_MODULES)[number];

export interface YixinCallerContext {
  actorUserId?: string;
  agentId?: string;
  runId?: string;
}

export interface YixinSearchRequest {
  query: string;
  source?: YixinSearchSource;
  search_mode?: YixinSearchMode;
  count?: number;
  timeout?: number;
  time_range?: string;
  content_type?: 'article' | 'answer';
  channel?: string;
  published_after?: string;
  published_before?: string;
}

export interface YixinSearchContentExtra {
  doc_id?: string;
  institution?: string;
  published_at?: string | null;
  date_precision?: 'minute' | 'day' | 'month' | 'year' | null;
  company_name?: string;
  company_abbr?: string;
  exchange?: string;
  announcement_type?: string;
  announcement_no?: string;
  [key: string]: unknown;
}

export interface YixinSearchContentItem {
  title?: string;
  link?: string;
  snippet?: string;
  date?: string;
  extra?: YixinSearchContentExtra;
}

export interface YixinSearchResultItem {
  query?: string;
  status?: string;
  source?: string;
  content?: YixinSearchContentItem[];
}

export interface YixinSearchResponse {
  success: boolean;
  result?: YixinSearchResultItem[];
  error?: string;
}

export interface YixinFinDbRequest {
  query: string;
  data_sources?: YixinFinDbDataSource | YixinFinDbDataSource[] | string;
  mode?: YixinFinDbMode;
}

export interface YixinFinDbResultItem {
  query?: string;
  content?: string;
  status?: string;
  source?: string;
  metric_caliber?: Record<string, unknown>;
}

export interface YixinFinDbResponse {
  success: boolean;
  result?: YixinFinDbResultItem[];
  error?: string;
  desc?: string;
  result_state?: string;
  failure_code?: string;
  retryable?: boolean;
}

export interface YixinFetchRequest {
  url?: string;
  doc_id?: string;
  source?: YixinFetchSource;
  keyword?: string;
  page?: number;
  max_chars?: number;
  public_image_url?: boolean;
  content_type?: 'article' | 'answer';
  channel?: string;
}

export interface YixinFetchResponse {
  success: boolean;
  type?: 'web' | 'document';
  id?: string;
  doc_id?: string;
  source?: string;
  source_id?: string;
  title?: string;
  content?: string;
  pages?: number[];
  total_pages?: number;
  total_chars?: number;
  truncated?: boolean;
  error?: string | null;
  code?: string | null;
  reason?: string | null;
}

export interface YixinIndustryRequest {
  question: string;
  module?: YixinIndustryModule;
  report_period?: string;
  limit?: number;
  include_graph?: boolean;
}

export interface YixinIndustryStatementView {
  language?: 'ngql';
  space?: string | null;
  statement?: string | null;
  source?: string | null;
}

export interface YixinIndustryEntityView {
  mention?: string;
  kind?: string;
  vid?: string;
  name?: string;
  stock_code?: string | null;
  source?: string;
}

export interface YixinIndustryCandidate {
  vid?: string;
  name?: string;
  stock_code?: string | null;
}

export interface YixinIndustryData {
  request_id?: string;
  module?: 'supply' | 'capacity' | 'operation';
  status?: 'ok' | 'clarification_needed' | 'unsupported' | 'rejected' | 'failed';
  message?: string | null;
  query?: YixinIndustryStatementView;
  executed?: boolean;
  columns?: string[];
  column_sources?: Record<string, string[]>;
  rows?: unknown[][];
  truncated?: boolean;
  graph?: Record<string, unknown> | null;
  entities?: YixinIndustryEntityView[];
  candidates?: Record<string, YixinIndustryCandidate[]>;
  periods?: string[];
  assumptions?: string[];
  caveats?: string[];
  degraded?: string[];
  timing_ms?: Record<string, number>;
}

export interface YixinIndustryResponse {
  success: boolean;
  code: number;
  message: string;
  data?: YixinIndustryData | null;
}

export class YixinApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly retryable?: boolean;
  readonly isTimeout?: boolean;

  constructor(
    message: string,
    options?: {
      status?: number;
      code?: string;
      retryable?: boolean;
      isTimeout?: boolean;
    },
  ) {
    super(message);
    this.name = 'YixinApiError';
    this.status = options?.status;
    this.code = options?.code;
    this.retryable = options?.retryable;
    this.isTimeout = options?.isTimeout;
  }
}
