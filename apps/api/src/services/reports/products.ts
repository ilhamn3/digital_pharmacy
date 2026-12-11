import Decimal from 'decimal.js';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { allocateRounded, marginPercent, money, sharePercent } from './money.js';
import { parseReportPeriod, ReportParamsError } from './params.js';
import { Money, Percent, Quantity, Queryable, ReportPeriod } from './types.js';

/**
 * Sales performance of one product over a period. Field meanings match `SalesSummary`, so
 * every money field summed over all products equals the same summary field to the cent.
 *
 * - Bill discounts are allocated to lines exactly like the returns route: proportional to
 *   `line_total / subtotal`, rounded to 2 decimals, lines in `sale_items.id` order, and the
 *   last line takes the remainder. So the lines of a sale add up to `subtotal - discount_amount`.
 * - Returns are counted by return business date, like the summary.
 * - COGS is rounded once on the period total (as in the summary), then shared out to products
 *   with largest-remainder rounding, so product COGS add up to the summary exactly. Each
 *   product's COGS is within 0.01 of rounding its own raw cost.
 */
export interface ProductPerformance {
  productId: string;
  name: string;
  genericName: string | null;
  category: string;
  /** Units sold on completed sales in the period. */
  quantitySold: Quantity;
  /** Units returned in the period (by return date), damaged or not. */
  quantityReturned: Quantity;
  /** quantitySold - quantityReturned. */
  netQuantity: Quantity;
  /** Line totals after item and allocated bill discounts, excluding tax. */
  grossSales: Money;
  /** Value of this product's returned items (`sales_return_items.line_total`). */
  returns: Money;
  netSales: Money;
  cogsBeforeReturns: Money;
  /** Cost of restocked returns only; damaged returns keep their cost. */
  returnedCogs: Money;
  cogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
  /** Number of completed sales containing this product. */
  billCount: number;
}

export interface ProductPerformanceTotals {
  grossSales: Money;
  returns: Money;
  netSales: Money;
  cogsBeforeReturns: Money;
  returnedCogs: Money;
  cogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
}

export interface ProductPerformanceReport {
  period: ReportPeriod;
  /** Every product with a sale or a return in the period, highest net sales first. */
  products: ProductPerformance[];
  /** Sums over `products`; equal to the same fields of `getSalesSummary` for the period. */
  totals: ProductPerformanceTotals;
}

export type TopProductsBy = 'quantity' | 'profit';

export interface TopProductsOptions {
  /** Rank by net quantity or by gross profit. Default 'quantity'. */
  by?: TopProductsBy;
  /** 1..100, default 10. */
  limit?: number;
}

export interface TopProductsReport {
  period: ReportPeriod;
  by: TopProductsBy;
  limit: number;
  products: ProductPerformance[];
}

export interface CategoryPerformance {
  category: string;
  /** Products in this category with a sale or return in the period. */
  productCount: number;
  grossSales: Money;
  returns: Money;
  netSales: Money;
  cogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
  /** This category's net sales as a percent of all net sales; null when total net sales is 0. */
  sharePercent: Percent | null;
}

export interface CategoryReport {
  period: ReportPeriod;
  /** Highest net sales first. */
  categories: CategoryPerformance[];
  totals: ProductPerformanceTotals;
}

export const UNCATEGORISED = 'Uncategorised';
export const TOP_PRODUCTS_MAX_LIMIT = 100;

const topProductsOptionsSchema = z
  .object({
    by: z.enum(['quantity', 'profit']).default('quantity'),
    limit: z.coerce.number().int().min(1).max(TOP_PRODUCTS_MAX_LIMIT).default(10)
  })
  .strict();

