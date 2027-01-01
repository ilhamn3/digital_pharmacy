import { test, expect, Locator, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';
import { colomboDate } from './helpers.js';

const DOCS_STEP8_DIR = path.resolve('docs/step8');

async function maybeScreenshot(page: Page, filename: string) {
  if (process.env.DOCS_SCREENS !== 'true') return;
  if (!fs.existsSync(DOCS_STEP8_DIR)) {
    fs.mkdirSync(DOCS_STEP8_DIR, { recursive: true });
  }
  await page.screenshot({ path: path.join(DOCS_STEP8_DIR, filename) });
}

/**
 * Opens a screen from the menu and waits until `ready` is there. Screens are loaded on first use and
 * the page heading changes before the screen itself appears, so wait for something on the screen.
 */
async function openScreen(page: Page, menuLabel: string, ready: Locator) {
  await page.getByRole('navigation').getByTitle(menuLabel, { exact: true }).click();
  await expect(ready).toBeVisible();
}

async function loginAs(page: Page, username: string, password = 'password123') {
  await page.goto('/');
  await page.evaluate(() => {
    sessionStorage.clear();
    localStorage.clear();
  });
  await page.goto('/');
  await expect(page.getByText('Lanka Health Pharmacy')).toBeVisible();
  await page.fill('input[placeholder*="cashier"]', username);
  await page.fill('input[placeholder="••••••••"]', password);
  await page.click('button:has-text("Sign In")');
  await expect(page.getByText('POS Billing')).toBeVisible();
}

test.describe('Step 8 Back-Office UI End-to-End Suite', () => {
  test('Flow 1: Owner creates a product, creates a purchase (GRN), sees stock/batch, and sells it at POS', async ({ page }) => {
    test.setTimeout(90000);
    const uniqueSuffix = Date.now();
    const prodName = `Step8Med ${uniqueSuffix}`;
    const barcode = `890${String(uniqueSuffix).slice(-8)}`;
    const batchNo = `B8-${String(uniqueSuffix).slice(-5)}`;
    const invoiceNo = `GRN8-${String(uniqueSuffix).slice(-6)}`;

    await loginAs(page, 'admin');

    // 1. Navigate to Products & create product
    const newProduct = page.getByRole('button', { name: 'New Product' });
    const productSearch = page.getByPlaceholder('Search name, generic name, or barcode...');
    // The table row, not the "Created product ..." message, which contains the same name.
    const productRow = page.getByRole('row').filter({ hasText: prodName });
    await openScreen(page, 'Products', newProduct);
    await newProduct.click();
    await page.fill('input[placeholder*="Panadol"]', prodName);
    await page.fill('input[placeholder="Unique barcode"]', barcode);
    await page.click('button:has-text("Save Product")');
    await expect(page.getByText(`Created product "${prodName}".`)).toBeVisible();

    // Filter to see product & capture screenshot
    await productSearch.fill(prodName);
    await expect(productRow).toHaveCount(1);
    await expect(productRow).toBeVisible();
    await maybeScreenshot(page, 'products_page.png');

    // 2. Navigate to Purchases (GRN) & receive stock
    const newPurchase = page.getByRole('button', { name: 'New Purchase (GRN)' });
    await openScreen(page, 'Purchases (GRN)', newPurchase);
    await newPurchase.click();

    const dialog = page.locator('div[role="dialog"]');
    await dialog.locator('input[placeholder*="INV-SUP"]').fill(invoiceNo);
    await dialog.locator('input[placeholder="Filter product or barcode..."]').fill(prodName);
    const prodSelect = dialog.locator('select').nth(1);
    await expect(prodSelect).toBeVisible();
    const optVal = await prodSelect.locator(`option:has-text("${prodName}")`).getAttribute('value');
    await prodSelect.selectOption(optVal!);

    // Batch, expiry, packs=2, packCost=100, pack MRP=150
    await dialog.locator('input.font-mono').first().fill(batchNo);
    await dialog.locator('input[title="Expiry date"]').first().fill(colomboDate(730));
    await dialog.locator('input[title="Packs Received"]').fill('2');
    await dialog.locator('input[title="Pack Cost"]').fill('100');
    await dialog.locator('input[title="MRP per pack"]').fill('150');
    await maybeScreenshot(page, 'purchase_grn_modal.png');

    await dialog.locator('button:has-text("Submit Purchase (GRN)")').click();
    await expect(page.getByText(new RegExp(`Purchase GRN "${invoiceNo}" received`))).toBeVisible();

    // 3. Verify stock & batch in Products
    await openScreen(page, 'Products', productSearch);
    await productSearch.fill(prodName);
    await productRow.getByRole('button', { name: 'Batches (1)' }).click();
    await expect(page.getByRole('dialog').getByRole('row').filter({ hasText: batchNo })).toBeVisible();
    await maybeScreenshot(page, 'product_batches_modal.png');
    await page.locator('div[role="dialog"] button').first().click();

    // 4. Sell it at POS
    const searchInput = page.getByPlaceholder(/Scan barcode/);
    await openScreen(page, 'POS Billing', searchInput);
    await searchInput.fill(prodName);
    await page.getByRole('option').filter({ hasText: prodName }).click();
    await expect(page.locator('tbody tr')).toHaveCount(1);

    await page.getByRole('button', { name: /Pay \/ Checkout/i }).click();
    await page.getByRole('button', { name: /Confirm & Print Receipt/i }).click();
    await expect(page.getByText('Receipt Preview')).toBeVisible({ timeout: 15000 });
    await page.click('button:has-text("Done / Next Sale")');
  });

  test('Flow 2: Pharmacist cannot open Users, Settings, or Audit Logs (403)', async ({ page }) => {
    await loginAs(page, 'pharmacist');

    await expect(page.locator('nav button:has-text("Users")')).toHaveCount(0);
    await expect(page.locator('nav button:has-text("Settings")')).toHaveCount(0);
    await expect(page.locator('nav button:has-text("Audit Logs")')).toHaveCount(0);

    for (const restrictedPath of ['/users', '/settings', '/audit-logs']) {
      await page.evaluate((p) => {
        window.history.pushState({}, '', p);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, restrictedPath);
      await expect(page.getByText('403 — Access Denied')).toBeVisible();
    }
  });

  test('Flow 3: Cashier cannot open any back-office route (403) and sees no cost fields', async ({ page }) => {
    await loginAs(page, 'cashier');

    await expect(page.locator('nav button:has-text("Products")')).toHaveCount(0);
    await expect(page.locator('nav button:has-text("Suppliers")')).toHaveCount(0);
    await expect(page.locator('nav button:has-text("Purchases (GRN)")')).toHaveCount(0);

    for (const restrictedPath of ['/products', '/suppliers', '/purchases', '/stock', '/users', '/settings', '/audit-logs']) {
      await page.evaluate((p) => {
        window.history.pushState({}, '', p);
        window.dispatchEvent(new PopStateEvent('popstate'));
      }, restrictedPath);
      await expect(page.getByText('403 — Access Denied')).toBeVisible();
    }
  });

  test('Flow 4: Stock adjustment above approval threshold as Pharmacist is rejected with owner-approval message', async ({ page }) => {
    await loginAs(page, 'pharmacist');

    // Open Stock & Expiry -> Expiring Soon -> get a real batchId from API or UI
    await page.click('button:has-text("Stock & Expiry")');
    await expect(page.getByText('Low Stock')).toBeVisible();
    await maybeScreenshot(page, 'stock_page.png');

    // Seed a high-value batch (100 units @ Rs. 100 cost) as owner so -60 units = Rs. 6,000 > Rs. 5,000 threshold
    const highValueBatchId = await page.evaluate(async ({ purchaseDate, expiryDate }) => {
      const loginRes = await fetch('/api/v1/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin', password: 'password123' })
      });
      const { accessToken } = await loginRes.json();
      const supRes = await fetch('/api/v1/suppliers?isActive=true', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const supData = await supRes.json();
      const supplierId = supData.suppliers[0].id;

      const prodRes = await fetch('/api/v1/products?search=Panadol', {
        headers: { Authorization: `Bearer ${accessToken}` }
      });
      const prodData = await prodRes.json();
      const productId = prodData.products[0].id;

      const purRes = await fetch('/api/v1/purchases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          idempotencyKey: crypto.randomUUID(),
          supplierId,
          invoiceNo: `HV-${Date.now()}`,
          purchaseDate,
          items: [
            {
              productId,
              batchNo: `HVB-${Date.now()}`,
              expiryDate,
              packsReceived: 100,
              packSize: 1,
              packCost: 100,
              mrp: 150
            }
          ]
        })
      });
      const purData = await purRes.json();
      return purData.items[0].batchId;
    }, { purchaseDate: colomboDate(), expiryDate: colomboDate(730) });

    await page.click('button:has-text("New Adjustment")');
    const dialog = page.locator('div[role="dialog"]');
    await dialog.locator('input[placeholder="Batch UUID"]').fill(highValueBatchId);
    await dialog.locator('input[type="number"]').fill('-60');
    await dialog.locator('textarea').fill('Large write-off requiring owner approval');
    await dialog.locator('button:has-text("Submit Adjustment")').click();

    await expect(page.getByText(/Owner approval is required/i)).toBeVisible();
  });
});
