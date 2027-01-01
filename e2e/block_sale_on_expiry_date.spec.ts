import { test, expect, Page } from '@playwright/test';
import { Pool } from 'pg';
import { randomUUID } from 'crypto';

/** A batch on its expiry date is never sold; the till says so and names the batch used instead. */
const pool = new Pool({
  connectionString: process.env.E2E_DATABASE_URL || 'postgres://pharmacy_app:pharmacy_app_pass@localhost:5433/pharmacy_test'
});
test.afterAll(() => pool.end());

async function createProduct(name: string, batches: [string, number][]) {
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

async function search(page: Page, name: string) {
  await page.getByPlaceholder(/Scan barcode/).fill(name);
  await expect(page.getByRole('option', { name: new RegExp(name) })).toBeVisible();
}

test('the till refuses stock on its expiry date and names the later batch it uses instead', async ({ page }, testInfo) => {
  const n = Date.now();
  const only = `E2E OnlyToday ${n}`;
  const mixed = `E2E Mixed ${n}`;
  await createProduct(only, [['ONLY-TODAY', 0]]);
  const mixedId = await createProduct(mixed, [['MIX-TODAY', 0], ['MIX-NEXT', 300]]);

  await page.goto('/');
  await page.fill('input[placeholder*="cashier"]', 'cashier');
  await page.fill('input[placeholder="••••••••"]', 'password123');
  await page.click('button:has-text("Sign In")');
  await expect(page.getByPlaceholder(/Scan barcode/)).toBeVisible();

  await search(page, only);
  await expect(page.getByText('Only expired stock left')).toBeVisible();
  await page.getByRole('option', { name: new RegExp(only) }).click();
  await expect(page.getByText(/cannot be sold\. The only stock left is batch ONLY-TODAY \(expires today/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('only-expired.png') });

  await search(page, mixed);
  await page.getByRole('option', { name: new RegExp(mixed) }).click();
  await expect(page.getByText(/not selling batch MIX-TODAY \(expires today.*Using batch MIX-NEXT/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('skipped-batch.png') });

  const pay = page.getByRole('button', { name: /Pay \/ Checkout/i });
  await pay.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/not selling batch MIX-TODAY.*Using batch MIX-NEXT/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('payment-notice.png') });
  await dialog.getByRole('button', { name: /Confirm & Print Receipt/i }).click();
  await expect
    .poll(async () => (await pool.query(`SELECT batch_no, current_quantity::text AS q FROM batches WHERE product_id = $1 ORDER BY batch_no`, [mixedId])).rows)
    .toEqual([{ batch_no: 'MIX-NEXT', q: '9.00' }, { batch_no: 'MIX-TODAY', q: '10.00' }]);
});
