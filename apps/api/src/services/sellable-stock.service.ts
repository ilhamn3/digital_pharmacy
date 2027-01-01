/**
 * The ONE rule that decides which stock may be sold or dispensed. Every FEFO query, stock count,
 * report and the sales-history seed uses it, so they cannot disagree.
 *
 *   expired  : expiry date <= today               (a batch is NOT sold on its expiry date)
 *   sellable : active, in stock, and expiry date >= today + max(1, minimum shelf life)
 *
 * "today" is always the Asia/Colombo date, whatever the time zone of the server or the session.
 * The minimum shelf life is `inventory_settings.min_sellable_shelf_life_days` (default 0).
 *
 * The fragments hold no user input. `alias` is the alias of `batches` in the query.
 * No runtime imports: the development seed in db/seeds loads this file too.
 */
interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>;
}

/** The Colombo calendar date of an instant (default: now), as a SQL expression. */
export const colomboDateSql = (at = 'NOW()') => `((${at}) AT TIME ZONE 'Asia/Colombo')::date`;
const TODAY = colomboDateSql();

const MIN_SHELF_LIFE = `COALESCE((
  SELECT CASE WHEN jsonb_typeof(st.value->'min_sellable_shelf_life_days') = 'number'
              THEN LEAST(36500, GREATEST(0, floor((st.value->>'min_sellable_shelf_life_days')::numeric)))::int END
  FROM settings st WHERE st.key = 'inventory_settings'), 0)`;

export const expiredSql = (alias = 'b', today = TODAY) => `(${alias}.expiry_date <= ${today})`;

export const sellableSql = (alias = 'b', today = TODAY) =>
  `(${alias}.is_active AND ${alias}.current_quantity > 0 AND ${alias}.expiry_date >= ${today} + GREATEST(1, ${MIN_SHELF_LIFE}))`;

/** The same date rule for code that already holds YYYY-MM-DD dates (the sales-history seed). */
export function isSellableOn(expiryDate: string, date: string, minShelfLifeDays = 0): boolean {
  return daysBetween(date, expiryDate) >= Math.max(1, minShelfLifeDays);
}

/** Calendar days from one YYYY-MM-DD date to another. */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export interface BatchRef {
  batchNo: string;
  expiryDate: string;
}

/** Stock on the shelf that FEFO passed over. Holds no cost or supplier data, so a cashier may see it. */
export interface SkippedBatch extends BatchRef {
  reason: 'expired' | 'short_shelf_life';
  quantity: string;
  /** Zero or negative once expired. */
  daysToExpiry: number;
  minShelfLifeDays: number;
}

/** Active batches with stock that the rule refuses, per product, earliest expiry first. */
export async function loadSkippedBatches(db: Queryable, productIds: string[]): Promise<Map<string, SkippedBatch[]>> {
  const res = await db.query(
    `SELECT b.product_id, b.batch_no, b.expiry_date::text AS expiry_date, b.current_quantity::text AS quantity,
            ${expiredSql('b')} AS expired, (b.expiry_date - ${TODAY}) AS days, ${MIN_SHELF_LIFE} AS min_days
     FROM batches b
     WHERE b.product_id = ANY($1::uuid[]) AND b.is_active AND b.current_quantity > 0 AND NOT ${sellableSql('b')}
     ORDER BY b.expiry_date, b.id`,
    [productIds]
  );
  const map = new Map<string, SkippedBatch[]>();
  for (const r of res.rows) {
    const list = map.get(r.product_id) ?? [];
    list.push({
      batchNo: r.batch_no,
      expiryDate: r.expiry_date,
      reason: r.expired ? 'expired' : 'short_shelf_life',
      quantity: r.quantity,
      daysToExpiry: Number(r.days),
      minShelfLifeDays: Number(r.min_days)
    });
    map.set(r.product_id, list);
  }
  return map;
}

const MAX_NAMED = 3;
const join = (parts: string[]) =>
  parts.length > MAX_NAMED ? `${parts.slice(0, MAX_NAMED).join(', ')} and ${parts.length - MAX_NAMED} more` : parts.join(', ');

function describe(b: SkippedBatch): string {
  if (b.reason === 'short_shelf_life') {
    return `batch ${b.batchNo} (expires ${b.expiryDate}, under the minimum shelf life of ${b.minShelfLifeDays} days)`;
  }
  return b.daysToExpiry === 0 ? `batch ${b.batchNo} (expires today, ${b.expiryDate})` : `batch ${b.batchNo} (expired ${b.expiryDate})`;
}

/**
 * What the till tells the user about stock FEFO passed over, naming the skipped batches and the later
 * ones used instead. Null when nothing was skipped. With no `used` batch there is nothing left to sell.
 */
export function stockNotice(productName: string, skipped: SkippedBatch[], used: BatchRef[]): string | null {
  if (skipped.length === 0) return null;
  const refused = join(skipped.map(describe));
  if (used.length === 0) return `'${productName}' cannot be sold. The only stock left is ${refused}.`;
  const instead = join(used.map((b) => `batch ${b.batchNo} (expires ${b.expiryDate})`));
  return `'${productName}': not selling ${refused}. Using ${instead} instead.`;
}
