import Decimal from 'decimal.js';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { getExpirySummary } from '../expiry-returns.service.js';
import { expiredSql, sellableSql } from '../sellable-stock.service.js';
import { money } from './money.js';
import { colomboDateSchema, ReportParamsError } from './params.js';
import { Money, Quantity, Queryable } from './types.js';

/**
 * Stock reports: slow movers, inventory risk and stock valuation.
 *
 * These are **as-of-now** reports (project lead's decision): they read current batch
 * quantities and ignore any `from`/`to` filter. Conventions shared with the stock routes:
 * - only active batches (`batches.is_active`) with `current_quantity > 0` are stock;
 * - a batch is expired from its expiry date (Colombo date), and "stock on hand" of slow movers and low
 *   stock means sellable stock: both come from sellable-stock.service.ts. Stock value includes expired stock;
 * - stock is valued with the batch's own `cost_price` and `mrp`.
 * Values are rounded once per aggregate (bucket, category); per-batch and per-product rows are
 * rounded individually, so a list of rows can differ from its bucket total by a few cents.
 */

/** Options shared by the as-of-now reports. */
export interface AsOfOptions {
  /**
   * Colombo date (YYYY-MM-DD) treated as "today". Defaults to the current date in Asia/Colombo.
   * Only the reference date moves; stock quantities are always current. Mainly for tests.
   */
  today?: string;
}

export const DEFAULT_DEAD_STOCK_DAYS = 90;
export const MAX_DEAD_STOCK_DAYS = 365;
/** A product is a slow mover when its stock would last longer than this at the recent sales rate. */
export const SLOW_MOVER_COVER_DAYS = 180;

export interface SlowMoversOptions extends AsOfOptions {
  /** Sales look-back window in days (1..365), default 90. No sale in this window = dead stock. */
  days?: number;
}

export interface SlowMover {
  productId: string;
  name: string;
  genericName: string | null;
  category: string;
  /** 'dead': stock on hand and no sale in `days` days. 'slow': stock cover over 180 days. */
  status: 'dead' | 'slow';
  /** Sellable stock on hand. */
  stockOnHand: Quantity;
  stockValueAtCost: Money;
  /** Units sold on completed sales in the look-back window. */
  quantitySoldInWindow: Quantity;
  /** Days the current stock lasts at the window's average daily sales; null when nothing sold. */
  stockCoverDays: number | null;
  /** Colombo date of the last completed sale up to today; null if never sold. */
  lastSaleDate: string | null;
  daysSinceLastSale: number | null;
}

export interface SlowMoversReport {
  asOf: string;
  days: number;
  slowCoverDays: number;
  deadCount: number;
  slowCount: number;
  /** Sum of the rows' stockValueAtCost. */
  deadValueAtCost: Money;
  slowValueAtCost: Money;
  /** Dead stock first, then slow movers; each by stock value, highest first. */
  products: SlowMover[];
}

export interface StockBucket {
  batchCount: number;
  quantity: Quantity;
  valueAtCost: Money;
}

export interface RiskBatch {
  batchId: string;
  batchNo: string;
  productId: string;
  productName: string;
  category: string;
  expiryDate: string;
  /** Negative when already expired. */
  daysToExpiry: number;
  quantity: Quantity;
  valueAtCost: Money;
}

export interface LowStockProduct {
  productId: string;
  name: string;
  category: string;
  /** Non-expired active stock. */
  stockOnHand: Quantity;
  reorderLevel: Quantity;
  valueAtCost: Money;
}

export interface InventoryRiskReport {
  asOf: string;
  /** Non-expired stock by days until expiry: 1-30 (named days0to30), 31-60, 61-90. */
  expiring: { days0to30: StockBucket; days31to60: StockBucket; days61to90: StockBucket };
  /** Running totals of the buckets above (within 30, 60, 90 days); they add up exactly. */
  cumulative: { within30: StockBucket; within60: StockBucket; within90: StockBucket };
  /** Stock past its expiry date that is still on hand. */
  expired: StockBucket;
  /** Active products whose non-expired stock is at or below the reorder level (same rule as GET /stock/low-stock). */
  lowStock: { productCount: number; outOfStockCount: number; valueAtCost: Money; products: LowStockProduct[] };
  /** Batches expiring within 90 days, soonest first. */
  expiringBatches: RiskBatch[];
  /** Expired batches with stock, oldest expiry first. */
  expiredBatches: RiskBatch[];
}

