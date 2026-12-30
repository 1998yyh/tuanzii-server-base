import { shanghaiSession } from './watchlist-return';

// 与循势分时交易日历一致，年度休市公告链接见实现说明。调休周末不开市。
const closures = [
  ['2026-01-01', '2026-01-03'],
  ['2026-02-15', '2026-02-23'],
  ['2026-04-04', '2026-04-06'],
  ['2026-05-01', '2026-05-05'],
  ['2026-06-19', '2026-06-21'],
  ['2026-09-25', '2026-09-27'],
  ['2026-10-01', '2026-10-07'],
  ['2027-01-01', '2027-01-03'],
  ['2027-02-05', '2027-02-13'],
  ['2027-04-03', '2027-04-05'],
  ['2027-05-01', '2027-05-05'],
  ['2027-06-09', '2027-06-09'],
  ['2027-09-15', '2027-09-15'],
  ['2027-10-01', '2027-10-07'],
] as const;

export function calendarKnown(day: string) {
  return day >= '2026-01-01' && day <= '2027-12-31';
}

export function tradingDay(day: string) {
  const weekday = new Date(day + 'T00:00:00Z').getUTCDay();
  return weekday > 0 && weekday < 6 && !closures.some(([from, to]) => from <= day && day <= to);
}

export function adjacentSession(day: string, direction: 1 | -1 = 1) {
  const cursor = new Date(day + 'T00:00:00Z');
  let next: string;
  do {
    cursor.setUTCDate(cursor.getUTCDate() + direction);
    next = cursor.toISOString().slice(0, 10);
  } while (!tradingDay(next));
  return next;
}

export function lastClose(now: Date) {
  const { today, closed } = shanghaiSession(now);
  return closed && tradingDay(today) ? today : adjacentSession(today, -1);
}
