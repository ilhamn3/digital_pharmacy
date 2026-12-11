import Decimal from 'decimal.js';

/**
 * Date and number helpers for the reports dashboard.
 *
 * Business dates are Colombo calendar dates in `YYYY-MM-DD` form. They are
 * handled as plain UTC calendar dates here so the browser's own time zone
 * never shifts a day.
 */

export const COLOMBO_TZ = 'Asia/Colombo';

/** Longest range the report API accepts, in months (the range must be shorter). */
export const MAX_RANGE_MONTHS = 24;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's business date in Colombo, e.g. `2026-12-07`. */
export function colomboToday(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: COLOMBO_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(now);
}

export function isIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

function toUtc(date: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function fromUtc(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return fromUtc(d);
}

/** Inclusive number of days from `from` to `to`. */
export function dayCount(from: string, to: string): number {
  return Math.round((toUtc(to).getTime() - toUtc(from).getTime()) / 86_400_000) + 1;
}

export function monthStart(date: string): string {
  return `${date.slice(0, 7)}-01`;
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/** `YYYY-MM` of the month before the given `YYYY-MM`. */
export function previousMonth(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return fromUtc(d).slice(0, 7);
}

export interface DateRange {
  from: string;
  to: string;
}

/**
 * The period a KPI is compared against:
 * - a single day is compared with the day before;
 * - a month-to-date range is compared with the same days of last month;
 * - anything else is compared with the same number of days just before it.
 */
export function comparisonRange(range: DateRange): DateRange {
  const { from, to } = range;
  if (from === to) {
    const prev = addDays(from, -1);
    return { from: prev, to: prev };
  }
  if (from === monthStart(from) && from.slice(0, 7) === to.slice(0, 7)) {
    const [y, m] = from.split('-').map(Number);
    const prevMonthIndex = m - 2;
    const prevStart = new Date(Date.UTC(y, prevMonthIndex, 1));
    const lastDay = Math.min(Number(to.slice(8, 10)), daysInMonth(prevStart.getUTCFullYear(), prevStart.getUTCMonth()));
    const prevEnd = new Date(Date.UTC(prevStart.getUTCFullYear(), prevStart.getUTCMonth(), lastDay));
    return { from: fromUtc(prevStart), to: fromUtc(prevEnd) };
  }
  const days = dayCount(from, to);
  return { from: addDays(from, -days), to: addDays(from, -1) };
}

/**
 * Checks a custom range the same way the API does, so the page can explain
 * the problem instead of sending a request that will be rejected.
 */
export function validateRange(range: DateRange): string | null {
  if (!isIsoDate(range.from) || !isIsoDate(range.to)) return 'Pick both a start and an end date.';
  if (range.from > range.to) return 'The start date must be on or before the end date.';
  const [y, m, d] = range.from.split('-').map(Number);
  const limit = new Date(Date.UTC(y, m - 1 + MAX_RANGE_MONTHS, 1));
  limit.setUTCDate(Math.min(d, daysInMonth(limit.getUTCFullYear(), limit.getUTCMonth())));
  if (range.to >= fromUtc(limit)) return `The range must be shorter than ${MAX_RANGE_MONTHS} months.`;
  return null;
}

const dateFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' });
const shortDateFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short' });
const monthFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'short', year: 'numeric' });
const longMonthFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: 'long', year: 'numeric' });

/** `2026-12-07` → `7 Dec 2026`. Empty values show as an em dash. */
export function formatDate(date: string | null | undefined): string {
  if (!date || !isIsoDate(date)) return '—';
  return dateFormatter.format(toUtc(date));
}

/** `2026-12-07` → `7 Dec`. */
export function formatShortDate(date: string): string {
  return isIsoDate(date) ? shortDateFormatter.format(toUtc(date)) : date;
}

/** `2026-12-01` or `2026-12` → `Dec 2026`. */
export function formatMonth(date: string, long = false): string {
  const iso = date.length === 7 ? `${date}-01` : date;
  if (!isIsoDate(iso)) return date;
  return (long ? longMonthFormatter : monthFormatter).format(toUtc(iso));
}

/** `1 – 7 Dec 2026`, `28 Nov – 4 Dec 2026` or a single date. */
export function formatRange(range: DateRange): string {
  if (range.from === range.to) return formatDate(range.from);
  const sameYear = range.from.slice(0, 4) === range.to.slice(0, 4);
  const sameMonth = sameYear && range.from.slice(5, 7) === range.to.slice(5, 7);
  const start = sameMonth
    ? String(Number(range.from.slice(8, 10)))
    : sameYear
    ? formatShortDate(range.from)
    : formatDate(range.from);
  return `${start} – ${formatDate(range.to)}`;
}

function group(intPart: string): string {
  return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** Whole or fractional quantity, e.g. `1,250` or `12.5`. */
export function formatQuantity(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  try {
    const dec = new Decimal(value);
    const fixed = dec.toFixed(2).replace(/\.?0+$/, '');
    const [i, f] = fixed.split('.');
    return f ? `${group(i)}.${f}` : group(i);
  } catch {
    return '—';
  }
}

export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return group(String(Math.trunc(value)));
}

/** `24.5` → `24.5%`; null → em dash. */
export function formatPercent(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  try {
    return `${new Decimal(value).toFixed(1)}%`;
  } catch {
    return '—';
  }
}

/** Compact money for chart axes: `Rs. 0`, `Rs. 950`, `Rs. 12K`, `Rs. 1.2M`. */
export function formatCompactMoney(value: number): string {
  const abs = Math.abs(value);
  const sign = value < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}Rs. ${trimZero((abs / 1_000_000).toFixed(1))}M`;
  if (abs >= 10_000) return `${sign}Rs. ${Math.round(abs / 1000)}K`;
  if (abs >= 1_000) return `${sign}Rs. ${trimZero((abs / 1000).toFixed(1))}K`;
  return `${sign}Rs. ${Math.round(abs)}`;
}

function trimZero(s: string): string {
  return s.replace(/\.0$/, '');
}

export type Trend = 'up' | 'down' | 'flat';

export interface Delta {
  /** Signed change, already formatted (e.g. `+Rs. 1,200.00`, `+2.1 pts`, `-3`). */
  label: string;
  /** Signed percentage change, if it can be computed. */
  percent: string | null;
  trend: Trend;
}

/**
 * Change between two values. Returns null when either side is missing.
 * `kind` decides how the change is written.
 */
export function computeDelta(
  current: string | number | null | undefined,
  previous: string | number | null | undefined,
  kind: 'money' | 'count' | 'points',
  formatMoney: (v: Decimal) => string
): Delta | null {
  if (current === null || current === undefined || previous === null || previous === undefined) return null;
  const cur = new Decimal(current);
  const prev = new Decimal(previous);
  const diff = cur.minus(prev);
  const trend: Trend = diff.isZero() ? 'flat' : diff.isPositive() ? 'up' : 'down';
  const sign = diff.isNegative() ? '-' : diff.isZero() ? '' : '+';
  let label: string;
  if (kind === 'money') label = `${sign}${formatMoney(diff.abs())}`;
  else if (kind === 'count') label = `${sign}${group(diff.abs().toFixed(0))}`;
  else label = `${sign}${diff.abs().toFixed(1)} pts`;
  let percent: string | null = null;
  if (kind !== 'points' && !prev.isZero()) {
    const pct = diff.dividedBy(prev.abs()).times(100);
    percent = `${pct.isNegative() ? '-' : pct.isZero() ? '' : '+'}${pct.abs().toFixed(1)}%`;
  }
  return { label, percent, trend };
}
