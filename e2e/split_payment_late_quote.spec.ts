import { test, expect } from '@playwright/test';
import { createPool, createProduct } from './helpers.js';

/** The price check (quote) runs in the background; the cashier can type before it answers. */
const pool = createPool();
test.afterAll(() => pool.end());

test('a quote that arrives late does not overwrite split amounts the cashier typed', async ({ page }) => {
  const name = `E2E LateQuote ${Date.now()}`;
  // The expired batch makes the quote carry a notice, which shows when the dialog has applied it.
  const productId = await createProduct(pool, name, [['LATE-OLD', 0], ['LATE-NEW', 300]]);

  let releaseQuote = () => {};
  const released = new Promise<void>((resolve) => (releaseQuote = resolve));
  await page.route('**/api/v1/sales/quote', async (route) => {
    await released;
    await route.continue();
  });

  await page.goto('/');
  await page.fill('input[placeholder*="cashier"]', 'cashier');
  await page.fill('input[placeholder="••••••••"]', 'password123');
  await page.click('button:has-text("Sign In")');
  await page.getByPlaceholder(/Scan barcode/).fill(name);
  await page.getByRole('option', { name: new RegExp(name) }).click();
  await expect(page.locator('tbody tr').filter({ hasText: name })).toHaveCount(1);

  const quoteRequested = page.waitForRequest('**/api/v1/sales/quote');
  await page.getByRole('button', { name: /Pay \/ Checkout/i }).click();
  await quoteRequested;
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: /Split \/ Partial Payment/i }).click();
  const cash = dialog.getByTestId('split-amount-0');
  const card = dialog.getByTestId('split-amount-1');
  await expect(cash).toHaveValue('20');

  // One row only is the case that used to be overwritten; the card row is added after the quote.
  await cash.fill('5');
  const notice = dialog.getByText(/not selling batch LATE-OLD.*Using batch LATE-NEW/);
  await expect(notice).toHaveCount(0);
  releaseQuote();
  await expect(notice).toBeVisible();
  await expect(cash).toHaveValue('5');

  await dialog.getByRole('button', { name: /Add Another Payment Method/i }).click();
  await card.fill('15');
  await dialog.getByRole('button', { name: /Confirm & Print Receipt/i }).click();
  await expect(page.getByText('Receipt Preview')).toBeVisible();

  const payments = await pool.query(
    `SELECT p.payment_type::text AS type, p.amount::text, s.tendered_amount::text AS tendered, s.change_amount::text AS change
     FROM payments p JOIN sales s ON s.id = p.sale_id
     WHERE s.id IN (SELECT sale_id FROM sale_items WHERE product_id = $1) ORDER BY p.payment_type::text`,
    [productId]
  );
  expect(payments.rows).toEqual([
    { type: 'card', amount: '15.00', tendered: '20.00', change: '0.00' },
    { type: 'cash', amount: '5.00', tendered: '20.00', change: '0.00' }
  ]);
});
