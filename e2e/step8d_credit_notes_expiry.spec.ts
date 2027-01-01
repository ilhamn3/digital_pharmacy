import { test, expect, Page, APIRequestContext } from '@playwright/test';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';

/**
 * Step 8d: one credit note covering three returned shipments, and the near-expiry list.
 * The fixtures (a supplier with a balance, batches near expiry, sales dated 15 days ago) cannot be made
 * through the UI, so they are inserted into pharmacy_test, the database playwright.config.ts uses.
 */
const pool = new Pool({
  connectionString: process.env.E2E_DATABASE_URL || 'postgres://pharmacy_app:pharmacy_app_pass@localhost:5433/pharmacy_test'
});
test.afterAll(() => pool.end());

const API = 'http://localhost:4000/api/v1';

/** Calendar date `n` days from today in Colombo. */
function colomboDate(n: number): string {
  const d = new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date())}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

async function loginAs(page: Page, username: string) {
  await page.goto('/');
  await page.fill('input[placeholder*="cashier"]', username);
  await page.fill('input[placeholder="••••••••"]', 'password123');
  await page.click('button:has-text("Sign In")');
  await expect(page.getByText('POS Billing')).toBeVisible();
}

async function token(request: APIRequestContext, username: string) {
  const res = await request.post(`${API}/auth/login`, { data: { username, password: 'password123' } });
  const body = await res.json();
  return { headers: { Authorization: `Bearer ${body.accessToken}` }, userId: body.user.id as string };
}

async function createSupplier(name: string, balance: string): Promise<string> {
  return (await pool.query(`INSERT INTO suppliers (name, outstanding_balance, is_active) VALUES ($1, $2, true) RETURNING id`, [name, balance])).rows[0].id;
}

async function createBatch(userId: string, supplierId: string, name: string, batchNo: string, days: number) {
  const productId = (
    await pool.query(
      `INSERT INTO products (name, barcode, category, unit, pack_size, is_rx_required, is_active) VALUES ($1, $2, 'E2E', 'tablet', 1, false, true) RETURNING id`,
      [name, randomUUID()]
    )
  ).rows[0].id as string;
  const batchId = (
    await pool.query(
      `INSERT INTO batches (product_id, supplier_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, $4, 5, 20, 10, 0, true) RETURNING id`,
      [productId, supplierId, batchNo, colomboDate(days)]
    )
  ).rows[0].id as string;
  await pool.query(
    `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by) VALUES ($1, 'opening_stock', 10, 'initial_seed', $1, $2)`,
    [batchId, userId]
  );
  return { productId, batchId };
}