const PRODUCT_SQL = `
  WITH bounds AS (
    SELECT ($1::date)::timestamp AT TIME ZONE 'Asia/Colombo'     AS t0,
           ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo' AS t1
  ),
  -- Bill-discount allocation (same rule as the returns route) only matters for bills that have
  -- a bill discount, about 8% of them. Lines of other bills take no share, so they skip the
  -- window functions; sorting every line for them made the whole-history reports slow.
  plain AS (
    SELECT si.sale_id, si.product_id, si.quantity, si.line_total,
           si.quantity * si.unit_cost_price AS cost,
           0::numeric AS bill_discount,
           CASE WHEN s.tax_inclusive THEN si.tax_amount ELSE 0 END AS inc_tax
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    CROSS JOIN bounds b
    WHERE s.status = 'completed' AND s.created_at >= b.t0 AND s.created_at < b.t1
      AND NOT (s.subtotal > 0 AND s.discount_amount > 0)
  ),
  lines AS (
    SELECT si.sale_id, si.product_id, si.quantity, si.line_total,
           si.quantity * si.unit_cost_price AS cost,
           s.subtotal, s.discount_amount,
           CASE WHEN s.tax_inclusive THEN si.tax_amount ELSE 0 END AS inc_tax,
           row_number() OVER (PARTITION BY si.sale_id ORDER BY si.id DESC) = 1 AS is_last
    FROM sale_items si
    JOIN sales s ON s.id = si.sale_id
    CROSS JOIN bounds b
    WHERE s.status = 'completed' AND s.created_at >= b.t0 AND s.created_at < b.t1
      AND s.subtotal > 0 AND s.discount_amount > 0
  ),
  shares AS (
    SELECT l.*,
           CASE WHEN NOT l.is_last THEN ROUND(l.line_total / l.subtotal * l.discount_amount, 2) ELSE 0 END AS share
    FROM lines l
  ),
  discounted AS (
    SELECT sh.sale_id, sh.product_id, sh.quantity, sh.line_total, sh.cost,
           CASE WHEN sh.is_last
                THEN sh.discount_amount - sum(sh.share) OVER (PARTITION BY sh.sale_id)
                ELSE sh.share END AS bill_discount,
           sh.inc_tax
    FROM shares sh
  ),
  allocated AS (
    SELECT * FROM plain
    UNION ALL
    SELECT * FROM discounted
  ),
  sold AS (
    SELECT product_id,
           sum(quantity)                        AS qty,
           sum(line_total - bill_discount - inc_tax) AS gross,
           sum(cost)                            AS cost,
           count(DISTINCT sale_id)::int         AS bills
    FROM allocated
    GROUP BY product_id
  ),
  returned AS (
    SELECT si.product_id,
           sum(ri.quantity)                                          AS qty,
           sum(ri.line_total)                                        AS value,
           COALESCE(sum(ri.quantity * ri.unit_cost_price) FILTER (WHERE ri.is_restocked), 0) AS cost
    FROM sales_returns sr
    JOIN sales_return_items ri ON ri.sales_return_id = sr.id
    JOIN sale_items si ON si.id = ri.sale_item_id
    WHERE sr.business_date BETWEEN $1::date AND $2::date
    GROUP BY si.product_id
  )
  SELECT p.id, p.name, p.generic_name, p.category,
         COALESCE(sd.qty, 0)::text   AS qty_sold,
         COALESCE(rt.qty, 0)::text   AS qty_returned,
         COALESCE(sd.gross, 0)::text AS gross,
         COALESCE(rt.value, 0)::text AS returns,
         COALESCE(sd.cost, 0)::text  AS cost_sold,
         COALESCE(rt.cost, 0)::text  AS cost_returned,
         COALESCE(sd.bills, 0)       AS bills
  FROM products p
  LEFT JOIN sold sd ON sd.product_id = p.id
  LEFT JOIN returned rt ON rt.product_id = p.id
  WHERE sd.product_id IS NOT NULL OR rt.product_id IS NOT NULL
  ORDER BY p.id
`;

const D = (v: string | number) => new Decimal(v);
const qty = (d: Decimal) => d.toFixed(2);

function categoryName(raw: string | null): string {
  const c = (raw ?? '').trim();
  return c === '' ? UNCATEGORISED : c;
}

function totalsOf(rows: { grossSales: Money; returns: Money; cogsBeforeReturns: Money; returnedCogs: Money }[]): ProductPerformanceTotals {
  const sum = (pick: (r: (typeof rows)[number]) => Money) => rows.reduce((a, r) => a.plus(pick(r)), new Decimal(0));
  const gross = sum((r) => r.grossSales);
  const returns = sum((r) => r.returns);
  const before = sum((r) => r.cogsBeforeReturns);
  const returned = sum((r) => r.returnedCogs);
  const net = gross.minus(returns);
  const cogs = before.minus(returned);
  return {
    grossSales: money(gross),
    returns: money(returns),
    netSales: money(net),
    cogsBeforeReturns: money(before),
    returnedCogs: money(returned),
    cogs: money(cogs),
    grossProfit: money(net.minus(cogs)),
    marginPercent: marginPercent(net, net.minus(cogs))
  };
}

const byNetSalesDesc = (a: { netSales: Money; name?: string; category?: string }, b: typeof a) =>
  D(b.netSales).comparedTo(a.netSales) || (a.name ?? a.category ?? '').localeCompare(b.name ?? b.category ?? '');

