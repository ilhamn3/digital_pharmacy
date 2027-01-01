import Decimal from 'decimal.js';
import { pool } from '../db/pool.js';
import { getColomboDateFormatted } from '../utils/date.js';
import { Queryable } from './business-settings.service.js';
import { expiredSql } from './sellable-stock.service.js';
import { AWAITING_CREDIT_FROM } from './supplier-return-credit.service.js';

/**
 * Step 8d: near-expiry stock that must go back to the supplier.
 *
 * Suppliers accept returns only until `deadline` days before expiry, so stock is listed from
 * `start` days before expiry. This is a list only: nothing here changes selling. "Expired" is the
 * shared rule that also stops the sale (sellable-stock.service.ts).
 *
 *   return_window : urgent   <  days <= start
 *   urgent        : deadline <= days <= urgent
 *   past_deadline : 0        <  days <  deadline
 *   expired       : days <= 0
 *
 * "days" = expiry date - today's Asia/Colombo date. Only active batches with stock are listed.
 */
export const EXPIRY_GROUPS = ['return_window', 'urgent', 'past_deadline', 'expired'] as const;
export type ExpiryGroup = (typeof EXPIRY_GROUPS)[number];

export interface ReturnWindow {
  startDays: number;
  urgentDays: number;
  deadlineDays: number;
}

export const DEFAULT_RETURN_WINDOW: ReturnWindow = { startDays: 90, urgentDays: 70, deadlineDays: 60 };

/** settings key -> field. Each value is stored as `{ "days": n }`. */
export const RETURN_WINDOW_KEYS = {
  supplier_return_window_start_days: 'startDays',
  supplier_return_urgent_days: 'urgentDays',
  supplier_return_deadline_days: 'deadlineDays'
} as const;
export type ReturnWindowKey = keyof typeof RETURN_WINDOW_KEYS;

export const isReturnWindowKey = (key: string): key is ReturnWindowKey => Object.hasOwn(RETURN_WINDOW_KEYS, key);

/** start > urgent >= deadline >= 1. Returns a message, or null when valid. */
export function validateReturnWindow(w: ReturnWindow): string | null {
  if (w.deadlineDays < 1) return 'The return deadline must be at least 1 day.';
  if (w.urgentDays < w.deadlineDays) {
    return `Urgent days (${w.urgentDays}) cannot be less than the return deadline (${w.deadlineDays}).`;
  }
  if (w.startDays <= w.urgentDays) {
    return `The return window start (${w.startDays}) must be greater than urgent days (${w.urgentDays}).`;
  }
  return null;
}

function windowFromRows(rows: { key: string; value: any }[]): ReturnWindow {
  const w = { ...DEFAULT_RETURN_WINDOW };
  for (const r of rows) {
    const days = r.value?.days;
    if (isReturnWindowKey(r.key) && Number.isInteger(days)) w[RETURN_WINDOW_KEYS[r.key]] = days;
  }
  return w;
}

/** The global window. Falls back to 90/70/60 if the stored values are missing or inconsistent. */
export async function loadReturnWindow(db: Queryable = pool): Promise<ReturnWindow> {
  const res = await db.query(`SELECT key, value FROM settings WHERE key = ANY($1)`, [Object.keys(RETURN_WINDOW_KEYS)]);
  const w = windowFromRows(res.rows);
  return validateReturnWindow(w) ? { ...DEFAULT_RETURN_WINDOW } : w;
}

/**
 * The window that would result from changing one key. Locks the three rows (in key order), so two
 * concurrent edits of different keys cannot combine into an invalid window.
 */
export async function lockAndApplyReturnWindowChange(db: Queryable, key: ReturnWindowKey, days: number): Promise<ReturnWindow> {
  const res = await db.query(`SELECT key, value FROM settings WHERE key = ANY($1) ORDER BY key FOR UPDATE`, [
    Object.keys(RETURN_WINDOW_KEYS)
  ]);
  return { ...windowFromRows(res.rows), [RETURN_WINDOW_KEYS[key]]: days };
}

/**
 * Batches in any group, classified with the supplier's own window when it has one. Parameters:
 * $1 today, $2 start, $3 urgent, $4 deadline, $5 supplier id or NULL, $6 only batches without a supplier.
 *
 * Override rules (always give start > urgent >= deadline, whatever the owner later sets globally):
 *   deadline = supplier's, else global
 *   start    = supplier's, else global; never below deadline + 1
 *   urgent   = deadline + the global (urgent - deadline) gap; never above start - 1
 */
