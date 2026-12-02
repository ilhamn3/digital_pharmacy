import { test, expect, Page } from '@playwright/test';
import * as fs from 'fs';
import * as path from 'path';

const DOCS_STEP7_DIR = path.resolve('docs/step7');
const ARTIFACT_DIR = 'C:/Users/ilham/.gemini/antigravity/brain/f60a89bf-ee16-4c03-bfc3-e45d83179c87';

if (!fs.existsSync(DOCS_STEP7_DIR)) {
  fs.mkdirSync(DOCS_STEP7_DIR, { recursive: true });
}

async function saveScreenshot(page: Page, filename: string) {
  const targetPath = path.join(DOCS_STEP7_DIR, filename);
  await page.screenshot({ path: targetPath });
  if (fs.existsSync(ARTIFACT_DIR)) {
    try {
      fs.copyFileSync(targetPath, path.join(ARTIFACT_DIR, filename));
    } catch (e) {
      console.warn(`Could not copy screenshot to artifact dir:`, e);
    }
  }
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

test.describe('Step 7 End-to-End Flow: Sale -> Partial Return -> Day-End Close', () => {
  test('executes complete lifecycle: creates sale, processes partial return, reconciles and views day-end close', async ({ page }) => {
    test.setTimeout(90000);
    // 1. Login as Pharmacist
    await loginAs(page, 'pharmacist');

    // 2. POS Billing: Search and add product
    const searchInput = page.locator('input[placeholder*="Scan barcode"]');
    await expect(searchInput).toBeVisible();
    await searchInput.fill('Panadol');
    const option = page.locator('li[role="option"]').first();
    await expect(option).toBeVisible();
    await option.click();

    // Verify item in cart
    await expect(page.locator('tbody tr')).toHaveCount(1);

    // Open Payment Dialog (Pay / Checkout)
    const payBtn = page.getByRole('button', { name: /Pay \/ Checkout/i });
    await expect(payBtn).toBeEnabled();
    await payBtn.click();
    await expect(page.getByText('Finalize Sale & Payment')).toBeVisible();

    // Complete Cash Checkout
    const confirmBtn = page.getByRole('button', { name: /Confirm & Print Receipt/i });
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    // Verify Receipt Modal & Close
    await expect(page.getByText('Receipt Preview')).toBeVisible({ timeout: 15000 });
    await page.click('button:has-text("Done / Next Sale")');
    await expect(page.getByText('Receipt Preview')).not.toBeVisible();

    // 3. Navigate to Sales History
    await page.click('button:has-text("Sales History")');
    await expect(page.getByText('Sales Transactions')).toBeVisible();

    // Find the latest completed sale row and click "Return"
    const returnBtn = page.locator('table button:has-text("Return")').first();
    await expect(returnBtn).toBeVisible();
    await returnBtn.click();

    // Verify Return Modal opened
    await expect(page.getByText('Process Sales Return')).toBeVisible();
    await expect(page.getByText('Select Items & Quantities to Return')).toBeVisible();

    // Take screenshot of Return Modal
    await saveScreenshot(page, 'return_modal.png');

    // Enter return quantity: 2 units
    const returnQtyInput = page.locator('div[role="dialog"] input[type="number"]').first();
    await returnQtyInput.fill('2');

    // Enter return reason
    const reasonInput = page.locator('div[role="dialog"] textarea');
    await reasonInput.fill('Customer returned unneeded packs in original condition');

    // Select Cash refund
    await page.locator('div[role="dialog"] button:has-text("Cash")').click();

    // Submit Return
    const confirmReturnBtn = page.locator('div[role="dialog"] button:has-text("Confirm Refund")');
    await expect(confirmReturnBtn).toBeEnabled();
    await confirmReturnBtn.click();

    // Return success notification
    await expect(page.getByText(/Return #.*processed successfully/i)).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(2000); // modal closes automatically

    // 3b. Execute a Credit Sale to Sunil Perera and test Customer Repayment Dialog
    await page.click('button:has-text("POS Billing")');
    await expect(page.locator('input[placeholder*="Scan barcode"]')).toBeVisible();

    await page.click('button:has-text("Select Customer")');
    await expect(page.getByText('Customer Selection')).toBeVisible();
    await page.getByText('Sunil Perera').first().click();

    await searchInput.fill('Panadol');
    await expect(option).toBeVisible();
    await option.click();
    await expect(page.locator('tbody tr')).toHaveCount(1);

    await page.getByRole('button', { name: /Pay \/ Checkout/i }).click();
    await expect(page.getByText('Finalize Sale & Payment')).toBeVisible();
    await page.click('button:has-text("Credit")');
    await expect(page.getByText('Full Credit Sale')).toBeVisible();
    const confirmCreditBtn = page.getByRole('button', { name: /Confirm & Print Receipt/i });
    await expect(confirmCreditBtn).toBeEnabled();
    await confirmCreditBtn.click();
    await expect(page.getByText('Receipt Preview')).toBeVisible({ timeout: 15000 });
    await page.click('button:has-text("Done / Next Sale")');
    await expect(page.getByText('Receipt Preview')).not.toBeVisible();

    // Open Customer Dialog -> Repay Sunil Perera's credit balance
    await page.click('button:has-text("Select Customer")');
    await expect(page.getByText('Customer Selection')).toBeVisible();
    const repayBtn = page.locator('button:has-text("Repay")').first();
    await expect(repayBtn).toBeVisible();
    await repayBtn.click();
    await expect(page.getByText('Customer Credit Repayment')).toBeVisible();
    await saveScreenshot(page, 'repayment_dialog.png');

    await page.locator('div[role="dialog"] button:has-text("Confirm Repayment")').click();
    await expect(page.getByText(/Repayment Recorded/i)).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(1600);
    await page.keyboard.press('Escape');
    await expect(page.getByText('Customer Selection')).not.toBeVisible();

    // 4. Navigate to Day-End Close View
    await page.click('button:has-text("Day-End Close")');
    await expect(page.getByText('Day-End Cash Reconciliation & Close')).toBeVisible();

    // Verify Financial Breakdown Cards are rendered
    await expect(page.getByText('Sales Revenue (Gross)')).toBeVisible();
    await expect(page.getByText('Refunds, Repayments & Cash Movements')).toBeVisible();
    await expect(page.getByText('Cash Drawer Verification')).toBeVisible();

    // Enter physical cash count
    const countedCashInput = page.locator('input[placeholder="Enter physical cash in drawer"]');
    await countedCashInput.fill('500');

    // Take screenshot of Day-End Close Screen with live variance
    await saveScreenshot(page, 'day_end_close_screen.png');

    // Open Print Summary Modal
    await page.click('button:has-text("View & Print Day Summary")');
    await expect(page.getByText('Day-End Reconciliation Report')).toBeVisible();

    // Take screenshot of Printable 80mm Summary Slip
    await saveScreenshot(page, 'day_end_80mm_slip.png');

    // Switch to A4 Layout
    await page.click('button:has-text("A4 Summary")');
    await expect(page.getByText('Financial & Cash Reconciliation Report')).toBeVisible();

    // Take screenshot of A4 Corporate Report
    await saveScreenshot(page, 'day_end_a4_summary.png');

    // Close Modal
    await page.locator('div[role="dialog"] button svg.lucide-x').click();
  });
});
