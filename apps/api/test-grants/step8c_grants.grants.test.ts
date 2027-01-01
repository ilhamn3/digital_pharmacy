import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import pg from 'pg';
import Decimal from 'decimal.js';
import { pool } from '../src/db/pool.js';
import { app } from '../src/index.js';
import * as dateUtils from '../src/utils/date.js';

/**
 * Step 8c fix pass: REAL ROLE GRANT TEST.
 *
 * Runs only via `npm run test:grants`, which resets pharmacy_test with ONLY the privileges that
 * the migrations (001-014) grant (no broad test GRANTs), exactly like production. The API connects as
 * pharmacy_app and every Step 8c flow is exercised through HTTP. Test fixtures that the app itself
 * never writes (a sale dated 15 days ago) are inserted with the admin connection, so a missing
 * grant can only be hidden by the app's own code paths, never by the test.
 *
 * Finally, pharmacy_app must NOT be able to UPDATE or DELETE the append-only tables.
 */

const today = () => dateUtils.getColomboDateFormatted(new Date());

function adminTestUrl(): string {
  const raw = process.env.MIGRATION_DATABASE_URL;
  if (!raw) throw new Error('MIGRATION_DATABASE_URL is not set: the grants test needs the admin URL from .env for fixtures.');
  const u = new URL(raw);
  u.pathname = '/pharmacy_test';
  return u.toString();
}

