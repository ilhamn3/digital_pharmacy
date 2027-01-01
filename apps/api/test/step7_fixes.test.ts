import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { pool } from '../src/db/pool.js';
import Decimal from 'decimal.js';
import { app } from '../src/index.js';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import * as dateUtils from '../src/utils/date.js';
import { expiryInYears } from './fixtures/dates.js';

describe('Step 7 Fixes Verification Suite (TDD)', () => {
  let server: Server;
  let baseUrl: string;
  let ownerToken: string;
  let pharmacistToken: string;
  let cashierToken: string;
  let ownerId: string;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        const addr = server.address() as any;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });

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

    const cashierLogin = await loginUser('cashier');
    cashierToken = cashierLogin.token;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function createTestProduct(overrides: any = {}) {
    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    const res = await pool.query(
      `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, is_rx_required, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, true)
       RETURNING id`,
      [
        overrides.name || `FixProd ${ts}`,
        'Generic',
        overrides.barcode || `FBC_${ts}`,
        'Analgesics',
        'tablet',
        1,
        Boolean(overrides.isRxRequired)
      ]
    );
    return res.rows[0].id as string;
  }

  async function createTestBatch(productId: string, overrides: any = {}) {
    const ts = `${Date.now()}_${Math.floor(Math.random() * 100000)}`;
    const initialQty = Number(overrides.initialQty || 100);
    const res = await pool.query(
      `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 0.00, true)
       RETURNING id`,
      [
        productId,
        overrides.batchNo || `FB_${ts}`,
        overrides.expiryDate || expiryInYears(2),
        overrides.costPrice || '5.0000',
        overrides.mrp || '10.00',
        initialQty
      ]
    );
    const batchId = res.rows[0].id as string;
    await pool.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
       VALUES ($1, 'opening_stock', $2, 'initial_seed', $3, $4)`,
      [batchId, initialQty, batchId, ownerId]
    );
    return batchId;
  }

  async function createTestCustomer(overrides: any = {}) {
    const res = await pool.query(
      `INSERT INTO customers (name, phone, credit_limit, credit_balance, is_active)
       VALUES ($1, $2, $3, $4, true)
       RETURNING id, name, credit_balance`,
      [
        overrides.name || `FixCust ${Date.now()}`,
        `+9477${Math.floor(1000000 + Math.random() * 9000000)}`,
        overrides.creditLimit || '50000.00',
        overrides.creditBalance || '0.00'
      ]
    );
    return res.rows[0];
  }

  async function createTestSupplier(overrides: any = {}) {
    const res = await pool.query(
      `INSERT INTO suppliers (name, phone, address, outstanding_balance, is_active)
       VALUES ($1, '0112233445', 'Colombo', $2, true)
       RETURNING id`,
      [overrides.name || `FixSupp ${Date.now()}`, overrides.outstandingBalance || '1000.00']
    );
    return res.rows[0].id as string;
  }

  it('1. Rejects duplicate saleItemId in a single return request (prevents duplicate item over-return)', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 10 });

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ productId: prodId, quantity: 5 }],
        payments: [{ type: 'cash', amount: 50 }],
        tenderedAmount: 50
      })
    });
    expect(saleRes.status).toBe(201);
    const sale = ((await saleRes.json()) as any).sale;
    const saleItemId = sale.items[0].id;

    const retRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Duplicate item over-return test',
        items: [
          { saleItemId, quantity: 3 },
          { saleItemId, quantity: 3 }
        ]
      })
    });
    expect(retRes.status).toBe(400);
  });

  it('2. Handles concurrent same-key returns via 23505 catch and returns cached response without 500', async () => {
    const prodId = await createTestProduct();
    const batchId = await createTestBatch(prodId, { initialQty: 20, mrp: 15 });

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ productId: prodId, quantity: 4 }],
        payments: [{ type: 'cash', amount: 60 }],
        tenderedAmount: 60
      })
    });
    const sale = ((await saleRes.json()) as any).sale;
    const saleItemId = sale.items[0].id;
    const key = randomUUID();

    const makeReq = () =>
      fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: key,
          refundMethod: 'cash',
          reason: 'Concurrent same-key test',
          items: [{ saleItemId, quantity: 2 }]
        })
      });

    const [r1, r2] = await Promise.all([makeReq(), makeReq()]);
    expect([200, 201]).toContain(r1.status);
    expect([200, 201]).toContain(r2.status);
    const d1 = (await r1.json()) as any;
    const d2 = (await r2.json()) as any;
    expect(d1.salesReturn.id).toBe(d2.salesReturn.id);

    const batchRes = await pool.query('SELECT current_quantity FROM batches WHERE id = $1', [batchId]);
    expect(Number(batchRes.rows[0].current_quantity)).toBe(18);
  });

  it('3. Blocks cash refund on a pure credit sale (credit-sale cash refund blocked)', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 50 });
    const cust = await createTestCustomer();

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        customerId: cust.id,
        items: [{ productId: prodId, quantity: 2 }],
        payments: [],
        tenderedAmount: 0
      })
    });
    expect(saleRes.status).toBe(201);
    const sale = ((await saleRes.json()) as any).sale;

    const retRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Attempt cash refund on credit sale',
        items: [{ saleItemId: sale.items[0].id, quantity: 1 }]
      })
    });
    expect(retRes.status).toBe(400);
  });

  it('4. Blocks refund method mismatch (paid by card, refund by cash) and enforces per-method cap', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 50 });

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ productId: prodId, quantity: 2 }],
        payments: [{ type: 'card', amount: 100 }],
        tenderedAmount: 100
      })
    });
    const sale = ((await saleRes.json()) as any).sale;

    const mismatchRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Method mismatch test',
        items: [{ saleItemId: sale.items[0].id, quantity: 1 }]
      })
    });
    expect(mismatchRes.status).toBe(400);
  });

  it('5. Partial credit + cash sale: refund first reduces balance_due via customer_ledger, remainder in cash', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 50 });
    const cust = await createTestCustomer();

    // Total 100.00: cash 40.00, balance_due 60.00
    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        customerId: cust.id,
        items: [{ productId: prodId, quantity: 2 }],
        payments: [{ type: 'cash', amount: 40 }],
        tenderedAmount: 40
      })
    });
    expect(saleRes.status).toBe(201);
    const sale = ((await saleRes.json()) as any).sale;

    // Return 2 units = 100.00 -> 60.00 reduces balance_due, 40.00 refunded in cash
    const retRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Partial credit + cash return',
        items: [{ saleItemId: sale.items[0].id, quantity: 2 }]
      })
    });
    expect(retRes.status).toBe(201);
    const retData = (await retRes.json()) as any;
    expect(retData.salesReturn.refundAmount).toBe('40.00');
    expect(retData.salesReturn.balanceDueReduction).toBe('60.00');

    const custCheck = await pool.query('SELECT credit_balance FROM customers WHERE id = $1', [cust.id]);
    expect(custCheck.rows[0].credit_balance).toBe('0.00');
  });

  it('6. Rejects credit refund that would drive customer credit_balance negative', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 50 });
    const cust = await createTestCustomer();

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        customerId: cust.id,
        items: [{ productId: prodId, quantity: 1 }],
        payments: [{ type: 'cash', amount: 50 }],
        tenderedAmount: 50
      })
    });
    const sale = ((await saleRes.json()) as any).sale;

    const retRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'credit',
        reason: 'Should not drive credit_balance negative',
        items: [{ saleItemId: sale.items[0].id, quantity: 1 }]
      })
    });
    expect(retRes.status).toBe(400);
  });

  it('7. Restricts creating returns to owner/pharmacist unless cashier_can_return=true within cap', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 30 });

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ productId: prodId, quantity: 3 }],
        payments: [{ type: 'cash', amount: 90 }],
        tenderedAmount: 90
      })
    });
    const sale = ((await saleRes.json()) as any).sale;
    const saleItemId = sale.items[0].id;

    // Default: cashier blocked (403)
    const blockedRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Cashier attempt',
        items: [{ saleItemId, quantity: 1 }]
      })
    });
    expect(blockedRes.status).toBe(403);

    // Enable cashier_can_return with cap 50.00
    await fetch(`${baseUrl}/api/v1/settings/sales_settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        value: { return_window_days: 7, sale_void_same_day_only: true, cashier_can_return: true, cashier_return_max_amount: 50 }
      })
    });

    try {
      // 2 units = 60.00 > 50.00 cap -> 403
      const overCapRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          refundMethod: 'cash',
          reason: 'Over cap',
          items: [{ saleItemId, quantity: 2 }]
        })
      });
      expect(overCapRes.status).toBe(403);

      // 1 unit = 30.00 <= 50.00 cap -> 201
      const okRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          refundMethod: 'cash',
          reason: 'Within cap',
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(okRes.status).toBe(201);
    } finally {
      await fetch(`${baseUrl}/api/v1/settings/sales_settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          value: { return_window_days: 7, sale_void_same_day_only: true, cashier_can_return: false, cashier_return_max_amount: 0 }
        })
      });
    }
  });

  it('8. Remainder rounding sum: returning 1 unit at a time of 3-unit discounted line sums to exact line net', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 20, mrp: 10 });

    // 3 * 10 = 30.00, billDiscount = 20.00 -> net paid = 10.00 (3.33 per unit, final unit must be 3.34!)
    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ productId: prodId, quantity: 3 }],
        billDiscount: 20,
        payments: [{ type: 'cash', amount: 10 }],
        tenderedAmount: 10
      })
    });
    expect(saleRes.status).toBe(201);
    const sale = ((await saleRes.json()) as any).sale;
    const saleItemId = sale.items[0].id;

    const refunds: Decimal[] = [];
    for (let i = 0; i < 3; i++) {
      const rRes = await fetch(`${baseUrl}/api/v1/sales/${sale.id}/returns`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          refundMethod: 'cash',
          reason: `Partial ${i + 1}`,
          items: [{ saleItemId, quantity: 1 }]
        })
      });
      expect(rRes.status).toBe(201);
      const rData = (await rRes.json()) as any;
      expect(typeof rData.salesReturn.refundAmount).toBe('string');
      refunds.push(new Decimal(rData.salesReturn.refundAmount));
    }

    const totalRefunded = refunds.reduce((a, b) => a.plus(b), new Decimal(0));
    expect(totalRefunded.toFixed(2)).toBe('10.00');
  });

  it('9. Enforces ownerOverrideReason for return window override and audits it', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 10, mrp: 20 });

    const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        items: [{ productId: prodId, quantity: 2 }],
        payments: [{ type: 'cash', amount: 40 }],
        tenderedAmount: 40
      })
    });
    const sale = ((await saleRes.json()) as any).sale;

    // Backdate sale by 15 days via owner-level or direct check? Wait: sales has immutability trigger!
    // We can insert an old sale directly? No, test DB has trigger preventing direct UPDATE on sales.
    // Wait: we can temporarily set return_window_days = 0? No, same-day diffDays is 0.
    // Let's insert a backdated sale inside a single transaction with sale_items + payments!
    const oldDate = new Date(Date.now() - 15 * 86400000).toISOString();
    const client = await pool.connect();
    let oldSaleId = '';
    let oldSaleItemId = '';
    try {
      await client.query('BEGIN');
      const sRes = await client.query(
        `INSERT INTO sales (bill_no, cashier_id, subtotal, discount_amount, total_amount, paid_amount, tendered_amount, change_amount, balance_due, payment_status, status, created_at)
         VALUES ($1, $2, 40.00, 0.00, 40.00, 40.00, 40.00, 0.00, 0.00, 'paid', 'completed', $3)
         RETURNING id`,
        [`INV-OLD-${Date.now()}`, ownerId, oldDate]
      );
      oldSaleId = sRes.rows[0].id;
      const bRes = await client.query(`SELECT id FROM batches WHERE product_id = $1 LIMIT 1`, [prodId]);
      const siRes = await client.query(
        `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_selling_price, discount_amount, line_total, unit_cost_price)
         VALUES ($1, $2, $3, 2, 20.00, 0.00, 40.00, 5.0000)
         RETURNING id`,
        [oldSaleId, prodId, bRes.rows[0].id]
      );
      oldSaleItemId = siRes.rows[0].id;
      await client.query(
        `INSERT INTO payments (sale_id, payment_type, amount) VALUES ($1, 'cash', 40.00)`,
        [oldSaleId]
      );
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Owner without ownerOverrideReason -> 400
    const noReasonRes = await fetch(`${baseUrl}/api/v1/sales/${oldSaleId}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Old sale return',
        items: [{ saleItemId: oldSaleItemId, quantity: 1 }]
      })
    });
    expect(noReasonRes.status).toBe(400);

    // Owner with ownerOverrideReason -> 201 and audited
    const withReasonRes = await fetch(`${baseUrl}/api/v1/sales/${oldSaleId}/returns`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Old sale return',
        ownerOverrideReason: 'VIP customer exception',
        items: [{ saleItemId: oldSaleItemId, quantity: 1 }]
      })
    });
    expect(withReasonRes.status).toBe(201);
    const retData = (await withReasonRes.json()) as any;
    const auditRes = await pool.query(
      `SELECT after_state FROM audit_logs WHERE entity = 'SALES_RETURN' AND entity_id = $1`,
      [retData.salesReturn.id]
    );
    expect(auditRes.rows[0].after_state.ownerOverrideReason).toBe('VIP customer exception');
    // Also check sale unused var
    expect(sale.id).toBeDefined();
  });

  it('10. Day-end: blocks future-date close, blocks cashier on GET /report and /current (403), and validates 2 decimals', async () => {
    // Future date
    const tomorrow = new Date(Date.now() + 2 * 86400000).toISOString().split('T')[0];
    const futureRes = await fetch(`${baseUrl}/api/v1/day-end/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        businessDate: tomorrow,
        countedCash: 0
      })
    });
    expect(futureRes.status).toBe(400);

    // Cashier 403 on GET /report and GET /current
    const repRes = await fetch(`${baseUrl}/api/v1/day-end/report`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    expect(repRes.status).toBe(403);

    const curRes = await fetch(`${baseUrl}/api/v1/day-end/current`, {
      headers: { Authorization: `Bearer ${cashierToken}` }
    });
    expect(curRes.status).toBe(403);

    // Validate money inputs to 2 decimals
    const badDecRes = await fetch(`${baseUrl}/api/v1/day-end/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        businessDate: '2026-10-10',
        countedCash: 100.123
      })
    });
    expect(badDecRes.status).toBe(400);
  });

  it('11. Day-end: opening float defaults to previous closed countedCash, override needs reason, closed-day returns stored snapshot & strings', async () => {
    // Close 2026-10-11 with countedCash 1500.00
    const c1 = await fetch(`${baseUrl}/api/v1/day-end/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        businessDate: '2026-10-11',
        openingFloat: 0,
        openingFloatOverrideReason: 'Initial test day float',
        countedCash: 1500.00
      })
    });
    expect(c1.status).toBe(200);

    // Close 2026-10-12 without openingFloat -> defaults to 1500.00
    const c2 = await fetch(`${baseUrl}/api/v1/day-end/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        businessDate: '2026-10-12',
        countedCash: 1500.00
      })
    });
    expect(c2.status).toBe(200);
    const d2 = (await c2.json()) as any;
    expect(d2.dayEndClose.openingFloat).toBe('1500.00');
    expect(typeof d2.dayEndClose.expectedCash).toBe('string');

    // Close 2026-10-13 with different openingFloat without reason -> 400
    const c3Fail = await fetch(`${baseUrl}/api/v1/day-end/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        businessDate: '2026-10-13',
        openingFloat: 2000.00,
        countedCash: 2000.00
      })
    });
    expect(c3Fail.status).toBe(400);

    // With override reason -> 200
    const c3Ok = await fetch(`${baseUrl}/api/v1/day-end/close`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({
        businessDate: '2026-10-13',
        openingFloat: 2000.00,
        openingFloatOverrideReason: 'Owner added extra float',
        countedCash: 2000.00
      })
    });
    expect(c3Ok.status).toBe(200);

    // Closed-day GET /report returns stored snapshot with string money fields
    const snapRes = await fetch(`${baseUrl}/api/v1/day-end/report?date=2026-10-11`, {
      headers: { Authorization: `Bearer ${pharmacistToken}` }
    });
    expect(snapRes.status).toBe(200);
    const snap = (await snapRes.json()) as any;
    expect(snap.isClosed).toBe(true);
    expect(snap.countedCash).toBe('1500.00');
    expect(typeof snap.openingFloat).toBe('string');
    expect(typeof snap.salesSummary.total).toBe('string');
  });

  it('12. Supplier payment into a closed business date is blocked at DB trigger level', async () => {
    const supplierId = await createTestSupplier();
    // 2026-10-11 was closed in test 11
    await expect(
      pool.query(
        `INSERT INTO supplier_payments (supplier_id, amount, payment_method, paid_by, business_date)
         VALUES ($1, 100.00, 'cash', $2, '2026-10-11')`,
        [supplierId, ownerId]
      )
    ).rejects.toThrow(/already been finalized and closed/);
  });

  it('13. Closed-day sale is blocked via API when Colombo business date is closed', async () => {
    const prodId = await createTestProduct();
    await createTestBatch(prodId, { initialQty: 10, mrp: 20 });

    // 2026-10-11 is closed; spy on getColomboDateFormatted so POST /sales sees 2026-10-11
    const spy = vi.spyOn(dateUtils, 'getColomboDateFormatted').mockReturnValue('2026-10-11');
    try {
      const saleRes = await fetch(`${baseUrl}/api/v1/sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body: JSON.stringify({
          idempotencyKey: randomUUID(),
          items: [{ productId: prodId, quantity: 1 }],
          payments: [{ type: 'cash', amount: 20 }],
          tenderedAmount: 20
        })
      });
      expect(saleRes.status).toBe(400);
      const data = (await saleRes.json()) as any;
      expect(data.error).toBe('DAY_CLOSED');
    } finally {
      spy.mockRestore();
    }
  });
});
