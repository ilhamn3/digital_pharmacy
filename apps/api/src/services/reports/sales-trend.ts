import { pool } from '../../db/pool.js';
import { parseGranularity, parseReportPeriod } from './params.js';
import { Granularity, Money, Percent, Queryable, ReportPeriod } from './types.js';

/** One bucket of the sales trend. Same definitions as SalesSummary, applied to the bucket. */
export interface SalesTrendPoint {
  /** First Colombo date of the bucket, clipped to the requested period. */
  periodStart: string;
  /** Last Colombo date of the bucket, clipped to the requested period. */
  periodEnd: string;
  grossSales: Money;
  returns: Money;
  netSales: Money;
  /** Net COGS of the bucket, each part rounded once on the bucket's aggregate. */
  cogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
  billCount: number;
  taxCollected: Money;
}

export interface SalesTrend {
  period: ReportPeriod;
  granularity: Granularity;
  /** One point per bucket in the period, in date order, including buckets with no activity. */
  points: SalesTrendPoint[];
}

/**
 * Time series of net sales, COGS and gross profit.
 *
 * Buckets follow Asia/Colombo business dates. Weeks start on Monday (ISO). The first and
 * last buckets are clipped to the requested period, and empty buckets are returned with zeros.
 *
 * Net sales, returns, tax and bill counts of the points add up exactly to getSalesSummary for
 * the same period. COGS is rounded once per bucket, so the sum of point COGS can differ from
 * the summary's COGS by at most half a cent per bucket.
 *
 * @param period      `{ from, to }` as YYYY-MM-DD Colombo dates, inclusive; at most 24 months.
 * @param granularity 'day' | 'week' | 'month'.
 * @param db          Pool or transaction client. Defaults to the shared pool. Read-only.
 * @throws ReportParamsError when the period or granularity is invalid.
 */
export async function getSalesTrend(
  period: ReportPeriod,
  granularity: Granularity,
  db: Queryable = pool
): Promise<SalesTrend> {
  const { from, to } = parseReportPeriod(period);
  const g = parseGranularity(granularity);

  const res = await db.query(
    `
    WITH bounds AS (
      SELECT ($1::date)::timestamp AT TIME ZONE 'Asia/Colombo'     AS t0,
             ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo' AS t1
    ),
    buckets AS (
      SELECT gs::date AS bucket
      FROM generate_series(date_trunc($3, $1::date::timestamp), $2::date::timestamp, ('1 ' || $3)::interval) gs
    ),
    sold AS (
      SELECT date_trunc($3, (s.created_at AT TIME ZONE 'Asia/Colombo')::date::timestamp)::date AS bucket,
             count(*)::int                         AS bills,
             sum(s.subtotal - s.discount_amount)   AS gross,
             sum(s.tax_amount)                     AS tax
      FROM sales s, bounds b
      WHERE s.status = 'completed' AND s.created_at >= b.t0 AND s.created_at < b.t1
      GROUP BY 1
    ),
    sold_cost AS (
      SELECT date_trunc($3, (s.created_at AT TIME ZONE 'Asia/Colombo')::date::timestamp)::date AS bucket,
             ROUND(sum(si.quantity * si.unit_cost_price), 2) AS cogs
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      CROSS JOIN bounds b
      WHERE s.status = 'completed' AND s.created_at >= b.t0 AND s.created_at < b.t1
      GROUP BY 1
    ),
    returned AS (
      SELECT date_trunc($3, sr.business_date::timestamp)::date AS bucket,
             sum(ri.line_total) AS value,
             COALESCE(ROUND(sum(ri.quantity * ri.unit_cost_price) FILTER (WHERE ri.is_restocked), 2), 0) AS cogs
      FROM sales_returns sr
      JOIN sales_return_items ri ON ri.sales_return_id = sr.id
      WHERE sr.business_date BETWEEN $1::date AND $2::date
      GROUP BY 1
    ),
    totals AS (
      SELECT k.bucket,
             GREATEST(k.bucket, $1::date)                                         AS period_start,
             LEAST((k.bucket + ('1 ' || $3)::interval)::date - 1, $2::date)       AS period_end,
             COALESCE(sd.bills, 0)                                                AS bills,
             COALESCE(sd.gross, 0)                                                AS gross,
             COALESCE(sd.tax, 0)                                                  AS tax,
             COALESCE(rt.value, 0)                                                AS returns,
             COALESCE(sd.gross, 0) - COALESCE(rt.value, 0)                        AS net,
             COALESCE(sc.cogs, 0) - COALESCE(rt.cogs, 0)                          AS cogs
      FROM buckets k
      LEFT JOIN sold sd      ON sd.bucket = k.bucket
      LEFT JOIN sold_cost sc ON sc.bucket = k.bucket
      LEFT JOIN returned rt  ON rt.bucket = k.bucket
    )
    SELECT period_start::text AS period_start,
           period_end::text   AS period_end,
           bills,
           gross::numeric(14,2)::text        AS gross,
           returns::numeric(14,2)::text      AS returns,
           net::numeric(14,2)::text          AS net,
           cogs::numeric(14,2)::text         AS cogs,
           (net - cogs)::numeric(14,2)::text AS profit,
           CASE WHEN net = 0 THEN NULL ELSE ROUND((net - cogs) * 100 / net, 2)::numeric(14,2)::text END AS margin,
           tax::numeric(14,2)::text          AS tax
    FROM totals
    ORDER BY bucket
    `,
    [from, to, g]
  );

  return {
    period: { from, to },
    granularity: g,
    points: res.rows.map((r) => ({
      periodStart: r.period_start,
      periodEnd: r.period_end,
      grossSales: r.gross,
      returns: r.returns,
      netSales: r.net,
      cogs: r.cogs,
      grossProfit: r.profit,
      marginPercent: r.margin,
      billCount: r.bills,
      taxCollected: r.tax
    }))
  };
}
