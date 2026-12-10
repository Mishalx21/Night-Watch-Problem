// SHARED, FROZEN after S0. Every valid timestamp is "YYYY-MM-DDTHH:MM:SS+06:00" (Dhaka time).
// Date.parse alone is NOT enough: it accepts 2026-02-30, 2026-02-29 and hour 24.

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\+06:00$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validYMD(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= daysInMonth;
}

/** A well-formed, real calendar timestamp in +06:00. */
export function isTs(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = TS_RE.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  return validYMD(y, mo, d) && h <= 23 && mi <= 59 && s <= 59;
}

/** A real calendar date "YYYY-MM-DD". */
export function isDate(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const m = DATE_RE.exec(v);
  if (!m) return false;
  return validYMD(Number(m[1]), Number(m[2]), Number(m[3]));
}

/** Epoch milliseconds. Only call after isTs(). */
export const tsMs = (ts: string): number => Date.parse(ts);
/** Dhaka calendar date "YYYY-MM-DD" (the characters of the string, never the server's timezone). */
export const dhakaDate = (ts: string): string => ts.slice(0, 10);
/** Dhaka clock hour 0-23. */
export const dhakaHour = (ts: string): number => Number(ts.slice(11, 13));
/** Whole days from date a to date b ("YYYY-MM-DD"), b - a. */
export function daysBetween(a: string, b: string): number {
  const ms = (s: string) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10)));
  return Math.round((ms(b) - ms(a)) / 86_400_000);
}