export interface CategoryValuation {
  category: string;
  productCount: number;
  batchCount: number;
  quantity: Quantity;
  valueAtCost: Money;
  valueAtMrp: Money;
  /** Part of valueAtCost that is already expired. */
  expiredValueAtCost: Money;
}

export interface AwaitingSupplierReturn {
  /** Open entries in pending_supplier_returns (late customer returns not yet resolved). */
  itemCount: number;
  quantity: Quantity;
  /** ROUND(SUM(quantity * unit_cost), 2). Not part of `totals`: these units are not sellable stock. */
  valueAtCost: Money;
}

export interface StockValuationReport {
  asOf: string;
  /** Highest value at cost first. */
  categories: CategoryValuation[];
  /** Sums of the category rows. */
  totals: Omit<CategoryValuation, 'category'>;
  /** Step 8c: separate line for late-returned units held for the supplier (not in stock, not in totals). */
  awaitingSupplierReturn: AwaitingSupplierReturn;
  /**
   * Step 8c: late-returned units already sent to the supplier whose credit is not confirmed yet
   * (status sent_to_supplier), at cost. Not in stock and not in totals; no ledger entry until credited.
   */
  awaitingSupplierCredit: AwaitingSupplierReturn;
  /**
   * Step 8d: batches the supplier still takes back (return window + urgent). They ARE in stock and
   * in `totals`; this only says how much of it should go back. Not in the monthly internal payload.
   */
  expiryReturnWindow: { batchCount: number; urgentCount: number; valueAtCost: Money };
}

const asOfSchema = z.object({ today: colomboDateSchema.optional() }).strict();
const slowMoversSchema = z
  .object({
    today: colomboDateSchema.optional(),
    days: z.coerce.number().int().min(1).max(MAX_DEAD_STOCK_DAYS).default(DEFAULT_DEAD_STOCK_DAYS)
  })
  .strict();

