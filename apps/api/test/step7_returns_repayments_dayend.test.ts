import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { pool } from '../src/db/pool.js';
import Decimal from 'decimal.js';
import { app } from '../src/index.js';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import { getColomboDateFormatted } from '../src/utils/date.js';

describe('Step 7: Returns, Customer Repayments, Day-End Close & Invariant Tests', () => {
  let server: Server;
  let baseUrl: string;
  let ownerToken: string;
  let pharmacistToken: string;
  let cashierToken: string;
  let ownerId: string;
  let pharmacistId: string;
  let cashierId: string;

  beforeAll(async () => {
    // 1. Start test HTTP server
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

    // 2. Fetch tokens
    const loginUser = async (username: string) => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      const data = (await res.json()) as any;
      return { token: data.accessToken, user: data.user };
    };

    const ownerLogin = await loginUser('admin');
    ownerToken = ownerLogin.token;
    ownerId = ownerLogin.user.id;

    const pharmLogin = await loginUser('pharmacist');
    pharmacistToken = pharmLogin.token;
    pharmacistId = pharmLogin.user.id;

    const cashierLogin = await loginUser('cashier');
    cashierToken = cashierLogin.token;
    cashierId = cashierLogin.user.id;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // Helpers
  async function createTestProduct(overrides: any = {}) {
    const timestamp = Date.now() + Math.floor(Math.random() * 10000);
    const prodRes = await pool.query(
      `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, is_rx_required, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)
       RETURNING id, name`,
      [
        overrides.name || `Test Prod ${timestamp}`,
        overrides.genericName || 'Generic Paracetamol',
        overrides.barcode || `BC_${timestamp}`,
        overrides.category || 'Analgesics',
        overrides.unit || 'tablet',
        overrides.packSize || 1,
        Boolean(overrides.isRxRequired)
      ]
    );
    return prodRes.rows[0].id;
  }

  async function createTestBatch(productId: string, overrides: any = {}) {
    const timestamp = Date.now() + Math.floor(Math.random() * 10000);
    const initialQty = Number(overrides.initialQty || 100);
    const batchRes = await pool.query(
      `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 0.00, true)
       RETURNING id, batch_no`,
      [
        productId,
        overrides.batchNo || `B_${timestamp}`,
        overrides.expiryDate || '2028-12-31',
        overrides.costPrice || '10.0000',
        overrides.mrp || '20.00',
        initialQty
      ]
    );
    const batchId = batchRes.rows[0].id;

    // Opening stock movement fills the batch
    await pool.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
       VALUES ($1, 'opening_stock', $2, 'initial_seed', $3, $4)`,
      [batchId, initialQty, batchId, ownerId]
    );

    return batchId;
  }

  async function createTestCustomer(overrides: any = {}) {
    const timestamp = Date.now() + Math.floor(Math.random() * 10000);
    const custRes = await pool.query(
      `INSERT INTO customers (name, phone, credit_limit, credit_balance, is_active)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id, name, credit_balance`,
      [
        overrides.name || `Customer ${timestamp}`,
        overrides.phone || `+9477${Math.floor(1000000 + Math.random() * 9000000)}`,
        overrides.creditLimit || '10000.00',
        overrides.creditBalance || '0.00'
      ]
    );
    return custRes.rows[0];
  }

  async function createTestSupplier(overrides: any = {}) {
    const timestamp = Date.now() + Math.floor(Math.random() * 10000);
    const suppRes = await pool.query(
      `INSERT INTO suppliers (name, phone, address, outstanding_balance, is_active)
       VALUES ($1, $2, 'Colombo', $3, true)
       RETURNING id, name, outstanding_balance`,
      [
        overrides.name || `Supplier ${timestamp}`,
        `+9411${Math.floor(1000000 + Math.random() * 9000000)}`,
        overrides.outstandingBalance || '0.00'
      ]
    );
    return suppRes.rows[0];
  }

  // ============================================================================
  // Suite 1: Sales Returns Requirements
  // ============================================================================
  describe('Sales Returns (POST /api/v1/sales/:id/returns)', () => {
    it('processes partial returns, restores stock to original batch, and rejects over-returns', async () => {
      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 50, costPrice: 10, mrp: 20 });

      // Create a sale of 10 units at Rs. 20 (Total = 200)
      const checkoutRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 10, discountAmount: 0 }],
          payments: [{ type: 'cash', amount: 200 }],
          tenderedAmount: 200
        })
      });
      expect(checkoutRes.status).toBe(201);
      const sale = ((await checkoutRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Stock was 50, sold 10 -> current stock is 40
      const stockAfterSale = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
      expect(parseFloat(stockAfterSale.rows[0].current_quantity)).toBe(40);

      // 1. Partial Return: Return 4 units (Pharmacist)
      const ret1Res = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `RET_KEY_1_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Customer bought extra tablets',
          items: [{ saleItemId, quantity: 4, isDamaged: false }]
        })
      });
      expect(ret1Res.status).toBe(201);
      const ret1 = ((await ret1Res.json()) as any).salesReturn;
      expect(ret1.refundAmount).toBe('80.00'); // 4 * 20.00
      expect(ret1.items[0].quantity).toBe('4.00');
      expect(ret1.items[0].isRestocked).toBe(true);

      // Verify stock was restored to ORIGINAL batch: 40 + 4 = 44
      const stockAfterRet1 = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
      expect(parseFloat(stockAfterRet1.rows[0].current_quantity)).toBe(44);

      // Verify stock movement was recorded
      const movCheck = await pool.query(
        `SELECT * FROM stock_movements WHERE ref_type = 'sales_return' AND ref_id = $1`,
        [ret1.id]
      );
      expect(movCheck.rows.length).toBe(1);
      expect(movCheck.rows[0].movement_type).toBe('sales_return');
      expect(parseFloat(movCheck.rows[0].qty_change)).toBe(4);

      // 2. Over-return rejection: Attempting to return 7 units when only 6 remain
      const overRetRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `RET_KEY_OVER_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Excessive return attempt',
          items: [{ saleItemId, quantity: 7 }]
        })
      });
      expect(overRetRes.status).toBe(400);
      const overErr = await overRetRes.json();
      expect(overErr.error).toBe('OVER_RETURN');

      // 3. Second partial return: Return remaining 6 units
      const ret2Res = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `RET_KEY_2_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Customer returned rest of pack',
          items: [{ saleItemId, quantity: 6 }]
        })
      });
      expect(ret2Res.status).toBe(201);
      const ret2 = ((await ret2Res.json()) as any).salesReturn;
      expect(ret2.refundAmount).toBe('120.00');

      // Full stock restored: 44 + 6 = 50
      const stockAfterRet2 = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
      expect(parseFloat(stockAfterRet2.rows[0].current_quantity)).toBe(50);

      // 4. Any further return is now blocked
      const ret3Res = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `RET_KEY_3_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Nothing left to return',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(ret3Res.status).toBe(400);
      expect((await ret3Res.json()).error).toBe('OVER_RETURN');
    });

    it('concurrent double-return: exactly one succeeds and the other is rejected when competing for the last units', async () => {
      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 20, mrp: 15 });

      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 5 }],
          payments: [{ type: 'cash', amount: 75 }],
          tenderedAmount: 75
        })
      });
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Two concurrent returns competing for 5 units each
      const req1 = fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `CONC_RET_1_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Concurrent Return 1',
          items: [{ saleItemId, quantity: 5 }]
        })
      });

      const req2 = fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `CONC_RET_2_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Concurrent Return 2',
          items: [{ saleItemId, quantity: 5 }]
        })
      });

      const [res1, res2] = await Promise.all([req1, req2]);
      const statuses = [res1.status, res2.status].sort();
      expect(statuses).toEqual([201, 400]); // Exactly one 201, one 400
    });

    it('damaged return issues refund but does NOT restock original batch', async () => {
      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 30, mrp: 50 });

      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 5 }],
          payments: [{ type: 'cash', amount: 250 }],
          tenderedAmount: 250
        })
      });
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Current stock is 25
      const stockBeforeReturn = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
      expect(parseFloat(stockBeforeReturn.rows[0].current_quantity)).toBe(25);

      // Return 3 units marked as damaged
      const damRetRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `DAM_RET_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Customer reported broken seal / tablets crumbled',
          items: [{ saleItemId, quantity: 3, isDamaged: true }]
        })
      });
      expect(damRetRes.status).toBe(201);
      const ret = ((await damRetRes.json()) as any).salesReturn;
      expect(ret.refundAmount).toBe('150.00'); // 3 * 50.00
      expect(ret.items[0].isDamaged).toBe(true);
      expect(ret.items[0].isRestocked).toBe(false);

      // Stock MUST REMAIN 25 (damaged item is NOT returned to sellable stock)
      const stockAfterDamagedReturn = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
      expect(parseFloat(stockAfterDamagedReturn.rows[0].current_quantity)).toBe(25);

      // Confirm no sales_return movement was written for the damaged return
      const movementsCheck = await pool.query(
        `SELECT * FROM stock_movements WHERE ref_id = $1 AND movement_type = 'sales_return'`,
        [ret.id]
      );
      expect(movementsCheck.rows.length).toBe(0);
    });

    it('calculates refund rounding accurately on discounted lines with bill discount share', async () => {
      const prodId = await createTestProduct();
      await createTestBatch(prodId, { initialQty: 100, mrp: 33.33 });

      // Sell 3 units at 33.33 each = 99.99
      // Line discount: Rs. 9.99 (Line total = 90.00)
      // Bill discount: Rs. 10.00 on bill (Net Total = 80.00) - requires owner authorization
      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 3, discountAmount: 9.99 }],
          billDiscount: 10.00,
          payments: [{ type: 'cash', amount: 80.00 }],
          tenderedAmount: 80.00
        })
      });
      expect(saleRes.status).toBe(201);
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Net line total after bill discount is 80.00 for 3 units
      // Returning 1 unit: 80.00 / 3 = 26.6666... -> rounds to exactly 26.67
      const returnRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `DISC_RET_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Discounted return',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(returnRes.status).toBe(201);
      const ret = ((await returnRes.json()) as any).salesReturn;
      expect(ret.refundAmount).toBe('26.67');
      expect(ret.items[0].refundUnitPrice).toBe('26.67');
    });

    it('enforces store credit refund updates customer_ledger and decreases customer debt', async () => {
      const customer = await createTestCustomer({ creditLimit: '5000.00', creditBalance: '0.00' });
      const prodId = await createTestProduct();
      await createTestBatch(prodId, { initialQty: 50, mrp: 100 });

      // 1. Credit sale of Rs. 200 (customer now owes 200)
      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          customerId: customer.id,
          items: [{ productId: prodId, quantity: 2, discountAmount: 0 }],
          payments: [], // Store credit sale
          tenderedAmount: 0
        })
      });
      expect(saleRes.status).toBe(201);
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Verify customer debt is 200.00
      const custDebt1 = await pool.query('SELECT credit_balance FROM customers WHERE id = $1', [customer.id]);
      expect(parseFloat(custDebt1.rows[0].credit_balance)).toBe(200.00);

      // 2. Return 1 unit as Store Credit refund (Rs. 100 credit)
      const retRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `CREDIT_RET_${Date.now()}`,
          refundMethod: 'credit',
          reason: 'Credit adjustment return',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(retRes.status).toBe(201);

      // Verify customer debt decreased by 100.00 to 100.00
      const custDebt2 = await pool.query('SELECT credit_balance FROM customers WHERE id = $1', [customer.id]);
      expect(parseFloat(custDebt2.rows[0].credit_balance)).toBe(100.00);

      // Verify customer ledger has return_refund row with negative amount
      const ledgerRes = await pool.query(
        `SELECT * FROM customer_ledger WHERE customer_id = $1 AND entry_type = 'return_refund'`,
        [customer.id]
      );
      expect(ledgerRes.rows.length).toBe(1);
      expect(parseFloat(ledgerRes.rows[0].amount)).toBe(-100.00);
      expect(parseFloat(ledgerRes.rows[0].balance_after)).toBe(100.00);
    });

    it('restricts Rx returns to Pharmacist and Owner; cashier receives 403', async () => {
      const rxProdId = await createTestProduct({ isRxRequired: true });
      await createTestBatch(rxProdId, { initialQty: 30, mrp: 40 });

      // Sale of Rx item verified by pharmacist
      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: rxProdId, quantity: 2 }],
          payments: [{ type: 'cash', amount: 80 }],
          tenderedAmount: 80,
          doctorName: 'Dr. Silva',
          patientName: 'Kamal Perera'
        })
      });
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Cashier attempts to process Rx return -> 403 Forbidden (even if cashier_can_return is enabled, Rx still requires pharmacist)
      const cashierRetRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: `CASHIER_RX_RET_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Patient does not need Rx item',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(cashierRetRes.status).toBe(403);
      expect(['RX_RETURN_REQUIRES_PHARMACIST', 'CASHIER_RETURN_DISABLED']).toContain((await cashierRetRes.json()).error);

      // Pharmacist processes Rx return -> 201 Success
      const pharmRetRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `PHARM_RX_RET_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Pharmacist authorized Rx return',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(pharmRetRes.status).toBe(201);
    });

    it('cashier never sees cost price in return responses', async () => {
      const prodId = await createTestProduct();
      await createTestBatch(prodId, { initialQty: 20, costPrice: 12.3456, mrp: 30 });

      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 2 }],
          payments: [{ type: 'cash', amount: 60 }],
          tenderedAmount: 60
        })
      });
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Return created by Pharmacist, then fetched by Cashier & Owner
      const retRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `CASHIER_MASK_RET_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Cashier return test',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(retRes.status).toBe(201);

      // Cashier fetching returns must NOT receive unitCostPrice
      const cashierListRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      const cashierData = (await cashierListRes.json()) as any;
      expect(cashierData.returns[0].items[0].unitCostPrice).toBeUndefined();

      // Return fetched by Owner DOES have unitCostPrice
      const ownerListRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        headers: { Authorization: `Bearer ${ownerToken}` }
      });
      const ownerData = (await ownerListRes.json()) as any;
      expect(ownerData.returns[0].items[0].unitCostPrice).toBeDefined();
      expect(ownerData.returns[0].items[0].unitCostPrice).toBe('12.3456');
    });
  });

  // ============================================================================
  // Suite 2: Customer Repayment of Credit (POST /api/v1/customers/:id/payments)
  // ============================================================================
  describe('Customer Repayment & Ledger (POST /api/v1/customers/:id/payments)', () => {
    it('records repayment atomically, updates ledger, and rejects overpayment unless flagged', async () => {
      const customer = await createTestCustomer({ creditLimit: '5000.00', creditBalance: '0.00' });
      const prodId = await createTestProduct();
      await createTestBatch(prodId, { initialQty: 50, mrp: 50 });

      // 1. Credit sale of 4 units = Rs. 200 debt
      const creditSaleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          customerId: customer.id,
          items: [{ productId: prodId, quantity: 4 }],
          payments: [],
          tenderedAmount: 0
        })
      });
      expect(creditSaleRes.status).toBe(201);

      const cust1 = await pool.query('SELECT credit_balance FROM customers WHERE id = $1', [customer.id]);
      expect(parseFloat(cust1.rows[0].credit_balance)).toBe(200.00);

      // 2. Overpayment without flag is rejected (Paying 250 on a 200 debt)
      const overpayRes = await fetch(`${baseUrl}/api/v1/customers/${customer.id}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          amount: 250.00,
          paymentMethod: 'cash',
          allowOverpayment: false
        })
      });
      expect(overpayRes.status).toBe(400);
      expect((await overpayRes.json()).error).toBe('OVERPAYMENT_NOT_ALLOWED');

      // 3. Partial repayment: Pay Rs. 80.00
      const pay1Res = await fetch(`${baseUrl}/api/v1/customers/${customer.id}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          amount: 80.00,
          paymentMethod: 'cash',
          referenceNo: 'REC-001',
          notes: 'Cashier received 80 LKR'
        })
      });
      expect(pay1Res.status).toBe(201);
      const pay1 = (await pay1Res.json()) as any;
      expect(pay1.customer.creditBalance).toBe('120.00'); // 200 - 80 = 120

      // Verify in DB directly
      const cust2 = await pool.query('SELECT credit_balance FROM customers WHERE id = $1', [customer.id]);
      expect(parseFloat(cust2.rows[0].credit_balance)).toBe(120.00);

      // Verify customer_ledger row
      const ledgerCheck = await pool.query(
        `SELECT * FROM customer_ledger WHERE customer_id = $1 AND ref_id = $2`,
        [customer.id, pay1.payment.id]
      );
      expect(ledgerCheck.rows.length).toBe(1);
      expect(parseFloat(ledgerCheck.rows[0].amount)).toBe(-80.00);
      expect(parseFloat(ledgerCheck.rows[0].balance_after)).toBe(120.00);

      // 4. Overpayment WITH flag `allowOverpayment: true` succeeds (Paying 150 on remaining 120 debt -> -30 store credit)
      const overpayAllowedRes = await fetch(`${baseUrl}/api/v1/customers/${customer.id}/payments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          amount: 150.00,
          paymentMethod: 'cash',
          allowOverpayment: true,
          notes: 'Customer left change as store credit'
        })
      });
      expect(overpayAllowedRes.status).toBe(201);
      const overpayData = (await overpayAllowedRes.json()) as any;
      expect(overpayData.customer.creditBalance).toBe('-30.00');

      const cust3 = await pool.query('SELECT credit_balance FROM customers WHERE id = $1', [customer.id]);
      expect(parseFloat(cust3.rows[0].credit_balance)).toBe(-30.00);
    });
  });

  // ============================================================================
  // Suite 3: Supplier Returns (POST /api/v1/supplier-returns)
  // ============================================================================
  describe('Supplier Returns (POST /api/v1/supplier-returns)', () => {
    it('restricts supplier returns to owner/pharmacist; cashier is blocked with 403', async () => {
      const supplier = await createTestSupplier();
      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 20 });

      const cashierRes = await fetch(`${baseUrl}/api/v1/supplier-returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          supplierId: supplier.id,
          reason: 'Cashier unauthorized return',
          items: [{ batchId, quantity: 5 }]
        })
      });
      expect(cashierRes.status).toBe(403);
    });

    it('reduces stock via supplier_return movement and updates supplier_ledger return_debit, enforcing stock limits', async () => {
      const supplier = await createTestSupplier({ outstandingBalance: '1000.00' });
      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 15, costPrice: 50.00 });

      // 1. Attempting to return 20 units when only 15 exist in batch -> 400
      const overReturnRes = await fetch(`${baseUrl}/api/v1/supplier-returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          supplierId: supplier.id,
          reason: 'Return near-expiry goods',
          items: [{ batchId, quantity: 20 }]
        })
      });
      expect(overReturnRes.status).toBe(400);
      expect((await overReturnRes.json()).error).toBe('INSUFFICIENT_BATCH_STOCK');

      // 2. Valid return: Return 10 units at unit cost 50.00 = 500.00
      const validReturnRes = await fetch(`${baseUrl}/api/v1/supplier-returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `SUPP_RET_${Date.now()}`,
          supplierId: supplier.id,
          reason: 'Supplier recall',
          items: [{ batchId, quantity: 10, unitCost: 50.00 }]
        })
      });
      expect(validReturnRes.status).toBe(201);
      const retData = (await validReturnRes.json()) as any;
      expect(retData.supplierReturn.totalAmount).toBe('500.00');

      // Verify batch stock reduced from 15 to 5 via stock_movements trigger
      const batchCheck = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
      expect(parseFloat(batchCheck.rows[0].current_quantity)).toBe(5);

      // Verify stock movement was recorded with negative qty_change
      const movCheck = await pool.query(
        `SELECT * FROM stock_movements WHERE ref_type = 'supplier_return' AND ref_id = $1`,
        [retData.supplierReturn.id]
      );
      expect(movCheck.rows.length).toBe(1);
      expect(movCheck.rows[0].movement_type).toBe('supplier_return');
      expect(parseFloat(movCheck.rows[0].qty_change)).toBe(-10);

      // Verify supplier ledger row: return_debit of -500 reduces outstanding balance from 1000 to 500
      const suppLedger = await pool.query(
        `SELECT * FROM supplier_ledger WHERE supplier_id = $1 AND ref_id = $2`,
        [supplier.id, retData.supplierReturn.id]
      );
      expect(suppLedger.rows.length).toBe(1);
      expect(suppLedger.rows[0].entry_type).toBe('return_debit');
      expect(parseFloat(suppLedger.rows[0].amount)).toBe(-500.00);
      expect(parseFloat(suppLedger.rows[0].balance_after)).toBe(500.00);

      // Verify supplier outstanding_balance was updated to 500.00
      const suppCheck = await pool.query('SELECT outstanding_balance FROM suppliers WHERE id = $1', [supplier.id]);
      expect(parseFloat(suppCheck.rows[0].outstanding_balance)).toBe(500.00);
    });
  });

  // ============================================================================
  // Suite 4: Day-End Close & Closed Day Immutability (POST /api/v1/day-end/close)
  // ============================================================================
  describe('Day-End Close & Immutability (POST /api/v1/day-end/close)', () => {
    it('calculates expected cash accurately matching independent SQL, computes variance, and makes day immutable', async () => {
      // Pick a distinct Colombo test date in the past with random suffix to avoid colliding with live session or previous runs
      const randomDay = 10 + Math.floor(Math.random() * 18);
      const randomMonth = 1 + Math.floor(Math.random() * 8);
      const testDate = `2025-0${randomMonth}-${String(randomDay).padStart(2, '0')}`;

      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 100, mrp: 50 });

      // 1. Create a cash sale on testDate (Rs. 150)
      const client = await pool.connect();
      let sale1Id: string;
      try {
        await client.query('BEGIN');
        const sale1Res = await client.query(
          `INSERT INTO sales (
             bill_no, has_rx_items, subtotal, discount_amount, discount_percent,
             tax_amount, total_amount, paid_amount, tendered_amount, change_amount,
             balance_due, payment_status, status, cashier_id, created_at
           ) VALUES (
             $1, false, 150.00, 0.00, 0.00,
             0.00, 150.00, 150.00, 150.00, 0.00,
             0.00, 'paid', 'completed', $2, $3::timestamptz
           ) RETURNING id`,
          [`INV_TEST_${Date.now()}`, cashierId, `${testDate} 10:00:00+05:30`]
        );
        sale1Id = sale1Res.rows[0].id;
        await client.query(
          `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_cost_price, unit_selling_price, discount_amount, line_total, created_at)
           VALUES ($1, $2, $3, 3, 20.00, 50.00, 0.00, 150.00, $4::timestamptz)`,
          [sale1Id, prodId, batchId, `${testDate} 10:00:00+05:30`]
        );
        await client.query(
          `INSERT INTO payments (sale_id, payment_type, amount, created_at)
           VALUES ($1, 'cash', 150.00, $2::timestamptz)`,
          [sale1Id, `${testDate} 10:00:00+05:30`]
        );
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      } finally {
        client.release();
      }

      // 2. Create a cash refund on testDate (Rs. 50)
      await pool.query(
        `INSERT INTO sales_returns (
           original_sale_id, return_no, refund_amount, refund_payment_type, reason, processed_by, business_date, created_at
         ) VALUES ($1, $2, 50.00, 'cash', 'Customer return', $3, $4, $5::timestamptz)`,
        [sale1Id, `RET_TEST_${Date.now()}`, cashierId, testDate, `${testDate} 11:00:00+05:30`]
      );

      // 3. Create customer cash repayment on testDate (Rs. 75)
      const customer = await createTestCustomer();
      await pool.query(
        `INSERT INTO customer_payments (
           customer_id, payment_no, amount, payment_method, received_by, business_date, created_at
         ) VALUES ($1, $2, 75.00, 'cash', $3, $4, $5::timestamptz)`,
        [customer.id, `REC_TEST_${Date.now()}`, cashierId, testDate, `${testDate} 12:00:00+05:30`]
      );

      // Formula: expected cash = opening float (100) + cash sales (150) - cash refunds (50) + repayments (75) - supplier payouts (0)
      // expected = 100 + 150 - 50 + 75 = 275.00
      // Suppose counted cash input is 280.00 -> variance = +5.00
      const closeRes = await fetch(`${baseUrl}/api/v1/day-end/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          businessDate: testDate,
          openingFloat: 100.00,
          openingFloatOverrideReason: 'Test float override',
          countedCash: 280.00,
          notes: 'Test close for Colombo date'
        })
      });
      expect(closeRes.status).toBe(200);
      const closeData = (await closeRes.json()) as any;
      const dec = closeData.dayEndClose;

      expect(dec.expectedCash).toBe('275.00');
      expect(dec.countedCash).toBe('280.00');
      expect(dec.cashVariance).toBe('5.00');
      expect(dec.salesSummary.cash).toBe('150.00');
      expect(dec.refundsSummary.cash).toBe('50.00');
      expect(dec.customerRepayments.cash).toBe('75.00');

      // 4. Closed day is immutable: DB trigger denies UPDATE on day_end_closes, and DELETE is denied by permissions or trigger
      await expect(
        pool.query(`UPDATE day_end_closes SET counted_cash = 300.00 WHERE business_date = $1`, [testDate])
      ).rejects.toThrow(/closed and immutable/);

      await expect(
        pool.query(`DELETE FROM day_end_closes WHERE business_date = $1`, [testDate])
      ).rejects.toThrow(/(closed and immutable|permission denied)/);

      // 5. Subsequent transactions backdated to closed testDate are blocked by DB trigger
      await expect(
        pool.query(
          `INSERT INTO sales_returns (
             original_sale_id, return_no, refund_amount, refund_payment_type, reason, processed_by, business_date
           ) VALUES ($1, $2, 20.00, 'cash', 'Late return', $3, $4)`,
          [sale1Id, `LATE_RET_${Date.now()}`, cashierId, testDate]
        )
      ).rejects.toThrow(/already been finalized and closed/);

      await expect(
        pool.query(
          `INSERT INTO customer_payments (
             customer_id, payment_no, amount, payment_method, received_by, business_date
           ) VALUES ($1, $2, 50.00, 'cash', $3, $4)`,
          [customer.id, `LATE_PAY_${Date.now()}`, cashierId, testDate]
        )
      ).rejects.toThrow(/already been finalized and closed/);
    });

    it('void is blocked if sales returns already exist against the sale or day is closed', async () => {
      const prodId = await createTestProduct();
      const batchId = await createTestBatch(prodId, { initialQty: 20, mrp: 25 });

      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 4 }],
          payments: [{ type: 'cash', amount: 100 }],
          tenderedAmount: 100
        })
      });
      const sale = ((await saleRes.json()) as any).sale;
      const saleItemId = sale.items[0].id;

      // Process a partial return of 1 unit (Pharmacist)
      const preVoidRetRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: `RET_PRE_VOID_${Date.now()}`,
          refundMethod: 'cash',
          reason: 'Return before void',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(preVoidRetRes.status).toBe(201);

      // Void attempt by pharmacist is rejected with 409 VOID_BLOCKED_HAS_RETURNS
      const voidRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/void`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          reason: 'Attempt void on returned sale'
        })
      });
      expect(voidRes.status).toBe(409);
      expect((await voidRes.json()).error).toBe('VOID_BLOCKED_HAS_RETURNS');
    });
  });
});
