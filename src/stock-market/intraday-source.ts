import { assertPublicUrl } from '../common/utils/ssrf.util';

export interface IntradayPoint {
  /** 上海时间。上游用分钟结束时刻标记尚未结束的一分钟。 */
  time: string;
  price: number;
  average: number | null;
  volume: number;
}

export interface IntradayQuote {
  source: 'eastmoney-trends';
  date: string;
  asOf: string | null;
  fetchedAt: string;
  prevClose: number;
  open: number | null;
  high: number | null;
  low: number | null;
  price: number;
  change: number;
  changePercent: number;
  points: IntradayPoint[];
}

export class IntradaySourceError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter: string | null,
  ) {
    super(`分时行情源返回 ${status}`);
  }
}

function numberField(raw: unknown): number {
  if (typeof raw === 'number' || (typeof raw === 'string' && /^\d+(?:\.\d+)?$/.test(raw))) {
    const value = Number(raw);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  throw new Error('分时行情数值无效');
}

const shanghaiDate = (milliseconds: number) =>
  new Date(milliseconds + 8 * 3_600_000).toISOString().slice(0, 10);

export function parseIntraday(code: string, payload: unknown, now: number): IntradayQuote {
  const result = payload as { rc?: number; data?: Record<string, unknown> } | null;
  const data = result?.data;
  const rows = data?.trends;
  if (
    result?.rc !== 0 ||
    data?.code !== code ||
    data.market !== (code.startsWith('6') ? 1 : 0) ||
    !Array.isArray(rows) ||
    !rows.length ||
    rows.length > 242
  ) {
    throw new Error('分时行情缺失或股票不匹配');
  }
  const prevClose = numberField(data.preClose);
  if (!prevClose) throw new Error('昨收价无效');
  const points: IntradayPoint[] = [];
  let date = '';
  let open: number | null = null;
  let high: number | null = null;
  let low: number | null = null;
  for (const line of rows) {
    if (typeof line !== 'string') throw new Error('分时行格式无效');
    const [timestamp, first, last, max, min, size, , average] = line.split(',');
    const day = timestamp.slice(0, 10);
    const time = timestamp.slice(11);
    if (
      !/^\d{4}-\d{2}-\d{2} (?:09|10|11|13|14|15):[0-5]\d$/.test(timestamp) ||
      time < '09:30' ||
      (time > '11:30' && time < '13:00') ||
      time > '15:00' ||
      (date && date !== day) ||
      time <= (points.at(-1)?.time ?? '')
    ) {
      throw new Error('分时行情时间无效或顺序异常');
    }
    date = day;
    const price = numberField(last);
    const volume = numberField(size);
    if (!price || !Number.isSafeInteger(volume)) throw new Error('分时价格或成交量无效');
    // 无成交时上游可能以 0 填充开高低，不能用它们计算今开和日内低点。
    if (volume > 0) {
      const start = numberField(first);
      const top = numberField(max);
      const bottom = numberField(min);
      if (!bottom || bottom > price || top < price || (start && (start < bottom || start > top))) {
        throw new Error('分时高低价无效');
      }
      if (open === null && high === null && start) open = start;
      high = Math.max(high ?? top, top);
      low = Math.min(low ?? bottom, bottom);
    }
    const mean = average === '-' || !average ? null : numberField(average) || null;
    points.push({ time, price, average: mean, volume });
  }
  if (date > shanghaiDate(now) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Error('分时行情交易日无效');
  }
  const epoch = Number(data.time) * 1000;
  const asOf =
    epoch > 0 && epoch <= now + 5_000 && shanghaiDate(epoch) === date
      ? new Date(epoch).toISOString()
      : null;
  const price = points.at(-1)!.price;
  const change = Math.round(price * 100) - Math.round(prevClose * 100);
  return {
    source: 'eastmoney-trends',
    date,
    asOf,
    fetchedAt: new Date(now).toISOString(),
    prevClose,
    open,
    high,
    low,
    price,
    change: change / 100,
    changePercent: Math.round((change / prevClose) * 100) / 100,
    points,
  };
}

/** 单次请求同时得到昨收、最新价、分时量和上游均价，避免并行调用报价接口。 */
export async function fetchIntraday(code: string): Promise<IntradayQuote> {
  const url = new URL('https://push2his.eastmoney.com/api/qt/stock/trends2/get');
  url.search = new URLSearchParams({
    secid: `${code.startsWith('6') ? 1 : 0}.${code}`,
    fields1: 'f1,f2,f3,f4,f5,f6,f7,f8,f9,f10,f11,f12,f13',
    fields2: 'f51,f52,f53,f54,f55,f56,f57,f58',
    ndays: '1',
    iscr: '0',
  }).toString();
  const controller = new AbortController();
  const read = async () => {
    await assertPublicUrl(url.href);
    controller.signal.throwIfAborted();
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'error',
      headers: { 'user-agent': 'tuanzi-stock-market/1.0' },
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new IntradaySourceError(response.status, response.headers.get('retry-after'));
    }
    const body: unknown = await response.json();
    return parseIntraday(code, body, Date.now());
  };
  let timer: NodeJS.Timeout;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('分时行情请求超时'));
    }, 5000);
  });
  try {
    return await Promise.race([read(), deadline]);
  } finally {
    clearTimeout(timer!);
  }
}
