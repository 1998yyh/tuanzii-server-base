import type { QuoteSource } from './watchlist-return';

/** 各日线源单独退避，分时接口继续使用自身的限流状态。 */
export class DailySourcePause extends Error {
  constructor(readonly until: number) {
    super('日线接口暂停请求');
  }

  static check(response: Response) {
    const { status } = response;
    if (status !== 403 && status !== 429) return;
    const now = Date.now();
    const retry = response.headers?.get('retry-after') ?? '';
    const requested = /^\d+$/.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
    const minimum = now + (status === 403 ? 6 * 3600000 : 60000);
    throw new DailySourcePause(Number.isFinite(requested) ? Math.max(requested, minimum) : minimum);
  }
}

export class WatchlistDailyAccess {
  private readonly failures = new Map<QuoteSource, { count: number; until: number }>();

  async run<T>(source: QuoteSource, load: () => Promise<T>): Promise<T> {
    const state = this.failures.get(source);
    if (state && state.until > Date.now()) throw new DailySourcePause(state.until);
    try {
      const value = await load();
      // 并发成功不能撤销另一请求刚获得的限流指令。
      if ((this.failures.get(source)?.until ?? 0) <= Date.now()) this.failures.delete(source);
      return value;
    } catch (error) {
      const previous = this.failures.get(source);
      const count = Math.min((previous?.count ?? 0) + 1, 7);
      // 网络中断或网关错误连续三次，暂停 1、2、4、8、16 分钟。
      const until =
        error instanceof DailySourcePause
          ? error.until
          : count >= 3
            ? Date.now() + 60000 * 2 ** (count - 3)
            : 0;
      this.failures.set(source, { count, until: Math.max(previous?.until ?? 0, until) });
      throw error;
    }
  }
}
