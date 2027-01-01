import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import { pool } from '../src/db/pool.js';
import { app } from '../src/index.js';
import { getColomboDateFormatted } from '../src/utils/date.js';
import { parseExpiryDate } from '../src/utils/expiry-date.js';
import { allocateFefo } from '../src/services/fefo.service.js';
import { addDays } from '../src/services/reports/supplier-invoices.js';
import { getInventoryRisk, getSlowMovers, getStockValuation } from '../src/services/reports/index.js';
import { colomboDateSql, expiredSql, isSellableOn, sellableSql, stockNotice } from '../src/services/sellable-stock.service.js';

/** A batch is not sold on its expiry date, and a month-only expiry is stored as the month's last day. */
const today = () => getColomboDateFormatted(new Date());
const inDays = (n: number) => addDays(today(), n);

describe('Block sale on the expiry date', () => {
  let server: Server;
  let baseUrl = '';
  let ownerId = '';
  const tokens = { owner: '', pharmacist: '', cashier: '' };
  type Role = keyof typeof tokens;
  const uniq = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  async function api(method: string, path: string, role: Role | null, body?: unknown) {
    const res = await fetch(`${baseUrl}/api/v1${path}`, {
      method,
      headers: { ...(role ? { Authorization: `Bearer ${tokens[role]}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // CSV
    }
    return { status: res.status, body: json, text };
  }

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
        resolve();
      });
    });
    for (const [role, username] of [['owner', 'admin'], ['pharmacist', 'pharmacist'], ['cashier', 'cashier']] as const) {
      const r = await api('POST', '/auth/login', null, { username, password: 'password123' });
      expect(r.status).toBe(200);
      tokens[role] = r.body.accessToken;
      if (role === 'owner') ownerId = r.body.user.id;
    }
  });
  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function product(packSize = 1, reorderLevel = 0) {
    const r = await pool.query(
      `INSERT INTO products (name, barcode, category, unit, pack_size, reorder_level, is_rx_required, is_active)
       VALUES ($1, $2, $3, 'tablet', $4, $5, false, true) RETURNING id, name, barcode, category`,
      [`EXP Prod ${uniq()}`, `EXP_${uniq()}`, `EXP Cat ${uniq()}`, packSize, reorderLevel]
    );
    return r.rows[0] as { id: string; name: string; barcode: string; category: string };
  }
  async function batch(productId: string, batchNo: string, days: number, qty = 10) {
    const r = await pool.query(
      `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, 5, 20, $4, 0, true) RETURNING id`,
      [productId, batchNo, inDays(days), qty]
    );
    await pool.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
       VALUES ($1, 'opening_stock', $2, 'initial_seed', $1, $3)`,
      [r.rows[0].id, qty, ownerId]
    );
    return r.rows[0].id as string;
  }
  /** `quantity` in the entered unit; every batch here costs 20.00 per tablet. */
  const sell = (productId: string, quantity: number, role: Role = 'cashier', sellMode?: 'pack' | 'loose', packSize = 1) =>
    api('POST', '/sales', role, {
      idempotencyKey: randomUUID(),
      items: [{ productId, quantity, ...(sellMode ? { sellMode } : {}) }],
      payments: [{ type: 'cash', amount: 20 * quantity * (sellMode === 'pack' ? packSize : 1) }],
      tenderedAmount: 1000
    });
  const quote = (productId: string, quantity: number) => api('POST', '/sales/quote', 'cashier', { items: [{ productId, quantity }] });
  const left = async (batchId: string) => (await pool.query(`SELECT current_quantity::text AS q FROM batches WHERE id = $1`, [batchId])).rows[0].q;

  /** Runs `fn` with the owner's minimum shelf life setting changed, then restores it. */
  async function withMinShelfLife(days: number, fn: () => Promise<void>) {
    const saved = (await pool.query(`SELECT value FROM settings WHERE key = 'inventory_settings'`)).rows[0].value;
    await pool.query(`UPDATE settings SET value = value || $1::jsonb WHERE key = 'inventory_settings'`, [JSON.stringify({ min_sellable_shelf_life_days: days })]);
    try {
      await fn();
    } finally {
      await pool.query(`UPDATE settings SET value = $1::jsonb WHERE key = 'inventory_settings'`, [JSON.stringify(saved)]);
    }
  }

  // ---------------------------------------------------------------------------------------------
  describe('the shared rule', () => {
    it('changes at Colombo midnight, not UTC midnight, whatever the session time zone', async () => {
      const check = async (db: Pool, at: string) =>
        (
          await db.query(
            `SELECT ${sellableSql('b', colomboDateSql('$1::timestamptz'))} AS sellable, ${expiredSql('b', colomboDateSql('$1::timestamptz'))} AS expired
             FROM (SELECT DATE '2026-12-31' AS expiry_date, true AS is_active, 1::numeric AS current_quantity) b`,
            [at]
          )
        ).rows[0];
      const utc = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c timezone=UTC', max: 1 });
      try {
        for (const db of [pool, utc]) {
          // 30 December 23:59:59 in Colombo is 18:29:59 UTC.
          expect(await check(db, '2026-12-30T18:29:59Z')).toEqual({ sellable: true, expired: false });
          expect(await check(db, '2026-12-30T18:30:00Z')).toEqual({ sellable: false, expired: true });
        }
      } finally {
        await utc.end();
      }
    });

    it('the date helper used by the seed agrees', () => {
      expect(isSellableOn('2026-12-31', '2026-12-30')).toBe(true);
      expect(isSellableOn('2026-12-31', '2026-12-31')).toBe(false);
      expect(isSellableOn('2026-12-31', '2027-01-01')).toBe(false);
      expect(isSellableOn('2026-12-31', '2026-12-01', 30)).toBe(true);
      expect(isSellableOn('2026-12-31', '2026-12-02', 30)).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('selling', () => {
    it('blocks the expiry date for every role, and says which batch', async () => {
      const p = await product();
      const b = await batch(p.id, 'TODAY-1', 0);
      for (const role of ['cashier', 'pharmacist', 'owner'] as const) {
        const r = await sell(p.id, 1, role);
        expect([r.status, r.body.error]).toEqual([400, 'INSUFFICIENT_STOCK']);
        expect(r.body.message).toBe(`'${p.name}' cannot be sold. The only stock left is batch TODAY-1 (expires today, ${today()}).`);
        expect(r.body).toMatchObject({ availableQuantity: 0, skippedBatches: [{ batchNo: 'TODAY-1', reason: 'expired', daysToExpiry: 0, quantity: '10.00' }] });
        expect(r.text).not.toMatch(/cost/i);
      }
      expect((await quote(p.id, 1)).body.message).toMatch(/TODAY-1/);
      expect(await left(b)).toBe('10.00');
    });

    it('blocks packs and loose tablets alike', async () => {
      const p = await product(10);
      await batch(p.id, 'PACK-TODAY', 0, 50);
      for (const mode of ['pack', 'loose'] as const) {
        expect((await sell(p.id, 1, 'owner', mode)).body.error).toBe('INSUFFICIENT_STOCK');
      }
      const next = await batch(p.id, 'PACK-NEXT', 1, 50);
      expect((await sell(p.id, 1, 'cashier', 'pack', 10)).status).toBe(201);
      expect((await sell(p.id, 3, 'cashier', 'loose')).status).toBe(201);
      expect(await left(next)).toBe('37.00');
    });

    it('sells on the day before the expiry date', async () => {
      const p = await product();
      const b = await batch(p.id, 'TOMORROW', 1);
      const r = await sell(p.id, 4);
      expect(r.status, r.text).toBe(201);
      expect(r.body.sale.items[0].expiryDate).toBe(inDays(1));
      expect(await left(b)).toBe('6.00');
    });

    it('FEFO skips expired batches, uses the next one, and the quote names both', async () => {
      const p = await product();
      const old = await batch(p.id, 'OLD', -3);
      const now = await batch(p.id, 'NOW', 0);
      const next = await batch(p.id, 'NEXT', 20, 2);
      const later = await batch(p.id, 'LATER', 400);

      const one = await quote(p.id, 1);
      expect(one.status).toBe(200);
      expect(one.body.quote.stockNotices).toHaveLength(1);
      expect(one.body.quote.stockNotices[0].message).toBe(
        `'${p.name}': not selling batch OLD (expired ${inDays(-3)}), batch NOW (expires today, ${today()}). Using batch NEXT (expires ${inDays(20)}) instead.`
      );
      expect((await quote(p.id, 5)).body.quote.stockNotices[0].message).toContain(
        `Using batch NEXT (expires ${inDays(20)}), batch LATER (expires ${inDays(400)}) instead.`
      );

      expect((await sell(p.id, 5)).status).toBe(201);
      expect(await Promise.all([old, now, next, later].map(left))).toEqual(['10.00', '10.00', '0.00', '7.00']);

      const tooMany = await sell(p.id, 50);
      expect(tooMany.body).toMatchObject({ error: 'INSUFFICIENT_STOCK', availableQuantity: 7 });
      expect(tooMany.body.message).toMatch(/only 7\.00 can be sold.*not selling batch OLD/);
    });

    it('a quote with nothing skipped has no notice', async () => {
      const p = await product();
      await batch(p.id, 'FINE', 100);
      expect((await quote(p.id, 1)).body.quote.stockNotices).toEqual([]);
    });

    it('allocateFefo follows the same rule', async () => {
      const p = await product();
      await batch(p.id, 'F-TODAY', 0);
      expect((await allocateFefo(pool, p.id, 1)).success).toBe(false);
      await batch(p.id, 'F-NEXT', 1);
      expect((await allocateFefo(pool, p.id, 1)).allocations.map((a) => a.batchNo)).toEqual(['F-NEXT']);
    });

    it('names at most three batches', () => {
      const s = Array.from({ length: 5 }, (_, i) => ({
        batchNo: `B${i}`, expiryDate: '2026-01-31', reason: 'expired' as const, quantity: '1.00', daysToExpiry: -9, minShelfLifeDays: 0
      }));
      expect(stockNotice('X', s, [])).toMatch(/B0.*B1.*B2.* and 2 more\.$/);
      expect(stockNotice('X', [], [])).toBeNull();
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('held bills', () => {
    const hold = (productId: string, quantity = 1) => api('POST', '/hold-bills', 'cashier', { items: [{ productId, quantity }] });
    const resume = async (id: string) => (await api('GET', `/hold-bills/${id}/resume`, 'cashier')).body.holdBill;

    it('does not price or offer stock on its expiry date', async () => {
      const p = await product();
      await batch(p.id, 'H-TODAY', 0);
      const held = await hold(p.id);
      expect(held.status).toBe(201);
      expect(held.body.holdBill.items[0].unitPrice).toBe(0);
      const back = await resume(held.body.holdBill.id);
      expect(back.allStockAvailable).toBe(false);
      expect(back.items[0]).toMatchObject({ isAvailable: false, availableStock: '0.00' });
      expect(back.items[0].stockNotice).toMatch(/cannot be sold\. The only stock left is batch H-TODAY/);
    });

    it('names the batch used instead, and respects the minimum shelf life like a sale', async () => {
      const p = await product();
      await batch(p.id, 'H-NOW', 0);
      await batch(p.id, 'H-29', 29);
      const held = await hold(p.id);
      expect(held.body.holdBill.items[0].unitPrice).toBe(20);
      await withMinShelfLife(30, async () => {
        const back = await resume(held.body.holdBill.id);
        expect(back.items[0]).toMatchObject({ isAvailable: false, availableStock: '0.00' });
        expect((await sell(p.id, 1)).body.error).toBe('INSUFFICIENT_STOCK');
        expect((await hold(p.id)).body.holdBill.items[0].unitPrice).toBe(0);
      });
      const back = await resume((await hold(p.id)).body.holdBill.id);
      expect(back.items[0]).toMatchObject({ isAvailable: true, availableStock: '10.00' });
      expect(back.items[0].stockNotice).toContain(`Using batch H-29 (expires ${inDays(29)}) instead.`);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('stock counts and reports', () => {
    it('product list, detail and export count stock on its expiry date as expired, not available', async () => {
      const p = await product();
      await batch(p.id, 'P-TODAY', 0, 4);
      await batch(p.id, 'P-NEXT', 1, 6);
      const row = (await api('GET', `/products?search=${p.barcode}`, 'cashier')).body.products[0];
      expect(row).toMatchObject({ totalStock: '6.00', expiredQuantity: '4.00', shortShelfLifeQuantity: '0.00', activeBatchCount: 1 });
      const detail = (await api('GET', `/products/${p.id}`, 'cashier')).body.product;
      expect(detail).toMatchObject({ totalStock: '6.00', expiredQuantity: '4.00' });
      expect(detail.stockNotice).toMatch(/not selling batch P-TODAY .* Using batch P-NEXT/);
      expect(detail.batches.map((b: any) => [b.batchNo, b.expiryDate, b.isExpired, b.isSellable])).toEqual([
        ['P-TODAY', today(), true, false],
        ['P-NEXT', inDays(1), false, true]
      ]);
      const csv = (await api('GET', '/products/export-csv', 'owner')).text.split(/\r?\n/);
      const cols = (line: string) => line.replace(/^\uFEFF/, '').replace(/"/g, '').split(',');
      const header = cols(csv[0]);
      const line = cols(csv.find((l) => l.includes(p.barcode))!);
      expect(['Total Stock', 'Expired Stock', 'Short Shelf Life Stock'].map((h) => line[header.indexOf(h)])).toEqual(['6.00', '4.00', '0.00']);
    });

    it('stock under the minimum shelf life is shown apart, neither available nor expired', async () => {
      const p = await product();
      await batch(p.id, 'S-10', 10, 3);
      await batch(p.id, 'S-30', 30, 7);
      await withMinShelfLife(30, async () => {
        const detail = (await api('GET', `/products/${p.id}`, 'owner')).body.product;
        expect(detail).toMatchObject({ totalStock: '7.00', expiredQuantity: '0.00', shortShelfLifeQuantity: '3.00' });
        expect((await quote(p.id, 1)).body.quote.stockNotices[0].message).toContain(
          `not selling batch S-10 (expires ${inDays(10)}, under the minimum shelf life of 30 days). Using batch S-30`
        );
      });
    });

    it('low stock, expiring, expired and the reports agree; the value of expired stock is kept', async () => {
      const p = await product(1, 5);
      const exp = await batch(p.id, 'R-TODAY', 0, 8);
      const ok = await batch(p.id, 'R-NEXT', 1, 2);
      const ids = (rows: any[]) => rows.map((r) => r.batchId).filter((id) => id === exp || id === ok);

      const low = (await api('GET', '/stock/low-stock', 'owner')).body.products.find((x: any) => x.id === p.id);
      expect(low).toMatchObject({ currentStock: '2.00', valueAtCost: '10.00', activeBatchCount: 1 });
      expect(ids((await api('GET', '/stock/expiring?days=30', 'owner')).body.batches)).toEqual([ok]);
      const expired = (await api('GET', '/stock/expired', 'owner')).body.batches;
      expect(ids(expired)).toEqual([exp]);
      expect(expired.find((b: any) => b.batchId === exp)).toMatchObject({ daysExpired: 0, expiryDate: today() });

      const risk = await getInventoryRisk();
      expect(ids(risk.expiredBatches)).toEqual([exp]);
      expect(ids(risk.expiringBatches)).toEqual([ok]);
      expect(risk.lowStock.products.find((x) => x.productId === p.id)).toMatchObject({ stockOnHand: '2.00' });
      expect((await getSlowMovers()).products.find((x) => x.productId === p.id)).toMatchObject({ stockOnHand: '2.00' });
      expect((await getStockValuation()).categories.find((c) => c.category === p.category)).toMatchObject({
        quantity: '10.00', valueAtCost: '50.00', expiredValueAtCost: '40.00'
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  it('an expired write-off is accepted on the expiry date and refused the day before', async () => {
    const p = await product();
    const now = await batch(p.id, 'W-TODAY', 0);
    const next = await batch(p.id, 'W-NEXT', 1);
    const writeOff = (batchId: string) =>
      api('POST', '/stock/adjustments', 'owner', { batchId, adjustmentType: 'expired_write_off', quantityChange: -10, reason: 'Expired today' });
    const r = await writeOff(now);
    expect(r.status, r.text).toBe(201);
    expect(await left(now)).toBe('0.00');
    const early = await writeOff(next);
    expect([early.status, early.body.error]).toEqual([400, 'BATCH_NOT_EXPIRED']);
    expect(early.body.message).toContain(inDays(1));
  });

  // ---------------------------------------------------------------------------------------------
  describe('month-only expiry', () => {
    const MONTHS: [string, string][] = [
      ['12/2099', '2099-12-31'], ['2099-12', '2099-12-31'], ['Dec 2099', '2099-12-31'], ['december 2099', '2099-12-31'],
      ['2/2096', '2096-02-29'], ['02-2099', '2099-02-28'], ['2099-06-15', '2099-06-15']
    ];
    const REFUSED = ['12/26', '01/12/2026', '31/12/2026', 'Dec 26', 'Dec-26', '13/2026', '00/2026', '2026-13', '2026-02-30', '2026/12', 'Decem 2026', '12/1926', 'soon', ''];

    it('parses clear formats to the last day and refuses anything ambiguous', () => {
      for (const [raw, date] of MONTHS) expect(parseExpiryDate(raw), raw).toBe(date);
      for (const raw of REFUSED) expect(parseExpiryDate(raw), raw).toBeNull();
    });

    it('product CSV: stores the last day; ambiguous dates are row errors and nothing is saved', async () => {
      const head = 'name,category,unit,pack_size,batch_no,expiry_date,quantity,cost_price,mrp';
      const post = (rows: string[]) => api('POST', '/products/import-csv?dryRun=false', 'owner', { csvContent: [head, ...rows].join('\n') });
      const name = `EXP CSV ${uniq()}`;
      const ok = await post(MONTHS.map(([raw], i) => `${name},Test,tablet,1,C${i},${raw},5,1.00,2.00`));
      expect(ok.status, ok.text).toBe(201);
      const stored = await pool.query(
        `SELECT b.expiry_date::text AS d FROM batches b JOIN products p ON p.id = b.product_id WHERE p.name = $1 ORDER BY b.batch_no`, [name]
      );
      expect(stored.rows.map((r) => r.d)).toEqual(MONTHS.map(([, d]) => d));

      const badName = `EXP CSV BAD ${uniq()}`;
      const bad = await post(['12/26', '01/12/2026', 'Dec 2099'].map((raw, i) => `${badName},Test,tablet,1,X${i},${raw},5,1.00,2.00`));
      expect(bad.status).toBe(422);
      expect(bad.body.errors.map((e: any) => e.errors)).toEqual([
        [expect.stringContaining("Invalid expiry date format: '12/26'")],
        [expect.stringContaining("Invalid expiry date format: '01/12/2026'")]
      ]);
      expect((await pool.query(`SELECT 1 FROM products WHERE name = $1`, [badName])).rows).toEqual([]);
    });

    it('opening-stock CSV: same formats, same refusals', async () => {
      const p = await product();
      const post = (rows: string[]) =>
        api('POST', '/stock/opening-import', 'owner', { csvContent: ['barcode,batch_no,expiry_date,quantity,cost_price,mrp', ...rows].join('\n') });
      const bad = await post([`${p.barcode},O-BAD,12/26,5,1.00,2.00`]);
      expect(bad.status).toBe(422);
      expect(bad.text).toContain("Invalid expiry_date '12/26'");
      const ok = await post([`${p.barcode},O-1,12/2099,5,1.00,2.00`, `${p.barcode},O-2,Feb 2096,5,1.00,2.00`]);
      expect(ok.status, ok.text).toBe(201);
      const stored = await pool.query(`SELECT expiry_date::text AS d FROM batches WHERE product_id = $1 ORDER BY batch_no`, [p.id]);
      expect(stored.rows.map((r) => r.d)).toEqual(['2099-12-31', '2096-02-29']);
    });

    it('GRN API: a month is stored as its last day; a batch expiring today needs the owner override', async () => {
      const p = await product();
      const supplierId = (await pool.query(`INSERT INTO suppliers (name, is_active) VALUES ($1, true) RETURNING id`, [`EXP Supplier ${uniq()}`])).rows[0].id;
      const grn = (expiryDate: string) =>
        api('POST', '/purchases', 'owner', {
          idempotencyKey: randomUUID(), supplierId, invoiceNo: `EXP-${uniq()}`, purchaseDate: today(),
          items: [{ productId: p.id, batchNo: `G-${uniq()}`, expiryDate, packsReceived: 1, packCost: 10, packSize: 1, mrp: 20 }]
        });
      for (const raw of ['2099-12', '12/2099', 'Dec 2099']) {
        const r = await grn(raw);
        expect(r.status, r.text).toBe(201);
      }
      const stored = await pool.query(
        `SELECT DISTINCT b.expiry_date::text AS batch, pi.expiry_date::text AS line FROM batches b JOIN purchase_items pi ON pi.batch_id = b.id WHERE b.product_id = $1`, [p.id]
      );
      expect(stored.rows).toEqual([{ batch: '2099-12-31', line: '2099-12-31' }]);
      for (const raw of ['12/26', '01/12/2026']) expect((await grn(raw)).body.error).toBe('VALIDATION_ERROR');
      expect((await grn(today())).body.error).toBe('EXPIRED_BATCH_REJECTED');
      expect((await grn(inDays(1))).status).toBe(201);
    });
  });
});