const CLASSIFIED = `
  WITH base AS (
    SELECT b.id, b.batch_no, b.product_id, p.name AS product_name, b.expiry_date,
           (b.expiry_date - $1::date) AS days, b.current_quantity, b.cost_price,
           b.supplier_id, s.name AS supplier_name,
           (s.return_deadline_days IS NOT NULL OR s.return_window_start_days IS NOT NULL) AS has_override,
           COALESCE(s.return_deadline_days, $4::int) AS deadline_days,
           GREATEST(COALESCE(s.return_window_start_days, $2::int), COALESCE(s.return_deadline_days, $4::int) + 1) AS start_days
    FROM batches b
    JOIN products p ON p.id = b.product_id
    LEFT JOIN suppliers s ON s.id = b.supplier_id
    WHERE b.is_active AND b.current_quantity > 0
      AND ($5::uuid IS NULL OR b.supplier_id = $5::uuid)
      AND (NOT $6::boolean OR b.supplier_id IS NULL)
  ),
  windowed AS (
    SELECT base.*, LEAST(deadline_days + ($3::int - $4::int), start_days - 1) AS urgent_days
    FROM base WHERE days <= start_days
  ),
  classified AS (
    SELECT windowed.*,
           CASE WHEN ${expiredSql('windowed', '$1::date')} THEN 'expired'
                WHEN days < deadline_days THEN 'past_deadline'
                WHEN days <= urgent_days THEN 'urgent'
                ELSE 'return_window' END AS grp
    FROM windowed
  )
`;

export interface ExpiryGroupTotal {
  batchCount: number;
  quantity: string;
  /** ROUND(SUM(quantity x cost), 2): rounded once per group. */
  valueAtCost: string;
}

export interface ExpiringBatch {
  batchId: string;
  batchNo: string;
  productId: string;
  productName: string;
  expiryDate: string;
  daysToExpiry: number;
  group: ExpiryGroup;
  /** Days left until the supplier stops accepting it (0 = last day); negative once past. */
  daysToReturnDeadline: number;
  quantity: string;
  unitCost: string;
  valueAtCost: string;
  supplierId: string | null;
  supplierName: string | null;
  /** No supplier on the batch (opening stock): the global window was used. */
  supplierMissing: boolean;
  usesSupplierOverride: boolean;
  window: ReturnWindow;
  /** Units of this batch are in a supplier return that is not finished: in the late-return queue, or returned from stock and not credited yet. */
  supplierReturnOpen: boolean;
  /** Units already returned to the supplier straight from this batch's stock. */
  quantityAlreadyReturned: string;
}

export interface ExpiringStockReport {
  asOf: string;
  settings: ReturnWindow;
  groups: Record<ExpiryGroup, ExpiryGroupTotal>;
  total: number;
  limit: number;
  offset: number;
  items: ExpiringBatch[];
}

export interface ExpiringStockOptions {
  supplierId?: string;
  withoutSupplier?: boolean;
  group?: ExpiryGroup;
  limit?: number;
  offset?: number;
  /** 'expiry' (default): soonest expiry first. 'urgency': what still can be acted on first. */
  order?: 'expiry' | 'urgency';
  /** The instant treated as "now"; only its Colombo date matters. */
  now?: Date;
}

const ORDER_BY = {
  expiry: 'days, batch_no, id',
  // Urgent, then return window (each by days left to the supplier deadline), then past deadline and
  // expired: a pile of old expired stock must not push returnable stock out of a capped list.
  urgency: `CASE grp WHEN 'urgent' THEN 0 WHEN 'return_window' THEN 1 WHEN 'past_deadline' THEN 2 ELSE 3 END,
            CASE WHEN grp IN ('urgent', 'return_window') THEN days - deadline_days ELSE days END, batch_no, id`
};

const baseParams = (today: string, w: ReturnWindow, o: ExpiringStockOptions) => [
  today,
  w.startDays,
  w.urgentDays,
  w.deadlineDays,
  o.supplierId ?? null,
  o.withoutSupplier ?? false
];