test.describe('Step 8d: credit notes and near-expiry returns', () => {
  test('three returns are sent and covered by ONE credit note: one ledger entry, no second credit', async ({ page, request }, testInfo) => {
    const suffix = Date.now();
    const { headers, userId } = await token(request, 'admin');
    const supplierName = `E2E Credit Supplier ${suffix}`;
    const supplierId = await createSupplier(supplierName, '1000.00');

    const shipments: { id: string; no: string }[] = [];
    for (let i = 0; i < 3; i++) {
      const { productId, batchId } = await createBatch(userId, supplierId, `E2E Late ${suffix}-${i}`, `E2L${i}`, 900);
      const c = await pool.connect();
      let saleId = '';
      let saleItemId = '';
      try {
        await c.query('BEGIN');
        saleId = (
          await c.query(
            `INSERT INTO sales (bill_no, cashier_id, subtotal, discount_amount, total_amount, paid_amount, tendered_amount, change_amount, balance_due, payment_status, status, created_at)
             VALUES ($1, $2, 40, 0, 40, 40, 40, 0, 0, 'paid', 'completed', $3) RETURNING id`,
            [`E2E-${suffix}-${i}`, userId, `${colomboDate(-15)}T12:00:00+05:30`]
          )
        ).rows[0].id;
        saleItemId = (
          await c.query(
            `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_selling_price, discount_amount, line_total, unit_cost_price)
             VALUES ($1, $2, $3, 2, 20, 0, 40, 5) RETURNING id`,
            [saleId, productId, batchId]
          )
        ).rows[0].id;
        await c.query(`INSERT INTO payments (sale_id, payment_type, amount) VALUES ($1, 'cash', 40)`, [saleId]);
        await c.query('COMMIT');
      } finally {
        c.release();
      }
      const ret = await request.post(`${API}/sales/${saleId}/returns`, {
        headers,
        data: { idempotencyKey: randomUUID(), refundMethod: 'cash', reason: 'Customer return', lateReturnReason: 'Late', items: [{ saleItemId, quantity: 2 }] }
      });
      expect(ret.status()).toBe(201);
      const pending = await pool.query(`SELECT id FROM pending_supplier_returns WHERE batch_id = $1`, [batchId]);
      const sent = await request.post(`${API}/supplier-returns/pending/send`, {
        headers,
        data: { pendingIds: [pending.rows[0].id], supplierId, reason: 'Late return', idempotencyKey: randomUUID() }
      });
      expect(sent.status()).toBe(201);
      const sr = (await sent.json()).supplierReturn;
      shipments.push({ id: sr.id, no: sr.returnNo });
    }
    const ledger = () =>
      pool.query(`SELECT entry_type, amount::text, balance_after::text, ref_type FROM supplier_ledger WHERE supplier_id = $1`, [supplierId]).then((r) => r.rows);
    expect(await ledger()).toEqual([]);

    await loginAs(page, 'admin');
    await page.getByRole('button', { name: /Return to Supplier/ }).click();
    await expect(page.getByTestId('pending-summary')).toBeVisible();
    await page.getByRole('combobox').filter({ hasText: 'Sent, awaiting credit' }).selectOption('sent_to_supplier');
    await expect(page.getByTestId('awaiting-credit')).toContainText(shipments[0].no);
    await page.screenshot({ path: testInfo.outputPath('late-returns-tab.png') });
    await page.getByRole('tab', { name: 'Credit notes' }).click();
    await page.getByLabel('Credit note supplier').selectOption({ label: supplierName });
    await page.getByLabel('Credit note number').fill(`CN-${suffix}`);
    await page.getByLabel('Credit note date').fill(colomboDate(-2));
    await page.getByLabel('Credit note total').fill('28.50');
    for (const s of shipments) await page.getByLabel(`Cover ${s.no}`).check();
    await expect(page.getByTestId('allocation-difference')).toContainText('Rs. 1.50 more than the note total');
    await page.screenshot({ path: testInfo.outputPath('credit-note-form.png') });
    await page.getByLabel(`Amount for ${shipments[2].no}`).fill('8.50');
    await expect(page.getByTestId('allocation-difference')).toHaveCount(0);
    await page.getByRole('button', { name: 'Save credit note' }).click();
    await expect(page.getByText(`Credit note CN-${suffix} for Rs. 28.50 recorded against 3 return(s)`)).toBeVisible();
    await expect(page.getByText('No return to this supplier is waiting for a credit.')).toBeVisible();
    const row = page.getByTestId('credit-note-history').locator('tbody tr', { hasText: `CN-${suffix}` });
    for (const s of shipments) await expect(row).toContainText(s.no);

    // ONE ledger entry, and the balance fell by the note total.
    expect(await ledger()).toEqual([{ entry_type: 'return_debit', amount: '-28.50', balance_after: '971.50', ref_type: 'supplier_credit_note' }]);

    // Neither path can credit one of these returns again.
    const single = await request.post(`${API}/supplier-returns/pending/credit`, {
      headers,
      data: { supplierReturnId: shipments[0].id, amount: '10.00', reference: 'again', idempotencyKey: randomUUID() }
    });
    expect([single.status(), (await single.json()).error]).toEqual([409, 'ALREADY_CREDITED']);
    const second = await request.post(`${API}/supplier-credit-notes`, {
      headers,
      data: {
        supplierId, creditNoteNumber: `CN2-${suffix}`, creditNoteDate: colomboDate(0), totalAmount: '10.00', idempotencyKey: randomUUID(),
        allocations: [{ supplierReturnId: shipments[0].id, amount: '10.00' }]
      }
    });
    expect([second.status(), (await second.json()).error]).toEqual([409, 'ALREADY_CREDITED']);
    expect(await ledger()).toHaveLength(1);

    // The supplier's ledger shows the note and the new balance.
    await page.getByRole('button', { name: 'Suppliers', exact: true }).click();
    await page.getByPlaceholder('Search supplier name or phone...').fill(supplierName);
    const supplierRow = page.locator('tbody tr', { hasText: supplierName });
    await expect(supplierRow).toContainText('971.50');
    await supplierRow.getByRole('button', { name: 'Ledger' }).click();
    await expect(page.getByText(`Credit note CN-${suffix} (${colomboDate(-2)})`)).toBeVisible();
  });

  test('expiring list groups batches at 95, 85, 65, 55 and -1 days, and returns one to the supplier', async ({ page, request }, testInfo) => {
    const suffix = Date.now();
    const { userId } = await token(request, 'admin');
    const supplierName = `E2E Expiry Supplier ${suffix}`;
    const supplierId = await createSupplier(supplierName, '500.00');
    for (const days of [95, 85, 65, 55, -1]) await createBatch(userId, supplierId, `E2E Exp ${suffix} at ${days}`, `EXP${days}`, days);

    await loginAs(page, 'pharmacist');
    await expect(page.getByTestId('expiring-returns-badge')).toBeVisible();
    await expect(page.getByTestId('expiry-banner')).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('banner.png') });
    await page.getByRole('button', { name: 'View expiring stock' }).click();
    await page.getByLabel('Filter by supplier').selectOption({ label: supplierName });

    const table = page.getByTestId('expiring-table');
    await expect(table.locator('tbody tr')).toHaveCount(4);
    for (const [days, label] of [[85, 'Return window'], [65, 'Urgent: return now'], [55, 'Past return deadline'], [-1, 'Expired']] as const) {
      await expect(table.locator('tbody tr', { hasText: `E2E Exp ${suffix} at ${days}` })).toContainText(label);
    }
    await expect(table).not.toContainText(`at 95`);
    await expect(table.getByRole('button', { name: 'Create supplier return' })).toHaveCount(2);
    await page.screenshot({ path: testInfo.outputPath('expiring-soon.png') });

    await table.locator('tbody tr', { hasText: `at 65` }).getByRole('button', { name: 'Create supplier return' }).click();
    await expect(page.getByLabel('Return quantity')).toHaveValue('10.00');
    await page.screenshot({ path: testInfo.outputPath('create-return.png') });
    await page.getByRole('button', { name: 'Create return', exact: true }).click();
    await expect(page.getByText(/Return SRET-\S+ created/)).toBeVisible();
    await expect(table.locator('tbody tr')).toHaveCount(3);
    const s = await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [supplierId]);
    expect(s.rows[0].b).toBe('500.00'); // the stock left, the balance waits for the credit note

    // Stage 2: the supplier confirms less than cost; the balance falls by the confirmed amount.
    const returnNo = (await page.getByText(/Return SRET-\S+ created/).textContent())!.match(/SRET-\S+/)![0];
    await page.getByRole('button', { name: 'Suppliers', exact: true }).click();
    await page.getByPlaceholder('Search supplier name or phone...').fill(supplierName);
    const supplierRow = page.locator('tbody tr', { hasText: supplierName });
    await expect(supplierRow).toContainText('500.00');
    await expect(supplierRow.getByTestId('awaiting-credit-cell')).toContainText('Rs. 50.00');
    await page.screenshot({ path: testInfo.outputPath('supplier-awaiting-credit.png') });
    await page.getByRole('button', { name: /Return to Supplier/ }).click();
    await page.getByRole('tab', { name: 'Credit notes' }).click();
    await page.getByLabel('Credit note supplier').selectOption({ label: supplierName });
    await page.getByLabel('Credit note number').fill(`CNS-${suffix}`);
    await page.getByLabel('Credit note date').fill(colomboDate(0));
    await page.getByLabel('Credit note total').fill('42.00');
    await page.getByLabel(`Cover ${returnNo}`).check();
    await page.getByLabel(`Amount for ${returnNo}`).fill('42.00');
    await page.getByRole('button', { name: 'Save credit note' }).click();
    await expect(page.getByText(`Credit note CNS-${suffix} for Rs. 42.00 recorded`)).toBeVisible();
    await page.getByRole('tab', { name: 'Returns from stock' }).click();
    await page.getByLabel('Credit status').selectOption('credited');
    await expect(page.getByTestId('stock-returns-table').locator('tbody tr', { hasText: returnNo })).toContainText('Rs. 8.00 below cost');
    await page.screenshot({ path: testInfo.outputPath('stock-returns.png') });
    const led = await pool.query(`SELECT amount::text, balance_after::text, ref_type FROM supplier_ledger WHERE supplier_id = $1`, [supplierId]);
    expect(led.rows).toEqual([{ amount: '-42.00', balance_after: '458.00', ref_type: 'supplier_credit_note' }]);
  });

  test('cashier sees no badge, banner, page or API data', async ({ page, request }) => {
    const { headers } = await token(request, 'cashier');
    for (const path of ['/supplier-returns/expiring', '/supplier-returns/expiring/summary', '/supplier-credit-notes']) {
      expect((await request.get(`${API}${path}`, { headers })).status(), path).toBe(403);
    }
    await loginAs(page, 'cashier');
    await expect(page.getByTestId('expiring-returns-badge')).toHaveCount(0);
    await expect(page.getByTestId('expiry-banner')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Return to Supplier/ })).toHaveCount(0);
  });
});
