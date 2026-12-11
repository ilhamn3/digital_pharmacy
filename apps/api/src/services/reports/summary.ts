import { pool } from '../../db/pool.js';
import { parseReportPeriod } from './params.js';
import { Money, Percent, Queryable, ReportPeriod } from './types.js';

/**
 * Sales and profit summary for a period.
 *
 * Definitions (spec section 5, as settled by the project lead):
 * - Only `completed` sales count; voided sales are excluded everywhere.
 * - Sales are bucketed by Asia/Colombo business date of `sales.created_at`.
 * - Returns are counted by their own business date (`sales_returns.business_date`),
 *   even when the original sale was in an earlier period.
 * - All revenue is after item and bill discounts and excludes tax; tax is reported separately.
 * - Step 8c: when shelf prices include VAT (`sales.tax_inclusive`), the VAT inside the price is
 *   subtracted so revenue still excludes tax. Return `line_total` is always tax-exclusive; the VAT
 *   refunded on returns is `sales_return_items.tax_amount`.
 */
export interface SalesSummary {
  period: ReportPeriod;
  /** Sum of `subtotal - discount_amount` for completed sales (after discounts, excluding tax). */
  grossSales: Money;
  /** Value of items returned in the period: sum of `sales_return_items.line_total` (after bill-discount allocation, excluding tax). */
  returns: Money;
  /** grossSales - returns. */
  netSales: Money;
  /** Net COGS: cogsBeforeReturns - returnedCogs. */
  cogs: Money;
  /** ROUND(SUM(quantity * unit_cost_price), 2) over completed sale lines, rounded once on the aggregate. */
  cogsBeforeReturns: Money;
  /** ROUND(SUM(quantity * unit_cost_price), 2) over returned lines that were restocked (damaged returns keep their cost). */
  returnedCogs: Money;
  /** netSales - cogs. */
  grossProfit: Money;
  /** grossProfit / netSales * 100, 2 decimals; null when netSales is 0. */
  marginPercent: Percent | null;
  /** Number of completed sales. */
  billCount: number;
  /** netSales / billCount, 2 decimals; null when there are no bills. */
  averageBill: Money | null;
  /** Sum of `tax_amount` for completed sales. */
  taxCollected: Money;
  /** Step 8c: VAT refunded on returns in the period (sum of `sales_return_items.tax_amount`, by return date). */
  taxRefunded: Money;
  /** Step 8c: taxCollected - taxRefunded. */
  netTaxCollected: Money;
}

/**
 * Computes the sales and profit summary for an inclusive range of Colombo dates.
 *
 * @param period `{ from, to }` as YYYY-MM-DD Colombo dates, inclusive; at most 24 months.
 * @param db     Pool or transaction client. Defaults to the shared pool. Read-only.
 * @throws ReportParamsError when the period is invalid.
 *
 * @example
 *   const s = await getSalesSummary({ from: '2026-10-01', to: '2026-10-31' });
 *   s.netSales // "1828500.00"
 */
export async function getSalesSummary(period: ReportPeriod, db: Queryable = pool): Promise<SalesSummary> {
  const { from, to } = parseReportPeriod(period);

  const res = await db.query(
    `
    WITH bounds AS (
      SELECT ($1::date)::timestamp AT TIME ZONE 'Asia/Colombo'       AS t0,
             ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo'   AS t1
    ),
    sold AS (
      SELECT count(*)::int                                   AS bills,
             COALESCE(sum(s.subtotal - s.discount_amount
                          - CASE WHEN s.tax_inclusive THEN s.tax_amount ELSE 0 END), 0) AS gross,
             COALESCE(sum(s.tax_amount), 0)                   AS tax
      FROM sales s, bounds b
      WHERE s.status = 'completed' AND s.created_at >= b.t0 AND s.created_at < b.t1
    ),
    sold_cost AS (
      SELECT COALESCE(ROUND(sum(si.quantity * si.unit_cost_price), 2), 0) AS cogs
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      CROSS JOIN bounds b
      WHERE s.status = 'completed' AND s.created_at >= b.t0 AND s.created_at < b.t1
    ),
    returned AS (
      SELECT COALESCE(sum(ri.line_total), 0) AS value,
             COALESCE(sum(ri.tax_amount), 0) AS tax,
             COALESCE(ROUND(sum(ri.quantity * ri.unit_cost_price) FILTER (WHERE ri.is_restocked), 2), 0) AS cogs
      FROM sales_returns sr
      JOIN sales_return_items ri ON ri.sales_return_id = sr.id
      WHERE sr.business_date BETWEEN $1::date AND $2::date
    ),
    totals AS (
      SELECT sold.bills, sold.gross, sold.tax, returned.tax AS tax_refunded,
             returned.value                               AS returns,
             sold.gross - returned.value                  AS net,
             sold_cost.cogs                               AS cogs_before,
             returned.cogs                                AS cogs_returned,
             sold_cost.cogs - returned.cogs               AS cogs
      FROM sold, sold_cost, returned
    )
    SELECT bills,
           gross::numeric(14,2)::text          AS gross,
           returns::numeric(14,2)::text        AS returns,
           net::numeric(14,2)::text            AS net,
           cogs::numeric(14,2)::text           AS cogs,
           cogs_before::numeric(14,2)::text    AS cogs_before,
           cogs_returned::numeric(14,2)::text  AS cogs_returned,
           (net - cogs)::numeric(14,2)::text   AS profit,
           CASE WHEN net = 0 THEN NULL ELSE ROUND((net - cogs) * 100 / net, 2)::numeric(14,2)::text END AS margin,
           CASE WHEN bills = 0 THEN NULL ELSE ROUND(net / bills, 2)::numeric(14,2)::text END             AS avg_bill,
           tax::numeric(14,2)::text            AS tax,
           tax_refunded::numeric(14,2)::text   AS tax_refunded,
           (tax - tax_refunded)::numeric(14,2)::text AS net_tax
    FROM totals
    `,
    [from, to]
  );

  const r = res.rows[0];
  return {
    period: { from, to },
    grossSales: r.gross,
    returns: r.returns,
    netSales: r.net,
    cogs: r.cogs,
    cogsBeforeReturns: r.cogs_before,
    returnedCogs: r.cogs_returned,
    grossProfit: r.profit,
    marginPercent: r.margin,
    billCount: r.bills,
    averageBill: r.avg_bill,
    taxCollected: r.tax,
    taxRefunded: r.tax_refunded,
    netTaxCollected: r.net_tax
  };
}