async function groupTotals(db: Queryable, params: unknown[]): Promise<Record<ExpiryGroup, ExpiryGroupTotal>> {
  const res = await db.query(
    `${CLASSIFIED}
     SELECT grp, COUNT(*)::int AS n, SUM(current_quantity)::text AS qty,
            ROUND(SUM(current_quantity * cost_price), 2)::text AS cost
     FROM classified GROUP BY grp`,
    params
  );
  const groups = Object.fromEntries(
    EXPIRY_GROUPS.map((g) => [g, { batchCount: 0, quantity: '0.00', valueAtCost: '0.00' }])
  ) as Record<ExpiryGroup, ExpiryGroupTotal>;
  for (const r of res.rows) {
    groups[r.grp as ExpiryGroup] = {
      batchCount: r.n,
      quantity: new Decimal(r.qty).toFixed(2),
      valueAtCost: new Decimal(r.cost).toFixed(2)
    };
  }
  return groups;
}

/** Counts per group, for the nav badge, the banner and the stock valuation report. */
export async function getExpirySummary(db: Queryable = pool, now: Date = new Date()) {
  const asOf = getColomboDateFormatted(now);
  const settings = await loadReturnWindow(db);
  const groups = await groupTotals(db, baseParams(asOf, settings, {}));
  return {
    asOf,
    settings,
    groups,
    /** Returnable now: return window + urgent. */
    badgeCount: groups.return_window.batchCount + groups.urgent.batchCount,
    urgentCount: groups.urgent.batchCount
  };
}

/** Group totals always cover every group of the chosen supplier; `group` and paging only filter `items`. */
export async function getExpiringStock(options: ExpiringStockOptions = {}, db: Queryable = pool): Promise<ExpiringStockReport> {
  const limit = options.limit ?? 100;
  const offset = options.offset ?? 0;
  const asOf = getColomboDateFormatted(options.now ?? new Date());
  const settings = await loadReturnWindow(db);
  const params = baseParams(asOf, settings, options);
  const groups = await groupTotals(db, params);

  const res = await db.query(
    `${CLASSIFIED},
     page AS (
       SELECT classified.*, ROW_NUMBER() OVER (ORDER BY ${ORDER_BY[options.order ?? 'expiry']}) AS rn
       FROM classified WHERE ($7::text IS NULL OR grp = $7::text)
       ORDER BY rn LIMIT $8 OFFSET $9
     )
     SELECT page.*, page.expiry_date::text AS expiry, page.current_quantity::text AS qty, page.cost_price::text AS cost,
            ROUND(page.current_quantity * page.cost_price, 2)::text AS value,
            EXISTS (SELECT 1 FROM pending_supplier_returns psr
                    WHERE psr.batch_id = page.id AND psr.status IN ('pending', 'sent_to_supplier'))
            OR EXISTS (SELECT 1 ${AWAITING_CREDIT_FROM} AND sri.batch_id = page.id) AS return_open,
            COALESCE((SELECT SUM(sri.quantity) FROM supplier_return_items sri
                      WHERE sri.batch_id = page.id AND sri.pending_supplier_return_id IS NULL), 0)::text AS returned_qty
     FROM page ORDER BY rn`,
    [...params, options.group ?? null, limit, offset]
  );

  return {
    asOf,
    settings,
    groups,
    total: options.group
      ? groups[options.group].batchCount
      : EXPIRY_GROUPS.reduce((n, g) => n + groups[g].batchCount, 0),
    limit,
    offset,
    items: res.rows.map((r) => ({
      batchId: r.id,
      batchNo: r.batch_no,
      productId: r.product_id,
      productName: r.product_name,
      expiryDate: r.expiry,
      daysToExpiry: Number(r.days),
      group: r.grp,
      daysToReturnDeadline: Number(r.days) - Number(r.deadline_days),
      quantity: new Decimal(r.qty).toFixed(2),
      unitCost: new Decimal(r.cost).toFixed(4),
      valueAtCost: new Decimal(r.value).toFixed(2),
      supplierId: r.supplier_id,
      supplierName: r.supplier_name,
      supplierMissing: r.supplier_id === null,
      usesSupplierOverride: r.has_override === true,
      window: { startDays: Number(r.start_days), urgentDays: Number(r.urgent_days), deadlineDays: Number(r.deadline_days) },
      supplierReturnOpen: r.return_open,
      quantityAlreadyReturned: new Decimal(r.returned_qty).toFixed(2)
    }))
  };
}
