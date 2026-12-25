// Months are written YYYY-MM and days YYYY-MM-DD.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const split = (month: string) => month.split('-').map(Number) as [number, number];

export function monthsBetween(from: string, to: string): number {
  const [fy, fm] = split(from);
  const [ty, tm] = split(to);
  return (ty - fy) * 12 + (tm - fm);
}

export function nextMonth(month: string): string {
  const [y, m] = split(month);
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
}

export function lastDay(month: string): number {
  const [y, m] = split(month);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** A bill due on the 31st falls on the last day of a shorter month. */
export function dateIn(month: string, day: number): string {
  return `${month}-${String(Math.min(day, lastDay(month))).padStart(2, '0')}`;
}

export const monthName = (month: string): string => MONTHS[split(month)[1] - 1]!;
export const monthAndYear = (month: string): string => `${monthName(month)} ${month.slice(0, 4)}`;
/** "8 January" */
export const dayAndMonth = (month: string, day: number): string => `${day} ${monthName(month)}`;
export const ordinal = (d: number): string => `${d}${d % 10 === 1 && d !== 11 ? 'st' : d % 10 === 2 && d !== 12 ? 'nd' : d % 10 === 3 && d !== 13 ? 'rd' : 'th'}`;
/** "a, b and c" */
export const listed = (items: string[]): string => (items.length < 2 ? (items[0] ?? '') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);