describe('Step 8c grants: pharmacy_app with migration grants only', () => {
  let server: Server;
  let baseUrl = '';
  let admin: pg.Client;
  const tokens = { owner: '', pharmacist: '', cashier: '' };
  let ownerId = '';
  type Role = keyof typeof tokens;
  const uniq = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  async function api(method: string, path: string, role: Role, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${tokens[role]}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
      },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, body: json, text };
  }
  const ok = (r: { status: number; body: any }, ...expected: number[]) =>
    expect(expected, `${r.status} ${JSON.stringify(r.body)}`).toContain(r.status);

  // Shared state across the ordered flows below.
  let supplierId = '';
  let productId = '';

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: adminTestUrl() });
    await admin.connect();
    const db = await admin.query(`SELECT current_database() AS d`);
    if (db.rows[0].d !== 'pharmacy_test') throw new Error('grants test must run on pharmacy_test only');

    // Refuse to run on a DB that has the broad test grants: they would hide a missing GRANT.
    const broad = await admin.query(
      `SELECT has_column_privilege('pharmacy_app', 'pending_supplier_returns', 'quantity', 'UPDATE') AS q,
              has_table_privilege('pharmacy_app', 'supplier_return_credits', 'UPDATE') AS c`
    );
    if (broad.rows[0].q || broad.rows[0].c) {
      throw new Error('pharmacy_test has the broad test grants. Run `npm run test:grants`, which resets it with migration grants only.');
    }
    const who = await pool.query(`SELECT current_user AS u`);
    expect(who.rows[0].u).toBe('pharmacy_app');

    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
        resolve();
      });
    });
    const login = async (username: string) => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      const body = (await res.json()) as any;
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body;
    };
    const o = await login('admin');
    tokens.owner = o.accessToken;
    ownerId = o.user.id;
    tokens.pharmacist = (await login('pharmacist')).accessToken;
    tokens.cashier = (await login('cashier')).accessToken;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (admin) await admin.end();
  });

  it('settings update: VAT, loose rounding, return window (owner)', async () => {
    ok(await api('PUT', '/api/v1/settings/tax_rate', 'owner', { value: { rate: 10 } }), 200);
    ok(await api('PUT', '/api/v1/settings/prices_include_tax', 'owner', { value: { enabled: false } }), 200);
    ok(await api('PUT', '/api/v1/settings/loose_price_rounding', 'owner', { value: { step: 0.5 } }), 200);
    ok(await api('PUT', '/api/v1/settings/customer_return_window_days', 'owner', { value: { days: 7 } }), 200);
    ok(await api('GET', '/api/v1/settings/pos-config', 'cashier'), 200);
  });

  it('product with taxable flag and loose price; supplier with credit terms', async () => {
    const p = await api('POST', '/api/v1/products', 'pharmacist', {
      name: `GR Product ${uniq()}`,
      category: 'Grants',
      unit: 'tablet',
      packSize: 12,
      isTaxable: true
    });
    ok(p, 201);
    productId = p.body.product.id;
    ok(await api('PUT', `/api/v1/products/${productId}`, 'owner', { loosePrice: null }), 200);

    const s = await api('POST', '/api/v1/suppliers', 'owner', { name: `GR Supplier ${uniq()}`, creditDays: 30, creditLimit: '100000.00' });
    ok(s, 201);
    supplierId = s.body.supplier.id;
    ok(await api('PUT', `/api/v1/suppliers/${supplierId}`, 'owner', { creditDays: 45 }), 200);

    const name = `GR CSV ${uniq()}`;
    const csv = [
      'product_name,category,unit,pack_size,is_taxable,batch_no,expiry_date,quantity,cost_price,mrp,reorder_level',
      `${name},Grants,tablet,10,false,GRCSV-${uniq()},2029-12-31,20,1.00,2.00,5`
    ].join('\r\n');
    ok(await api('POST', '/api/v1/products/import-csv', 'owner', { csvContent: csv }), 200, 201);
  });

  it('GRN with pack MRP and an owner due date (batches.pack_price, supplier ledger)', async () => {
    const r = await api('POST', '/api/v1/purchases', 'owner', {
      idempotencyKey: randomUUID(),
      supplierId,
      invoiceNo: `GR-INV-${uniq()}`,
      purchaseDate: today(),
      dueDate: today(),
      items: [{ productId, batchNo: `GR${uniq()}`, expiryDate: '2029-12-31', packsReceived: 10, packCost: 18, packSize: 12, packMrp: 25 }]
    });
    ok(r, 201);
    expect(r.body.items[0].packPrice).toBe('25.00');
  });

  it('opening stock import with pack_mrp: dry run and commit', async () => {
    const barcode = (await admin.query(`SELECT barcode FROM products WHERE id = $1`, [productId])).rows[0].barcode;
    let code = barcode;
    if (!code) {
      code = `GRBC${uniq()}`;
      await admin.query(`UPDATE products SET barcode = $2 WHERE id = $1`, [productId, code]);
    }
    const csv = ['barcode,batch_no,expiry_date,quantity,cost_price,pack_mrp', `${code},GROS-${uniq()},2029-06-30,24,1.5000,25.00`].join('\n');
    const dry = await api('POST', '/api/v1/stock/opening-import?dry_run=true', 'owner', { csvContent: csv, dryRun: true });
    ok(dry, 200);
    expect(dry.body.validCount).toBe(1);
    ok(await api('POST', '/api/v1/stock/opening-import', 'owner', { csvContent: csv, filename: `gr_${uniq()}.csv` }), 201);
  });

  let vatSale: any;
  it('loose + pack sale with bill discount and VAT (owner, discount over the cashier limit); hold bill with a loose line', async () => {
    const items = [
      { productId, quantity: 1, sellMode: 'pack' },
      { productId, quantity: 3, sellMode: 'loose' }
    ];
    const quote = await api('POST', '/api/v1/sales/quote', 'owner', { items, billDiscount: 3.25 });
    ok(quote, 200);
    const total = Number(quote.body.quote.totalAmount);
    expect(total).toBe(32.18);
    const s = await api('POST', '/api/v1/sales', 'owner', {
      idempotencyKey: randomUUID(),
      items,
      billDiscount: 3.25,
      payments: [{ type: 'cash', amount: total }],
      tenderedAmount: total
    });
    ok(s, 201);
    vatSale = s.body.sale;
    expect(vatSale).toMatchObject({ taxAmount: 2.93, totalAmount: 32.18 });
    ok(await api('GET', `/api/v1/sales/${vatSale.id}/receipt`, 'owner'), 200);
    // A cashier loose sale without discount.
    const loose = [{ productId, quantity: 2, sellMode: 'loose' }];
    const cq = await api('POST', '/api/v1/sales/quote', 'cashier', { items: loose });
    ok(cq, 200);
    const ct = Number(cq.body.quote.totalAmount);
    ok(await api('POST', '/api/v1/sales', 'cashier', {
      idempotencyKey: randomUUID(), items: loose, payments: [{ type: 'cash', amount: ct }], tenderedAmount: ct
    }), 201);

    const hold = await api('POST', '/api/v1/hold-bills', 'cashier', { items: [{ productId, quantity: 2, sellMode: 'loose' }] });
    ok(hold, 201);
    const holdId = hold.body.holdBill?.id ?? hold.body.id;
    ok(await api('GET', '/api/v1/hold-bills', 'cashier'), 200);
    ok(await api('POST', `/api/v1/hold-bills/${holdId}/discard`, 'cashier', {}), 200);
  });

  it('in-window return of the VAT sale (restocked) by the pharmacist', async () => {
    const pack = vatSale.items.find((i: any) => i.sellMode === 'pack');
    const r = await api('POST', `/api/v1/sales/${vatSale.id}/returns`, 'pharmacist', {
      idempotencyKey: randomUUID(),
      refundMethod: 'cash',
      reason: 'Changed mind',
      items: [{ saleItemId: pack.id, quantity: 12 }]
    });
    ok(r, 201);
    expect(r.body.salesReturn.refundAmount).toBe('24.75');
  });

  /** A 15-day-old cash sale of `qty` units, written by the admin connection (fixture only). */
  async function oldSale(qty: number, cost: string) {
    await admin.query('BEGIN'); // the sale/sale_items integrity check is deferred to COMMIT
    const batch = await admin.query(
      `INSERT INTO batches (product_id, supplier_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, '2029-12-31', $4, 2.08, 0, 0, true) RETURNING id`,
      [productId, supplierId, `GROLD${uniq()}`, cost]
    );
    const when = new Date(`${dateUtils.getColomboDateFormatted(new Date(Date.now() - 15 * 86400000))}T12:00:00+05:30`).toISOString();
    const total = new Decimal('2.50').times(qty).toFixed(2);
    const s = await admin.query(
      `INSERT INTO sales (bill_no, cashier_id, subtotal, discount_amount, total_amount, paid_amount, tendered_amount,
                          change_amount, balance_due, payment_status, status, created_at)
       VALUES ($1, $2, $3, 0.00, $3, $3, $3, 0.00, 0.00, 'paid', 'completed', $4) RETURNING id`,
      [`GR-OLD-${uniq()}`, ownerId, total, when]
    );
    const si = await admin.query(
      `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_selling_price, discount_amount, line_total, unit_cost_price)
       VALUES ($1, $2, $3, $4, 2.50, 0.00, $5, $6) RETURNING id`,
      [s.rows[0].id, productId, batch.rows[0].id, qty, total, cost]
    );
    await admin.query(`INSERT INTO payments (sale_id, payment_type, amount) VALUES ($1, 'cash', $2)`, [s.rows[0].id, total]);
    await admin.query('COMMIT');
    return { saleId: s.rows[0].id as string, saleItemId: si.rows[0].id as string };
  }

  const pendingIds: string[] = [];
  it('late returns: refunded, not restocked, queued (owner)', async () => {
    for (const qty of [2, 1, 1]) {
      const { saleId, saleItemId } = await oldSale(qty, '1.5000');
      const r = await api('POST', `/api/v1/sales/${saleId}/returns`, 'owner', {
        idempotencyKey: randomUUID(),
        refundMethod: 'cash',
        reason: 'Customer return',
        lateReturnReason: 'Brought back after 15 days',
        items: [{ saleItemId, quantity: qty }]
      });
      ok(r, 201);
      const row = await pool.query(`SELECT id FROM pending_supplier_returns WHERE sales_return_item_id = $1`, [r.body.salesReturn.items[0].id]);
      pendingIds.push(row.rows[0].id);
    }
  });

  it('pending list and count; send (no ledger); supplier credit (ledger); write-offs', async () => {
    const list = await api('GET', '/api/v1/supplier-returns/pending?status=open', 'pharmacist');
    ok(list, 200);
    expect(list.body.items.map((i: any) => i.id)).toEqual(expect.arrayContaining(pendingIds));
    ok(await api('GET', '/api/v1/supplier-returns/pending/count', 'pharmacist'), 200);

    const balance = async () =>
      (await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [supplierId])).rows[0].b as string;
    const before = await balance();

    // Item 0 + 1 sent together; item 2 written off straight from pending.
    const sent = await api('POST', '/api/v1/supplier-returns/pending/send', 'pharmacist', {
      pendingIds: [pendingIds[0], pendingIds[1]],
      supplierId,
      reason: 'Late customer returns',
      idempotencyKey: randomUUID()
    });
    ok(sent, 201);
    expect(await balance()).toBe(before);

    // Supplier refused item 1 after it was sent: owner writes it off.
    ok(await api('POST', `/api/v1/supplier-returns/pending/${pendingIds[1]}/write-off`, 'owner', { reason: 'Supplier refused' }), 200);
    ok(await api('POST', `/api/v1/supplier-returns/pending/${pendingIds[2]}/write-off`, 'owner', { reason: 'Damaged, not returnable' }), 200);

    const credit = await api('POST', '/api/v1/supplier-returns/pending/credit', 'pharmacist', {
      supplierReturnId: sent.body.supplierReturn.id,
      amount: '2.75',
      reference: 'CN-GR-1',
      idempotencyKey: randomUUID()
    });
    ok(credit, 201);
    expect(credit.body.supplierReturn.credit).toMatchObject({ amount: '2.75', valueAtCost: '3.00' });
    expect(await balance()).toBe(new Decimal(before).minus('2.75').toFixed(2));
    ok(await api('GET', `/api/v1/supplier-returns/${sent.body.supplierReturn.id}`, 'owner'), 200, 404);
    ok(await api('GET', '/api/v1/supplier-returns/pending?status=all', 'owner'), 200);
  });

  it('Step 8d: settings, supplier window, credit note over two shipments, expiring list, internal alerts', async () => {
    ok(await api('PUT', '/api/v1/settings/supplier_return_urgent_days', 'owner', { value: { days: 75 } }), 200);
    ok(await api('PUT', '/api/v1/settings/supplier_return_urgent_days', 'owner', { value: { days: 70 } }), 200);
    ok(await api('PUT', `/api/v1/suppliers/${supplierId}`, 'owner', { returnDeadlineDays: 50, returnWindowStartDays: 100 }), 200);

    const shipments: string[] = [];
    for (const qty of [2, 1]) {
      const { saleId, saleItemId } = await oldSale(qty, '1.5000');
      const r = await api('POST', `/api/v1/sales/${saleId}/returns`, 'owner', {
        idempotencyKey: randomUUID(), refundMethod: 'cash', reason: 'Customer return', lateReturnReason: 'Late', items: [{ saleItemId, quantity: qty }]
      });
      ok(r, 201);
      const row = await pool.query(`SELECT id FROM pending_supplier_returns WHERE sales_return_item_id = $1`, [r.body.salesReturn.items[0].id]);
      const sent = await api('POST', '/api/v1/supplier-returns/pending/send', 'pharmacist', {
        pendingIds: [row.rows[0].id], supplierId, reason: 'Late', idempotencyKey: randomUUID()
      });
      ok(sent, 201);
      shipments.push(sent.body.supplierReturn.id);
    }
    const creditable = await api('GET', `/api/v1/supplier-returns/creditable?supplierId=${supplierId}`, 'pharmacist');
    ok(creditable, 200);
    expect(creditable.body.totalValueAtCost).toBe('4.50');
    const note = await api('POST', '/api/v1/supplier-credit-notes', 'pharmacist', {
      supplierId, creditNoteNumber: `CN-8D-${uniq()}`, creditNoteDate: today(), totalAmount: '4.50', idempotencyKey: randomUUID(),
      allocations: [{ supplierReturnId: shipments[0], amount: '3.00' }, { supplierReturnId: shipments[1], amount: '1.50' }]
    });
    ok(note, 201);
    ok(await api('GET', '/api/v1/supplier-credit-notes', 'owner'), 200);

    // Returns from stock: created, credited with a different amount, written off.
    const stockReturn = async () => {
      const b = await pool.query(`SELECT id FROM batches WHERE current_quantity >= 1 AND is_active LIMIT 1`);
      const r = await api('POST', '/api/v1/supplier-returns', 'pharmacist', {
        supplierId, reason: 'Near expiry', items: [{ batchId: b.rows[0].id, quantity: 1, unitCost: 2 }], idempotencyKey: randomUUID()
      });
      ok(r, 201);
      return r.body.supplierReturn.id as string;
    };
    const payable = async () => (await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [supplierId])).rows[0].b as string;
    const before = await payable();
    const [credited, refused] = [await stockReturn(), await stockReturn()];
    expect(await payable()).toBe(before);
    ok(await api('POST', '/api/v1/supplier-returns/pending/credit', 'pharmacist', { supplierReturnId: credited, amount: '1.75', reference: 'CN-GS', idempotencyKey: randomUUID() }), 201);
    expect(await payable()).toBe(new Decimal(before).minus('1.75').toFixed(2));
    ok(await api('POST', `/api/v1/supplier-returns/${refused}/write-off`, 'owner', { reason: 'Supplier refused' }), 200);
    ok(await api('GET', '/api/v1/supplier-returns', 'owner'), 200);
    ok(await api('GET', '/api/v1/suppliers', 'pharmacist'), 200);
    ok(await api('GET', `/api/v1/supplier-credit-notes/${note.body.creditNote.id}`, 'owner'), 200);
    ok(await api('GET', `/api/v1/suppliers/${supplierId}/ledger`, 'owner'), 200);
    ok(await api('GET', '/api/v1/supplier-returns/expiring', 'pharmacist'), 200);
    ok(await api('GET', '/api/v1/supplier-returns/expiring/summary', 'pharmacist'), 200);

    const saved = process.env.AGENT_SERVICE_TOKEN;
    process.env.AGENT_SERVICE_TOKEN = `grants-test-${randomUUID()}`;
    try {
      const res = await fetch(`${baseUrl}/api/internal/reports/expiry-alerts`, { headers: { Authorization: `Bearer ${process.env.AGENT_SERVICE_TOKEN}` } });
      expect(res.status).toBe(200);
    } finally {
      if (saved === undefined) delete process.env.AGENT_SERVICE_TOKEN;
      else process.env.AGENT_SERVICE_TOKEN = saved;
    }
  });

  it('Step 8d: the triggers stop even the table owner from changing a credit note', async () => {
    for (const table of ['supplier_credit_notes', 'supplier_credit_note_allocations', 'supplier_return_write_offs']) {
      const id = (await admin.query(`SELECT id FROM ${table} LIMIT 1`)).rows[0].id;
      for (const sql of [`UPDATE ${table} SET id = id WHERE id = '${id}'`, `DELETE FROM ${table} WHERE id = '${id}'`, `TRUNCATE ${table} CASCADE`]) {
        const err = await admin.query(sql).then(() => null, (e) => e);
        expect(err?.code, sql).toBe('P0001'); // RAISE EXCEPTION, not a privilege or FK error
      }
      const agent = await admin.query(`SELECT has_table_privilege('pharmacy_agent', $1, 'SELECT') AS p`, [table]);
      expect(agent.rows[0].p).toBe(false);
    }
    // The commit-time check, for an allocation added later.
    const note = (await admin.query(`SELECT id, supplier_id FROM supplier_credit_notes LIMIT 1`)).rows[0];
    const other = (await admin.query(
      `SELECT r.id FROM supplier_returns r WHERE NOT EXISTS (SELECT 1 FROM supplier_credit_note_allocations a WHERE a.supplier_return_id = r.id) LIMIT 1`
    )).rows[0];
    const err = await admin
      .query(`INSERT INTO supplier_credit_note_allocations (credit_note_id, supplier_return_id, allocated_amount, value_at_cost) VALUES ($1, $2, 1, 1)`, [note.id, other.id])
      .then(() => null, (e) => e);
    expect(err?.message).toMatch(/do not equal the total/);
  });

  it('customer opening balances import: dry run and commit (owner)', async () => {
    const phone = `07${Math.floor(10000000 + Math.random() * 89999999)}`;
    const csv = `customer_name,phone,opening_balance,as_of_date,credit_limit\r\nGR Customer ${uniq()},${phone},1250.50,${today()},2000\r\n`;
    const dry = await api('POST', '/api/v1/customers/import-opening-balances', 'owner', { csvContent: csv, filename: 'gr.csv', dryRun: true });
    ok(dry, 200);
    expect(dry.body.canCommit).toBe(true);
    const commit = await api('POST', '/api/v1/customers/import-opening-balances', 'owner', {
      csvContent: csv,
      filename: 'gr.csv',
      fileHash: dry.body.fileHash
    });
    ok(commit, 201);
    ok(await api('GET', '/api/v1/customers/opening-balance-imports', 'owner'), 200);
  });

  it('supplier dues and the Step 8c reports', async () => {
    ok(await api('GET', `/api/v1/suppliers/${supplierId}/dues`, 'owner'), 200);
    for (const path of [
      '/api/v1/reports/supplier-invoices-due',
      '/api/v1/reports/supplier-invoices-due/export.csv',
      '/api/v1/reports/supplier-dues',
      '/api/v1/reports/stock-valuation',
      '/api/v1/reports/stock-valuation/export.csv',
      `/api/v1/reports/summary?from=${today()}&to=${today()}`,
      `/api/v1/reports/categories?from=${today()}&to=${today()}`,
      `/api/v1/reports/top-products?from=${today()}&to=${today()}`,
      '/api/v1/reports/credit-outstanding'
    ]) {
      const r = await api('GET', path, 'owner');
      expect(r.status, `${path}: ${r.text.slice(0, 200)}`).toBe(200);
    }
    ok(await api('GET', `/api/v1/day-end/report?date=${today()}`, 'owner'), 200);
  });

  // ---------------------------------------------------------------------------------------------
  // Privileges: append-only tables cannot be changed by pharmacy_app.
  // ---------------------------------------------------------------------------------------------
  const APPEND_ONLY = [
    'stock_movements',
    'supplier_ledger',
    'customer_ledger',
    'audit_logs',
    'payments',
    'customer_payments',
    'supplier_payments',
    'sales_return_items',
    'supplier_return_items',
    'supplier_return_credits',
    'supplier_credit_notes',
    'supplier_credit_note_allocations',
    'supplier_return_write_offs',
    'customer_opening_balance_imports'
  ];

  it('pharmacy_app cannot UPDATE or DELETE append-only tables (privilege or trigger)', async () => {
    const report: string[] = [];
    for (const table of APPEND_ONLY) {
      const id = (await admin.query(`SELECT id FROM ${table} LIMIT 1`)).rows[0]?.id;
      if (!id) {
        // No row yet in a fresh DB: a trigger only fires on a row, so require the privilege to be
        // missing or a BEFORE UPDATE/DELETE row trigger to exist.
        for (const op of ['UPDATE', 'DELETE'] as const) {
          const priv = (await admin.query(`SELECT has_table_privilege('pharmacy_app', $1, $2) AS p`, [table, op])).rows[0].p;
          const bit = op === 'UPDATE' ? 16 : 8;
          const trig = await admin.query(
            `SELECT 1 FROM pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal AND (tgtype & 2) = 2 AND (tgtype & $2) = $2`,
            [table, bit]
          );
          expect(!priv || trig.rows.length > 0, `${op} ${table}`).toBe(true);
          report.push(`${op} ${table}: ${!priv ? 'no privilege' : 'trigger'} (no row to try)`);
        }
        continue;
      }
      for (const stmt of [`UPDATE ${table} SET id = id WHERE id = $1`, `DELETE FROM ${table} WHERE id = $1`]) {
        const err = await pool.query(stmt, [id]).then(
          () => null,
          (e) => e
        );
        expect(err, `${stmt} must fail`).not.toBeNull();
        report.push(`${stmt.split(' ')[0]} ${table}: ${err.code === '42501' ? 'permission denied' : `trigger (${err.code})`}`);
      }
    }
    // Step 8c tables are protected by privilege, not only by triggers.
    for (const table of ['supplier_return_credits', 'supplier_credit_notes', 'supplier_credit_note_allocations', 'customer_opening_balance_imports']) {
      for (const priv of ['UPDATE', 'DELETE', 'TRUNCATE']) {
        const r = await admin.query(`SELECT has_table_privilege('pharmacy_app', $1, $2) AS p`, [table, priv]);
        expect(r.rows[0].p, `${priv} on ${table}`).toBe(false);
      }
    }
    // pending_supplier_returns: no DELETE; UPDATE only on the workflow columns.
    const del = await admin.query(`SELECT has_table_privilege('pharmacy_app', 'pending_supplier_returns', 'DELETE') AS p`);
    expect(del.rows[0].p).toBe(false);
    for (const col of ['quantity', 'unit_cost', 'batch_id', 'supplier_id', 'sales_return_item_id']) {
      const r = await admin.query(`SELECT has_column_privilege('pharmacy_app', 'pending_supplier_returns', $1, 'UPDATE') AS p`, [col]);
      expect(r.rows[0].p, `UPDATE(${col})`).toBe(false);
    }
    const id = pendingIds[0];
    const e = await pool.query(`UPDATE pending_supplier_returns SET quantity = 99 WHERE id = $1`, [id]).catch((x) => x);
    expect(e.code).toBe('42501');
    const d = await pool.query(`DELETE FROM pending_supplier_returns WHERE id = $1`, [id]).catch((x) => x);
    expect(d.code).toBe('42501');

    // No hard deletes on business tables.
    for (const table of ['sales', 'sale_items', 'batches', 'purchases', 'products', 'customers', 'suppliers', 'sales_returns', 'supplier_returns']) {
      const r = await admin.query(`SELECT has_table_privilege('pharmacy_app', $1, 'DELETE') AS p`, [table]);
      expect(r.rows[0].p, `DELETE on ${table}`).toBe(false);
    }
    console.log(`[grants] append-only protection:\n  ${report.join('\n  ')}`);
  });
});
