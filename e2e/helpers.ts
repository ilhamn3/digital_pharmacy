import { Pool } from 'pg';
import { randomUUID } from 'crypto';

/** YYYY-MM-DD, `days` after today's Asia/Colombo date. */
export function colomboDate(days = 0): string {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
  return new Date(Date.parse(`${today}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export const createPool = () =>
  new Pool({
    connectionString: process.env.E2E_DATABASE_URL || 'postgres://pharmacy_app:pharmacy_app_pass@localhost:5433/pharmacy_test'
  });

/** A product at Rs. 20.00 with 10 units in each batch. `batches` = [batch number, days until expiry]. */
export async function createProduct(pool: Pool, name: string, batches: [string, number][]) {
  const productId = (
    await pool.query(
      `INSERT INTO products (name, barcode, category, unit, pack_size, is_rx_required, is_active) VALUES ($1, $2, 'E2E', 'tablet', 1, false, true) RETURNING id`,
      [name, randomUUID()]
    )
  ).rows[0].id as string;
  for (const [batchNo, days] of batches) {
    await pool.query(
      `WITH b AS (
         INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
         VALUES ($1, $2, (NOW() AT TIME ZONE 'Asia/Colombo')::date + $3::int, 5, 20, 10, 0, true) RETURNING id)
       SELECT id FROM b`,
      [productId, batchNo, days]
    );
    await pool.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
       SELECT b.id, 'opening_stock', 10, 'initial_seed', b.id, u.id FROM batches b, users u WHERE b.product_id = $1 AND b.batch_no = $2 AND u.username = 'admin'`,
      [productId, batchNo]
    );
  }
  return productId;
}
