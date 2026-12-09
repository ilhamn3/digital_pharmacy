import Decimal from 'decimal.js';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { ReportParamsError } from './params.js';
import { getSalesSummary, SalesSummary } from './summary.js';
import { Money, Percent, Queryable, ReportPeriod } from './types.js';

/** A money metric for the month, the previous month, and the change. */
export interface MoneyChange {
  current: Money;
  previous: Money;
  /** current - previous. */
  change: Money;
  /** change / |previous| * 100 to 2 decimals; null when previous is 0 (no divide by zero). */
  changePercent: Percent | null;
}

export interface CountChange {
  current: number;
  previous: number;
  change: number;
  changePercent: Percent | null;
}

/** For ratios (margin, average bill) that can themselves be null. */
export interface NullableChange {
  current: string | null;
  previous: string | null;
  /** current - previous; null when either side is null. For margin this is in percentage points. */
  change: string | null;
  changePercent: Percent | null;
}

export interface MonthComparison {
  month: string;
  previousMonth: string;
  period: ReportPeriod;
  previousPeriod: ReportPeriod;
  /** True when `month` is the current Colombo month (so it is compared while still in progress). */
  isCurrentMonth: boolean;
  grossSales: MoneyChange;
  returns: MoneyChange;
  netSales: MoneyChange;
  cogs: MoneyChange;
  grossProfit: MoneyChange;
  taxCollected: MoneyChange;
  billCount: CountChange;
  averageBill: NullableChange;
  /** Change is in percentage points; changePercent is always null for margin. */
  marginPercent: NullableChange;
  current: SalesSummary;
  previous: SalesSummary;
}

export const monthSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'must be a month in YYYY-MM format')
  .refine((m) => Number(m.slice(0, 4)) >= 2000, 'must be in the year 2000 or later');

function monthPeriod(month: string): ReportPeriod {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

function previousMonthOf(month: string): string {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
}

function pct(change: Decimal, previous: Decimal): Percent | null {
  if (previous.isZero()) return null;
  return change.times(100).dividedBy(previous.abs()).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

function moneyChange(current: Money, previous: Money): MoneyChange {
  const c = new Decimal(current);
  const p = new Decimal(previous);
  return { current, previous, change: c.minus(p).toFixed(2), changePercent: pct(c.minus(p), p) };
}

function nullableChange(current: string | null, previous: string | null, withPercent: boolean): NullableChange {
  if (current === null || previous === null) return { current, previous, change: null, changePercent: null };
  const c = new Decimal(current);
  const p = new Decimal(previous);
  return { current, previous, change: c.minus(p).toFixed(2), changePercent: withPercent ? pct(c.minus(p), p) : null };
}

/**
 * Compares a calendar month (Colombo) with the month before it.
 *
 * @param month 'YYYY-MM'
 * @throws ReportParamsError when the month is invalid.
 *
 * @example
 *   const m = await getMonthComparison('2026-11');
 *   m.netSales.changePercent // "12.40", or null when October had no net sales
 */
export async function getMonthComparison(month: string, db: Queryable = pool): Promise<MonthComparison> {
  const parsed = monthSchema.safeParse(month);
  if (!parsed.success) throw new ReportParamsError(parsed.error.issues.map((i) => `month: ${i.message}`));
  const previousMonth = previousMonthOf(parsed.data);
  const period = monthPeriod(parsed.data);
  const previousPeriod = monthPeriod(previousMonth);

  // Sequential, not Promise.all: `db` may be a single transaction client.
  const current = await getSalesSummary(period, db);
  const previous = await getSalesSummary(previousPeriod, db);
  const nowRes = await db.query(`SELECT to_char(now() AT TIME ZONE 'Asia/Colombo', 'YYYY-MM') AS m`);

  return {
    month: parsed.data,
    previousMonth,
    period,
    previousPeriod,
    isCurrentMonth: nowRes.rows[0].m === parsed.data,
    grossSales: moneyChange(current.grossSales, previous.grossSales),
    returns: moneyChange(current.returns, previous.returns),
    netSales: moneyChange(current.netSales, previous.netSales),
    cogs: moneyChange(current.cogs, previous.cogs),
    grossProfit: moneyChange(current.grossProfit, previous.grossProfit),
    taxCollected: moneyChange(current.taxCollected, previous.taxCollected),
    billCount: {
      current: current.billCount,
      previous: previous.billCount,
      change: current.billCount - previous.billCount,
      changePercent: pct(new Decimal(current.billCount - previous.billCount), new Decimal(previous.billCount))
    },
    averageBill: nullableChange(current.averageBill, previous.averageBill, true),
    marginPercent: nullableChange(current.marginPercent, previous.marginPercent, false),
    current,
    previous
  };
}