function parseOptions<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input ?? {});
  if (!result.success) {
    throw new ReportParamsError(result.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`));
  }
  return result.data;
}

/** SQL for "today" in Colombo, overridable by a date parameter. */
const TODAY = (param: string) => `COALESCE(${param}::date, (now() AT TIME ZONE 'Asia/Colombo')::date)`;
const CATEGORY = `COALESCE(NULLIF(btrim(p.category), ''), 'Uncategorised')`;
const D = (v: string | number) => new Decimal(v);
const qty = (d: Decimal) => d.toFixed(2);

/**
 * Dead stock and slow movers among active products with non-expired stock on hand.
 *
 * @param options `{ days = 90 (1..365), today? }`
 * @throws ReportParamsError on invalid options.
 */
export async function getSlowMovers(options: SlowMoversOptions = {}, db: Queryable = pool): Promise<SlowMoversReport> {
  const { days, today } = parseOptions(slowMoversSchema, options);
  const { rows } = await db.query(
    `
    WITH w AS (
      SELECT d AS today,
             (d - $2::int + 1)::timestamp AT TIME ZONE 'Asia/Colombo' AS w0,
             (d + 1)::timestamp AT TIME ZONE 'Asia/Colombo'           AS t1
      FROM (SELECT ${TODAY('$1')} AS d) x
    ),
    stock AS (
      SELECT b.product_id, sum(b.current_quantity) AS qty, sum(b.current_quantity * b.cost_price) AS cost
      FROM batches b CROSS JOIN w
      WHERE ${sellableSql('b', 'w.today')}
      GROUP BY b.product_id
    ),
    sold AS (
      SELECT si.product_id,
             COALESCE(sum(si.quantity) FILTER (WHERE s.created_at >= w.w0), 0) AS window_qty,
             max(s.created_at)                                                AS last_at
      FROM sale_items si
      JOIN sales s ON s.id = si.sale_id
      CROSS JOIN w
      WHERE s.status = 'completed' AND s.created_at < w.t1
        AND si.product_id IN (SELECT product_id FROM stock)
      GROUP BY si.product_id
    )
    SELECT p.id, p.name, p.generic_name, ${CATEGORY} AS category,
           st.qty::text                                AS stock_qty,
           ROUND(st.cost, 2)::text                     AS stock_value,
           COALESCE(sd.window_qty, 0)::text            AS window_qty,
           CASE WHEN COALESCE(sd.window_qty, 0) > 0
                THEN ROUND(st.qty * $2::int / sd.window_qty)::bigint END AS cover_days,
           (sd.last_at AT TIME ZONE 'Asia/Colombo')::date::text            AS last_date,
           w.today - (sd.last_at AT TIME ZONE 'Asia/Colombo')::date        AS days_since,
           w.today::text                                                   AS today
    FROM stock st
    JOIN products p ON p.id = st.product_id
    CROSS JOIN w
    LEFT JOIN sold sd ON sd.product_id = st.product_id
    WHERE p.is_active
      AND (COALESCE(sd.window_qty, 0) = 0 OR st.qty * $2::int / sd.window_qty > $3::int)
    `,
    [today ?? null, days, SLOW_MOVER_COVER_DAYS]
  );
  const asOf: string = rows[0]?.today ?? (await currentDate(db, today));

  const products: SlowMover[] = rows.map((r) => ({
    productId: r.id,
    name: r.name,
    genericName: r.generic_name,
    category: r.category,
    status: D(r.window_qty).isZero() ? 'dead' : 'slow',
    stockOnHand: qty(D(r.stock_qty)),
    stockValueAtCost: r.stock_value,
    quantitySoldInWindow: qty(D(r.window_qty)),
    stockCoverDays: r.cover_days === null ? null : Number(r.cover_days),
    lastSaleDate: r.last_date,
    daysSinceLastSale: r.days_since === null ? null : Number(r.days_since)
  }));
  products.sort(
    (a, b) =>
      (a.status === b.status ? 0 : a.status === 'dead' ? -1 : 1) ||
      D(b.stockValueAtCost).comparedTo(a.stockValueAtCost) ||
      a.name.localeCompare(b.name)
  );
  const sumValue = (status: SlowMover['status']) =>
    money(products.filter((p) => p.status === status).reduce((a, p) => a.plus(p.stockValueAtCost), new Decimal(0)));

  return {
    asOf,
    days,
    slowCoverDays: SLOW_MOVER_COVER_DAYS,
    deadCount: products.filter((p) => p.status === 'dead').length,
    slowCount: products.filter((p) => p.status === 'slow').length,
    deadValueAtCost: sumValue('dead'),
    slowValueAtCost: sumValue('slow'),
    products
  };
}

async function currentDate(db: Queryable, today?: string): Promise<string> {
  return (await db.query(`SELECT ${TODAY('$1')}::text AS d`, [today ?? null])).rows[0].d;
}

interface BucketAcc {
  batchCount: number;
  quantity: Decimal;
  cost: Decimal;
}
const emptyAcc = (): BucketAcc => ({ batchCount: 0, quantity: new Decimal(0), cost: new Decimal(0) });
const addAcc = (a: BucketAcc, b: BucketAcc): BucketAcc => ({
  batchCount: a.batchCount + b.batchCount,
  quantity: a.quantity.plus(b.quantity),
  cost: a.cost.plus(b.cost)
});
const bucket = (a: BucketAcc): StockBucket => ({
  batchCount: a.batchCount,
  quantity: qty(a.quantity),
  valueAtCost: money(a.cost.toDecimalPlaces(2, Decimal.ROUND_HALF_UP))
});

/**
 * Expiry loss risk (value at cost expiring in 1-30 / 31-60 / 61-90 days, plus cumulative),
 * expired stock still on hand, and low-stock products.
 *
 * @param options `{ today? }`
 * @throws ReportParamsError on invalid options.
 */
export async function getInventoryRisk(options: AsOfOptions = {}, db: Queryable = pool): Promise<InventoryRiskReport> {
  const { today } = parseOptions(asOfSchema, options);
  const asOf = await currentDate(db, today);

  const batchRes = await db.query(
    `
    SELECT b.id, b.batch_no, b.product_id, p.name, ${CATEGORY} AS category,
           b.expiry_date::text                         AS expiry,
           (b.expiry_date - $1::date)                  AS days_left,
           ${expiredSql('b', '$1::date')}              AS expired,
           b.current_quantity::text                    AS qty,
           (b.current_quantity * b.cost_price)::text   AS cost
    FROM batches b
    JOIN products p ON p.id = b.product_id
    WHERE b.is_active AND b.current_quantity > 0 AND b.expiry_date <= $1::date + 90
    ORDER BY b.expiry_date, b.batch_no, b.id
    `,
    [asOf]
  );

  const acc = { d30: emptyAcc(), d60: emptyAcc(), d90: emptyAcc(), expired: emptyAcc() };
  const expiringBatches: RiskBatch[] = [];
  const expiredBatches: RiskBatch[] = [];
  for (const r of batchRes.rows) {
    const daysLeft = Number(r.days_left);
    const target = r.expired ? acc.expired : daysLeft <= 30 ? acc.d30 : daysLeft <= 60 ? acc.d60 : acc.d90;
    target.batchCount++;
    target.quantity = target.quantity.plus(r.qty);
    target.cost = target.cost.plus(r.cost);
    const row: RiskBatch = {
      batchId: r.id,
      batchNo: r.batch_no,
      productId: r.product_id,
      productName: r.name,
      category: r.category,
      expiryDate: r.expiry,
      daysToExpiry: daysLeft,
      quantity: qty(D(r.qty)),
      valueAtCost: money(D(r.cost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP))
    };
    (r.expired ? expiredBatches : expiringBatches).push(row);
  }

  const b30 = bucket(acc.d30);
  const b60 = bucket(acc.d60);
  const b90 = bucket(acc.d90);
  // Cumulative rows add the displayed bucket values, so the table adds up on screen.
  const plus = (...bs: StockBucket[]): StockBucket => ({
    batchCount: bs.reduce((a, b) => a + b.batchCount, 0),
    quantity: qty(bs.reduce((a, b) => a.plus(b.quantity), new Decimal(0))),
    valueAtCost: money(bs.reduce((a, b) => a.plus(b.valueAtCost), new Decimal(0)))
  });

  const lowRes = await db.query(
    `
    SELECT p.id, p.name, ${CATEGORY} AS category, p.reorder_level::text AS reorder_level,
           COALESCE(sum(b.current_quantity) FILTER (WHERE ${sellableSql('b', '$1::date')}), 0)::text AS stock,
           ROUND(COALESCE(sum(b.current_quantity * b.cost_price) FILTER (WHERE ${sellableSql('b', '$1::date')}), 0), 2)::text AS value
    FROM products p
    LEFT JOIN batches b ON b.product_id = p.id AND b.is_active
    WHERE p.is_active
    GROUP BY p.id
    HAVING COALESCE(sum(b.current_quantity) FILTER (WHERE ${sellableSql('b', '$1::date')}), 0) <= p.reorder_level
    ORDER BY COALESCE(sum(b.current_quantity) FILTER (WHERE ${sellableSql('b', '$1::date')}), 0) - p.reorder_level, p.name
    `,
    [asOf]
  );
  const lowProducts: LowStockProduct[] = lowRes.rows.map((r) => ({
    productId: r.id,
    name: r.name,
    category: r.category,
    stockOnHand: qty(D(r.stock)),
    reorderLevel: qty(D(r.reorder_level)),
    valueAtCost: money(D(r.value))
  }));

  return {
    asOf,
    expiring: { days0to30: b30, days31to60: b60, days61to90: b90 },
    cumulative: { within30: plus(b30), within60: plus(b30, b60), within90: plus(b30, b60, b90) },
    expired: bucket(acc.expired),
    lowStock: {
      productCount: lowProducts.length,
      outOfStockCount: lowProducts.filter((p) => D(p.stockOnHand).isZero()).length,
      valueAtCost: money(lowProducts.reduce((a, p) => a.plus(p.valueAtCost), new Decimal(0))),
      products: lowProducts
    },
    expiringBatches,
    expiredBatches
  };
}

/**
 * Current stock value at cost and at MRP, by category (all active batches with stock,
 * expired included; the expired part is shown separately).
 *
 * @param options `{ today? }` (only decides which batches count as expired)
 * @throws ReportParamsError on invalid options.
 */
export async function getStockValuation(options: AsOfOptions = {}, db: Queryable = pool): Promise<StockValuationReport> {
  const { today } = parseOptions(asOfSchema, options);
  const asOf = await currentDate(db, today);
  const { rows } = await db.query(
    `
    SELECT ${CATEGORY}                                              AS category,
           count(DISTINCT b.product_id)::int                        AS products,
           count(*)::int                                            AS batches,
           sum(b.current_quantity)::text                            AS qty,
           ROUND(sum(b.current_quantity * b.cost_price), 2)::text   AS cost,
           ROUND(sum(b.current_quantity * b.mrp), 2)::text          AS mrp,
           ROUND(COALESCE(sum(b.current_quantity * b.cost_price) FILTER (WHERE ${expiredSql('b', '$1::date')}), 0), 2)::text AS expired
    FROM batches b
    JOIN products p ON p.id = b.product_id
    WHERE b.is_active AND b.current_quantity > 0
    GROUP BY 1
    `,
    [asOf]
  );
  const categories: CategoryValuation[] = rows.map((r) => ({
    category: r.category,
    productCount: r.products,
    batchCount: r.batches,
    quantity: qty(D(r.qty)),
    valueAtCost: r.cost,
    valueAtMrp: r.mrp,
    expiredValueAtCost: r.expired
  }));
  categories.sort((a, b) => D(b.valueAtCost).comparedTo(a.valueAtCost) || a.category.localeCompare(b.category));
  const sum = (pick: (c: CategoryValuation) => string) => categories.reduce((a, c) => a.plus(pick(c)), new Decimal(0));
  const queue = async (status: string) =>
    (
      await db.query(
        `SELECT count(*)::int AS n, COALESCE(sum(quantity), 0)::text AS qty,
                COALESCE(ROUND(sum(quantity * unit_cost), 2), 0)::numeric(14,2)::text AS cost
         FROM pending_supplier_returns WHERE status = $1`,
        [status]
      )
    ).rows[0];
  const pending = await queue('pending');
  const sent = await queue('sent_to_supplier');
  // Noon UTC is the same calendar date in Colombo.
  const { groups } = await getExpirySummary(db, new Date(`${asOf}T12:00:00Z`));
  return {
    asOf,
    categories,
    awaitingSupplierReturn: { itemCount: pending.n, quantity: qty(D(pending.qty)), valueAtCost: pending.cost },
    awaitingSupplierCredit: { itemCount: sent.n, quantity: qty(D(sent.qty)), valueAtCost: sent.cost },
    expiryReturnWindow: {
      batchCount: groups.return_window.batchCount + groups.urgent.batchCount,
      urgentCount: groups.urgent.batchCount,
      valueAtCost: money(D(groups.return_window.valueAtCost).plus(groups.urgent.valueAtCost))
    },
    totals: {
      productCount: categories.reduce((a, c) => a + c.productCount, 0),
      batchCount: categories.reduce((a, c) => a + c.batchCount, 0),
      quantity: qty(sum((c) => c.quantity)),
      valueAtCost: money(sum((c) => c.valueAtCost)),
      valueAtMrp: money(sum((c) => c.valueAtMrp)),
      expiredValueAtCost: money(sum((c) => c.expiredValueAtCost))
    }
  };
}