/**
 * Per-product sales, returns, COGS and profit for an inclusive range of Colombo dates.
 *
 * @param period `{ from, to }` YYYY-MM-DD Colombo dates, inclusive; at most 24 months.
 * @param db     Pool or transaction client (read-only). Defaults to the shared pool.
 * @throws ReportParamsError when the period is invalid.
 */
export async function getProductPerformance(period: ReportPeriod, db: Queryable = pool): Promise<ProductPerformanceReport> {
  const { from, to } = parseReportPeriod(period);
  const { rows } = await db.query(PRODUCT_SQL, [from, to]);

  // Round COGS once on the totals, then share the rounding out so products add up exactly.
  const soldRaw = rows.map((r) => D(r.cost_sold));
  const returnedRaw = rows.map((r) => D(r.cost_returned));
  const soldTotal = soldRaw.reduce((a, v) => a.plus(v), new Decimal(0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const returnedTotal = returnedRaw.reduce((a, v) => a.plus(v), new Decimal(0)).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const soldCogs = allocateRounded(soldRaw, soldTotal);
  const returnedCogs = allocateRounded(returnedRaw, returnedTotal);

  const products: ProductPerformance[] = rows.map((r, i) => {
    const gross = D(r.gross);
    const returns = D(r.returns);
    const net = gross.minus(returns);
    const cogs = soldCogs[i].minus(returnedCogs[i]);
    const profit = net.minus(cogs);
    return {
      productId: r.id,
      name: r.name,
      genericName: r.generic_name,
      category: categoryName(r.category),
      quantitySold: qty(D(r.qty_sold)),
      quantityReturned: qty(D(r.qty_returned)),
      netQuantity: qty(D(r.qty_sold).minus(r.qty_returned)),
      grossSales: money(gross),
      returns: money(returns),
      netSales: money(net),
      cogsBeforeReturns: money(soldCogs[i]),
      returnedCogs: money(returnedCogs[i]),
      cogs: money(cogs),
      grossProfit: money(profit),
      marginPercent: marginPercent(net, profit),
      billCount: r.bills
    };
  });
  products.sort(byNetSalesDesc);

  return { period: { from, to }, products, totals: totalsOf(products) };
}

/**
 * Top products by net quantity or by gross profit.
 *
 * @param options `{ by: 'quantity' | 'profit' = 'quantity', limit: 1..100 = 10 }`
 * @throws ReportParamsError when the period or options are invalid.
 */
export async function getTopProducts(
  period: ReportPeriod,
  options: TopProductsOptions = {},
  db: Queryable = pool
): Promise<TopProductsReport> {
  const parsed = topProductsOptionsSchema.safeParse(options ?? {});
  if (!parsed.success) {
    throw new ReportParamsError(parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`));
  }
  const { by, limit } = parsed.data;
  const report = await getProductPerformance(period, db);
  const key = (p: ProductPerformance) => D(by === 'quantity' ? p.netQuantity : p.grossProfit);
  const ranked = [...report.products].sort(
    (a, b) => key(b).comparedTo(key(a)) || D(b.netSales).comparedTo(a.netSales) || a.name.localeCompare(b.name)
  );
  return { period: report.period, by, limit, products: ranked.slice(0, limit) };
}

/**
 * Sales, COGS, profit and share of net sales by product category. Built from
 * `getProductPerformance`, so category totals add up to the summary to the cent.
 *
 * @throws ReportParamsError when the period is invalid.
 */
export async function getCategoryBreakdown(period: ReportPeriod, db: Queryable = pool): Promise<CategoryReport> {
  const report = await getProductPerformance(period, db);
  const groups = new Map<string, ProductPerformance[]>();
  for (const p of report.products) {
    const list = groups.get(p.category) ?? [];
    list.push(p);
    groups.set(p.category, list);
  }
  const totalNet = D(report.totals.netSales);
  const categories: CategoryPerformance[] = [...groups.entries()].map(([category, list]) => {
    const t = totalsOf(list);
    return {
      category,
      productCount: list.length,
      grossSales: t.grossSales,
      returns: t.returns,
      netSales: t.netSales,
      cogs: t.cogs,
      grossProfit: t.grossProfit,
      marginPercent: t.marginPercent,
      sharePercent: sharePercent(D(t.netSales), totalNet)
    };
  });
  categories.sort(byNetSalesDesc);
  return { period: report.period, categories, totals: report.totals };
}
