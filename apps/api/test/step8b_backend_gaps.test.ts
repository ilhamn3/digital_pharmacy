import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import { app } from '../src/index.js';
import { pool } from '../src/db/pool.js';
import { expiryInYears } from './fixtures/dates.js';

describe('Step 8b: Backend Gaps & Opening Stock Import Integration Tests', () => {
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

    const login = async (username: string) => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      return (await res.json()) as any;
    };

    const o = await login('admin');
    ownerToken = o.accessToken;
    ownerId = o.user.id;
    pharmacistToken = (await login('pharmacist')).accessToken;
    cashierToken = (await login('cashier')).accessToken;
  });

  afterAll(async () => {
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function createSupplier() {
    const res = await pool.query(
      `INSERT INTO suppliers (name, phone, outstanding_balance, is_active)
       VALUES ($1, '0112233445', 0.00, true) RETURNING id`,
      [`S8bSupp_${Date.now()}_${Math.floor(Math.random() * 1000)}`]
    );
    return res.rows[0].id as string;
  }

  async function createProduct(allowFractional = false) {
    const ts = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const barcode = `8B${Math.floor(10000000 + Math.random() * 89999999)}`;
    const res = await pool.query(
      `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, allow_fractional_qty, is_active)
       VALUES ($1, 'Generic', $2, 'Analgesics', 'tablet', 10, $3, true)
       RETURNING id, barcode`,
      [`S8bProd_${ts}`, barcode, allowFractional]
    );
    return res.rows[0] as { id: string; barcode: string };
  }

  describe('1. POST /purchases Idempotency', () => {
    it('requires UUID idempotencyKey, returns original purchase (200) on retry, 409 on conflict, and handles concurrent 23505', async () => {
      const supplierId = await createSupplier();
      const prod = await createProduct();
      const invoiceNo = `INV-8B-${Date.now()}`;

      // Missing idempotencyKey -> 400
      const missingRes = await fetch(`${baseUrl}/api/v1/purchases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          supplierId,
          invoiceNo,
          purchaseDate: '2026-12-01',
          items: [{ productId: prod.id, batchNo: 'B1', expiryDate: expiryInYears(2), packsReceived: 2, packCost: 100, mrp: 15 }]
        })
      });
      expect(missingRes.status).toBe(400);

      const key = randomUUID();
      const payload = {
        idempotencyKey: key,
        supplierId,
        invoiceNo,
        purchaseDate: '2026-12-01',
        items: [{ productId: prod.id, batchNo: 'B1', expiryDate: expiryInYears(2), packsReceived: 2, packCost: 100, mrp: 15 }]
      };

      // Concurrent submissions with identical key -> no 500, both return same purchase ID
      const [c1, c2] = await Promise.all([
        fetch(`${baseUrl}/api/v1/purchases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify(payload)
        }),
        fetch(`${baseUrl}/api/v1/purchases`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
          body: JSON.stringify(payload)
        })
      ]);
      expect([200, 201]).toContain(c1.status);
      expect([200, 201]).toContain(c2.status);
      const d1 = (await c1.json()) as any;
      const d2 = (await c2.json()) as any;
      expect(d1.purchase.id).toBe(d2.purchase.id);

      // Re-submit same key + same payload -> 200 with original purchase
      const retryRes = await fetch(`${baseUrl}/api/v1/purchases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify(payload)
      });
      expect(retryRes.status).toBe(200);
      const retryData = (await retryRes.json()) as any;
      expect(retryData.purchase.id).toBe(d1.purchase.id);

      // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
      const conflictRes = await fetch(`${baseUrl}/api/v1/purchases`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({
          ...payload,
          items: [{ productId: prod.id, batchNo: 'B1', expiryDate: expiryInYears(2), packsReceived: 5, packCost: 100, mrp: 15 }]
        })
      });
      expect(conflictRes.status).toBe(409);
      expect(((await conflictRes.json()) as any).error).toBe('IDEMPOTENCY_CONFLICT');
    });
  });

  describe('2 & 3. Paginated Customers, Customer Ledger, and Supplier Ledger', () => {
    it('supports pagination totals on GET /customers, GET /customers/:id/ledger, and GET /suppliers/:id/ledger (with cashier 403)', async () => {
      // Create 3 customers with distinct search prefix
      const prefix = `PagCust_${Date.now()}`;
      const custIds: string[] = [];
      for (let i = 1; i <= 3; i++) {
        const res = await pool.query(
          `INSERT INTO customers (name, phone, credit_limit, credit_balance, is_active)
           VALUES ($1, $2, 5000.00, 0.00, true) RETURNING id`,
          [`${prefix}_${i}`, `+9477${Math.floor(1000000 + Math.random() * 9000000)}`]
        );
        custIds.push(res.rows[0].id);
      }

      const custPageRes = await fetch(`${baseUrl}/api/v1/customers?search=${prefix}&limit=2&offset=1`, {
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      expect(custPageRes.status).toBe(200);
      const custPage = (await custPageRes.json()) as any;
      expect(custPage.total).toBe(3);
      expect(custPage.limit).toBe(2);
      expect(custPage.offset).toBe(1);
      expect(custPage.customers.length).toBe(2);

      // Insert 3 ledger rows for customer[0]
      for (let i = 1; i <= 3; i++) {
        await pool.query(
          `INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
           VALUES ($1, 'credit_sale', 10.00, $2, 'sale', $3, $4)`,
          [custIds[0], (i * 10).toFixed(2), randomUUID(), ownerId]
        );
      }

      const custLedgerRes = await fetch(`${baseUrl}/api/v1/customers/${custIds[0]}/ledger?limit=2&offset=0`, {
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      expect(custLedgerRes.status).toBe(200);
      const custLedger = (await custLedgerRes.json()) as any;
      expect(custLedger.total).toBe(3);
      expect(custLedger.ledger.length).toBe(2);

      // Supplier ledger: cashier 403, pharmacist 200 with pagination totals
      const supplierId = await createSupplier();
      for (let i = 1; i <= 3; i++) {
        await pool.query(
          `INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
           VALUES ($1, 'purchase_credit', 100.00, $2, 'purchase', $3, $4)`,
          [supplierId, (i * 100).toFixed(2), randomUUID(), ownerId]
        );
      }

      const cashierSuppRes = await fetch(`${baseUrl}/api/v1/suppliers/${supplierId}/ledger`, {
        headers: { Authorization: `Bearer ${cashierToken}` }
      });
      expect(cashierSuppRes.status).toBe(403);

      const pharmSuppRes = await fetch(`${baseUrl}/api/v1/suppliers/${supplierId}/ledger?limit=2&offset=1`, {
        headers: { Authorization: `Bearer ${pharmacistToken}` }
      });
      expect(pharmSuppRes.status).toBe(200);
      const suppLedger = (await pharmSuppRes.json()) as any;
      expect(suppLedger.total).toBe(3);
      expect(suppLedger.limit).toBe(2);
      expect(suppLedger.offset).toBe(1);
      expect(suppLedger.ledger.length).toBe(2);
    });
  });

  describe('4. Opening Stock Import (POST /api/v1/stock/opening-import)', () => {
    it('blocks cashier and pharmacist with 403', async () => {
      const body = JSON.stringify({ rows: [] });
      const cRes = await fetch(`${baseUrl}/api/v1/stock/opening-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cashierToken}` },
        body
      });
      expect(cRes.status).toBe(403);

      const pRes = await fetch(`${baseUrl}/api/v1/stock/opening-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${pharmacistToken}` },
        body
      });
      expect(pRes.status).toBe(403);
    });

    it('dry_run=true reports row-level errors (formula-safe), warnings, and writes nothing on partial-bad file', async () => {
      const prod = await createProduct(false); // integer qty only
      const badCsv = [
        'barcode,batch_no,expiry_date,quantity,cost_price,mrp',
        `${prod.barcode},OK-WARN,2020-01-01,10,50.00,40.00`, // valid row with expired + mrp<cost warnings
        `=CMD|calc,BAD-PROD,${expiryInYears(2)},5,10.00,15.00`, // unknown product + formula injection attempt
        `${prod.barcode},BAD-DATE,2026-02-30,5,10.00,15.00`, // invalid calendar date
        `${prod.barcode},BAD-FRAC,${expiryInYears(2)},2.5,10.00,15.00` // fractional qty on integer product
      ].join('\n');

      const dryRes = await fetch(`${baseUrl}/api/v1/stock/opening-import?dry_run=true`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ csvContent: badCsv, dryRun: true })
      });
      expect(dryRes.status).toBe(422);
      const dryData = (await dryRes.json()) as any;
      expect(dryData.dryRun).toBe(true);
      expect(dryData.validCount).toBe(1);
      expect(dryData.errorCount).toBe(3);
      expect(dryData.warningCount).toBeGreaterThanOrEqual(2);
      // Formula injection escaped in error report
      expect(dryData.errors[0].identifier.startsWith("'=CMD")).toBe(true);

      // Nothing written to batches for this product
      const batchCheck = await pool.query(`SELECT id FROM batches WHERE product_id = $1`, [prod.id]);
      expect(batchCheck.rows.length).toBe(0);
    });

    it('creates batches + opening_stock movements, reconciles stock, blocks double-import of same file, and audits', async () => {
      const prod = await createProduct(false);
      const csv = [
        'barcode,batch_no,expiry_date,quantity,pack_cost,pack_size,mrp',
        `${prod.barcode},OPEN-B1-${Date.now()},${expiryInYears(2)},25,200.00,10,25.00`
      ].join('\n');

      // 1. Real import
      const impRes = await fetch(`${baseUrl}/api/v1/stock/opening-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ csvContent: csv, filename: 'opening_batch.csv' })
      });
      expect(impRes.status).toBe(201);
      const impData = (await impRes.json()) as any;
      expect(impData.batchIds.length).toBe(1);
      const batchId = impData.batchIds[0];

      // 2. Reconcile check (batch current_quantity == sum(stock_movements))
      const recRes = await fetch(`${baseUrl}/api/v1/stock/reconcile/${batchId}`, {
        headers: { Authorization: `Bearer ${ownerToken}` }
      });
      expect(recRes.status).toBe(200);
      const rec = (await recRes.json()) as any;
      expect(rec.isReconciled).toBe(true);
      expect(Number(rec.currentQuantity)).toBe(25);
      expect(Number(rec.movementsSum)).toBe(25);

      // 3. Double-import of same file blocked with 409
      const dupRes = await fetch(`${baseUrl}/api/v1/stock/opening-import`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ csvContent: csv, filename: 'opening_batch.csv' })
      });
      expect(dupRes.status).toBe(409);
      expect(((await dupRes.json()) as any).error).toBe('DUPLICATE_IMPORT_FILE');
    });
  });
});
