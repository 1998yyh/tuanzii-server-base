import { setTimeout as delay } from 'node:timers/promises';
import { assertPublicUrl } from '../common/utils/ssrf.util';
import { shanghaiSession, type DailyBar } from './watchlist-return';
import { DailySourcePause, type WatchlistDailyAccess } from './watchlist-daily-access';

type Line = '01/last' | '00/last' | '01/today';
type Payload = Record<string, unknown>;

async function requestLine(
  code: string,
  line: Line,
  signal: AbortSignal,
  access?: WatchlistDailyAccess,
): Promise<Payload> {
  const url = new URL(`https://d.10jqka.com.cn/v6/line/hs_${code}/${line}.js`);
  const get = () =>
    fetch(url, {
      signal,
      redirect: 'error',
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://stockpage.10jqka.com.cn/' },
    });
  const load = async () => {
    await assertPublicUrl(url.href);
    let response = await get();
    if ([502, 503, 504].includes(response.status) && !response.headers.has('retry-after')) {
      await response.body?.cancel();
      await delay(250, undefined, { signal });
      response = await get();
    }
    if (!response.ok) {
      await response.body?.cancel();
      DailySourcePause.check(response);
      throw new Error('同花顺日线请求失败');
    }
    return response;
  };
  const response = await (access ? access.run('ths', load) : load());
  // 只解析与请求代码、复权模式和分片完全相符的 JSONP 外壳，不执行远端脚本。
  const prefix = `quotebridge_v6_line_hs_${code}_${line.replace('/', '_')}(`;
  const text = (await response.text()).trim();
  if (text.length > 65536 || !text.startsWith(prefix) || !text.endsWith(')'))
    throw new Error('同花顺日线响应不匹配');
  return JSON.parse(text.slice(prefix.length, -1)) as Payload;
}

function isoDate(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{8}$/.test(value)) throw new Error('日期格式无效');
  const date = `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6)}`;
  if (new Date(date).toISOString().slice(0, 10) !== date) throw new Error('日期无效');
  return date;
}

function price(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,9}(\.\d{1,2})?$/.test(value) || !(Number(value) > 0))
    throw new Error('日线价格无效');
  return Number(value);
}

function hasVolume(value: unknown) {
  return (
    (typeof value === 'number' || typeof value === 'string') &&
    Number.isFinite(Number(value)) &&
    Number(value) > 0
  );
}

function history(payload: Payload, market: string, today: string, end: string) {
  if (
    payload.marketType !== market ||
    typeof payload.data !== 'string' ||
    isoDate(payload.today) > today
  )
    throw new Error('同花顺历史行情无效');
  const lines = payload.data.split(';');
  if (lines.length !== payload.num) throw new Error('同花顺日线条数不符');
  const bars: DailyBar[] = [];
  let previous = '';
  for (const line of lines) {
    const [day, open, , , close, volume] = line.split(',');
    const date = isoDate(day);
    if (date <= previous || date > today) throw new Error('同花顺日线日期无效');
    previous = date;
    // 历史分片可能含有盘中快照，今天的收盘只能从收盘后的 today 分片读取。
    if (date === today || date > end) continue;
    if (!hasVolume(volume)) throw new Error('同花顺无成交日线');
    bars.push({ date, open: price(open), close: price(close), dayPercent: null });
  }
  return bars;
}

function todayBar(
  payload: Payload,
  code: string,
  market: string,
  today: string,
  now: Date,
): DailyBar {
  const row = payload[`hs_${code}`] as Payload | undefined;
  const clock = new Date(now.getTime() + 8 * 3600000).toISOString().slice(11, 16).replace(':', '');
  if (
    row?.marketType !== market ||
    isoDate(row['1']) !== today ||
    row.open !== 0 ||
    typeof row.dt !== 'string' ||
    !/^\d{2}[0-5]\d$/.test(row.dt) ||
    row.dt < '1500' ||
    row.dt > clock ||
    !hasVolume(row['13'])
  )
    throw new Error('同花顺当日收盘未确认');
  return { date: today, open: price(row['7']), close: price(row['11']), dayPercent: null };
}

// 同花顺在部分股票除息前的现金分红调整值与原两源有差异。
// 仅采纳无需调整的连续区间。00 只校验日期和价格，永不返回或拼入 01。
export async function thsDaily(
  code: string,
  anchor: string,
  end: string,
  now: Date,
  basis: 'watchlist' | 'performance',
  access?: WatchlistDailyAccess,
): Promise<DailyBar[]> {
  if (!/^[06]\d{5}$/.test(code)) throw new Error('股票代码无效');
  const { today, closed } = shanghaiSession(now);
  const market = code.startsWith('6') ? 'HS_stock_sh' : 'HS_stock_sz';
  // 沿用外层四路并发上限，同股串行取数，共享超时。
  const signal = AbortSignal.timeout(5000);
  const load = async (line: '01/last' | '00/last') => {
    const payload = await requestLine(code, line, signal, access);
    if (end === today && closed && isoDate(payload.today) !== today)
      throw new Error('同花顺历史分片尚未更新');
    const bars = history(payload, market, today, end);
    const index = anchor === today ? bars.length : bars.findIndex((bar) => bar.date === anchor);
    // last 只有近期日线，不能用截断窗口内的首条记录替代 B 后首日。
    if (index < 0 || (basis === 'performance' && index === 0))
      throw new Error('同花顺缺少基准日线');
    return bars.slice(basis === 'watchlist' ? index + 1 : index - 1);
  };
  const bars = await load('01/last');
  const raw = await load('00/last');
  if (
    bars.length !== raw.length ||
    bars.some(
      (bar, i) =>
        bar.date !== raw[i].date || bar.open !== raw[i].open || bar.close !== raw[i].close,
    )
  )
    throw new Error('同花顺区间存在复权差异或缺少日线');
  if (end === today && closed) {
    bars.push(
      todayBar(await requestLine(code, '01/today', signal, access), code, market, today, now),
    );
  }
  return bars;
}
