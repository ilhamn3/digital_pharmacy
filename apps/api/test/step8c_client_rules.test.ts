import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import Decimal from 'decimal.js';
import { pool } from '../src/db/pool.js';
import { app } from '../src/index.js';
import * as dateUtils from '../src/utils/date.js';
import {
  allocateBillDiscount,
  batchPackPrice,
  ceilToStep,
  enteredUnitPrice,
  exactSliceAmount,
  lineTax,
  looseUnitPrice,
  packPrice,
  toBaseQuantity
} from '../src/services/pricing.service.js';
import { addDays, statusFor } from '../src/services/reports/supplier-invoices.js';
import { getCategoryBreakdown, getCreditOutstanding, getSalesSummary, getStockValuation } from '../src/services/reports/index.js';
import { getProductPerformance, getTopProducts } from '../src/services/reports/products.js';
import { daysSinceBill, isInsideReturnWindow, receiptQuantityLabel } from '../src/routes/sale.routes.js';

/**
 * Step 8c: client business rules.
 *  A. customer returns window + pending supplier returns
 *  B. loose tablets
 *  C. VAT
 *  D. supplier credit terms and invoice dues
 *  E. customer opening balances import
 */

const today = () => dateUtils.getColomboDateFormatted(new Date());
const dayShift = (date: string, days: number) => addDays(date, days);
/** A Colombo wall-clock instant on `date` at 12:00. */
const colomboNoon = (date: string) => new Date(`${date}T12:00:00+05:30`).toISOString();

describe('Step 8c: client business rules', () => {
  let server: Server;
  let baseUrl: string;
  const tokens: Record<'owner' | 'pharmacist' | 'cashier', string> = { owner: '', pharmacist: '', cashier: '' };
  let ownerId = '';
  const originalSettings = new Map<string, unknown>();

  type Role = keyof typeof tokens;
  async function api(method: string, path: string, role: Role, body?: unknown, raw = false) {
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
    if (!raw) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    return { status: res.status, body: json, text };
  }

  async function putSetting(key: string, value: unknown) {
    const r = await api('PUT', `/api/v1/settings/${key}`, 'owner', { value });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }

  beforeAll(async () => {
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
      return (await res.json()) as any;
    };
    const o = await login('admin');
    tokens.owner = o.accessToken;
    ownerId = o.user.id;
    tokens.pharmacist = (await login('pharmacist')).accessToken;
    tokens.cashier = (await login('cashier')).accessToken;

    const keys = ['tax_rate', 'prices_include_tax', 'loose_price_rounding', 'customer_return_window_days', 'block_over_supplier_limit', 'sales_settings'];
    const r = await pool.query(`SELECT key, value FROM settings WHERE key = ANY($1)`, [keys]);
    for (const row of r.rows) originalSettings.set(row.key, row.value);
  });

  afterAll(async () => {
    // Put back every setting this suite touched (other suites rely on the defaults).
    for (const [key, value] of originalSettings) {
      await pool.query(`UPDATE settings SET value = $2 WHERE key = $1`, [key, JSON.stringify(value)]);
    }
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // ---------------------------------------------------------------------------------------------
  // fixtures
  // ---------------------------------------------------------------------------------------------
  const uniq = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  async function createProduct(o: { packSize?: number; isTaxable?: boolean; loosePrice?: string | null; category?: string } = {}) {
    const ts = uniq();
    const r = await pool.query(
      `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, is_rx_required, is_active, is_taxable, loose_price)
       VALUES ($1, 'Generic', $2, $3, 'tablet', $4, false, true, $5, $6) RETURNING id`,
      [`S8C Prod ${ts}`, `S8C_${ts}`, o.category ?? 'Step8c', o.packSize ?? 1, o.isTaxable ?? true, o.loosePrice ?? null]
    );
    return r.rows[0].id as string;
  }

  async function createSupplier(o: { creditDays?: number; creditLimit?: string | null; balance?: string } = {}) {
    const r = await pool.query(
      `INSERT INTO suppliers (name, phone, address, outstanding_balance, is_active, credit_days, credit_limit)
       VALUES ($1, '0112000000', 'Colombo', $2, true, $3, $4) RETURNING id`,
      [`S8C Supplier ${uniq()}`, o.balance ?? '0.00', o.creditDays ?? 0, o.creditLimit ?? null]
    );
    return r.rows[0].id as string;
  }

  async function createBatch(
    productId: string,
    o: { qty?: number; mrp?: string; cost?: string; expiry?: string; supplierId?: string | null; packSize?: number; packPrice?: string } = {}
  ) {
    const qty = o.qty ?? 100;
    // pack_size / pack_price NULL => the default_batch_pack_price trigger fills them from the product.
    const r = await pool.query(
      `INSERT INTO batches (product_id, supplier_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active,
                            pack_size, pack_price)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 0.00, true, $8, $9) RETURNING id`,
      [productId, o.supplierId ?? null, `B${uniq()}`, o.expiry ?? '2029-12-31', o.cost ?? '5.0000', o.mrp ?? '20.00', qty,
       o.packSize ?? null, o.packPrice ?? null]
    );
    const id = r.rows[0].id as string;
    await pool.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
       VALUES ($1, 'opening_stock', $2, 'initial_seed', $1, $3)`,
      [id, qty, ownerId]
    );
    return id;
  }

  const batchQty = async (batchId: string) =>
    (await pool.query(`SELECT current_quantity::text AS q FROM batches WHERE id = $1`, [batchId])).rows[0].q as string;

  /** Inserts a completed cash sale of `qty` base units at `price` dated `daysAgo` Colombo days ago. */
  async function backdatedSale(productId: string, batchId: string, daysAgo: number, qty = 2, price = '20.00', cost = '5.0000') {
    const total = new Decimal(price).times(qty).toFixed(2);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const s = await client.query(
        `INSERT INTO sales (bill_no, cashier_id, subtotal, discount_amount, total_amount, paid_amount, tendered_amount,
                            change_amount, balance_due, payment_status, status, created_at)
         VALUES ($1, $2, $3, 0.00, $3, $3, $3, 0.00, 0.00, 'paid', 'completed', $4) RETURNING id`,
        [`S8C-OLD-${uniq()}`, ownerId, total, colomboNoon(dayShift(today(), -daysAgo))]
      );
      const saleId = s.rows[0].id as string;
      const si = await client.query(
        `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_selling_price, discount_amount, line_total, unit_cost_price)
         VALUES ($1, $2, $3, $4, $5, 0.00, $6, $7) RETURNING id`,
        [saleId, productId, batchId, qty, price, total, cost]
      );
      await client.query(`INSERT INTO payments (sale_id, payment_type, amount) VALUES ($1, 'cash', $2)`, [saleId, total]);
      await client.query('COMMIT');
      return { saleId, saleItemId: si.rows[0].id as string };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }

  async function sell(role: Role, items: any[], extra: Record<string, unknown> = {}) {
    const quote = await api('POST', '/api/v1/sales/quote', role, { items, ...extra });
    expect(quote.status, JSON.stringify(quote.body)).toBe(200);
    const total = Number(quote.body.quote.totalAmount);
    const r = await api('POST', '/api/v1/sales', role, {
      idempotencyKey: randomUUID(),
      items,
      payments: [{ type: 'cash', amount: total }],
      tenderedAmount: total,
      ...extra
    });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return { sale: r.body.sale, quote: quote.body.quote };
  }

  const returnItems = (saleId: string, role: Role, items: any[], extra: Record<string, unknown> = {}) =>
    api('POST', `/api/v1/sales/${saleId}/returns`, role, {
      idempotencyKey: randomUUID(),
      refundMethod: 'cash',
      reason: 'Customer return',
      items,
      ...extra
    });

  /** Closes a past business date once (idempotent across reruns of the same DB). */
  async function ensureClosedDay(date: string) {
    const existing = await pool.query(`SELECT 1 FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`, [date]);
    if (existing.rows.length > 0) return;
    const rep = await api('GET', `/api/v1/day-end/report?date=${date}`, 'owner');
    const r = await api('POST', '/api/v1/day-end/close', 'owner', {
      businessDate: date,
      openingFloat: Number(rep.body.defaultOpeningFloat),
      countedCash: Number(rep.body.expectedCash)
    });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }

  // =============================================================================================
  // Pure rules (rounding decisions documented in docs/business-rules.md)
  // =============================================================================================
  describe('pricing and dates (unit)', () => {
    it('loose price = pack price / pack size, rounded UP to the step', () => {
      const step = new Decimal('0.50');
      expect(packPrice('2.34', 10).toFixed(2)).toBe('23.40');
      expect(looseUnitPrice({ packPrice: '23.40', packSize: 10, step, override: null }).toFixed(2)).toBe('2.50');
      expect(looseUnitPrice({ packPrice: '25.00', packSize: 12, step, override: null }).toFixed(2)).toBe('2.50'); // 2.0833 up
      expect(looseUnitPrice({ packPrice: '25.00', packSize: 10, step, override: null }).toFixed(2)).toBe('2.50');
      expect(looseUnitPrice({ packPrice: '25.10', packSize: 10, step, override: null }).toFixed(2)).toBe('3.00');
      expect(looseUnitPrice({ packPrice: '23.40', packSize: 10, step, override: '2.00' }).toFixed(2)).toBe('2.00');
      expect(ceilToStep(new Decimal('0.01'), new Decimal('1')).toFixed(2)).toBe('1.00');
      expect(toBaseQuantity(2, 'pack', 10).toFixed(2)).toBe('20.00');
      expect(toBaseQuantity(3, 'loose', 10).toFixed(2)).toBe('3.00');
    });

    it('pack price is the price entered: batches.pack_price when the pack size matches, else mrp x pack size', () => {
      const batch = { mrp: '2.08', packPrice: '25.00', packSize: 12 };
      expect(batchPackPrice(batch, 12).toFixed(2)).toBe('25.00'); // not 2.08 x 12 = 24.96
      expect(batchPackPrice(batch, 10).toFixed(2)).toBe('20.80'); // pack size changed since receipt
      expect(batchPackPrice({ mrp: '2.08' }, 12).toFixed(2)).toBe('24.96'); // no pack price stored
      expect(batchPackPrice(batch, 1).toFixed(2)).toBe('2.08'); // legacy base-unit line
      const step = new Decimal('0.50');
      expect(enteredUnitPrice({ sellMode: 'pack', batch, packSize: 12, step }).toFixed(2)).toBe('25.00');
      expect(enteredUnitPrice({ sellMode: 'loose', batch, packSize: 12, step }).toFixed(2)).toBe('2.50');
      // A pack split over two batches: 5 + 7 tablets of one 25.00 pack add up to exactly 25.00.
      const a = exactSliceAmount(5, 'pack', '25.00', 12);
      const b = exactSliceAmount(7, 'pack', '25.00', 12);
      expect(a.plus(b).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)).toBe('25.00');
      expect(exactSliceAmount(3, 'loose', '2.50', 12).toFixed(2)).toBe('7.50');
    });

    it('allocates the bill discount like returns: by line value, last line takes the remainder', () => {
      const m = allocateBillDiscount(
        [
          { id: 'a', lineTotal: new Decimal('100.00') },
          { id: 'b', lineTotal: new Decimal('50.00') },
          { id: 'c', lineTotal: new Decimal('50.00') }
        ],
        new Decimal('200.00'),
        new Decimal('10.01')
      );
      expect(m.get('a')!.toFixed(2)).toBe('5.01');
      expect(m.get('b')!.toFixed(2)).toBe('2.50');
      expect(m.get('c')!.toFixed(2)).toBe('2.50');
    });

    it('VAT per line: exclusive adds r%, inclusive extracts r/(100+r), exempt is 0', () => {
      expect(lineTax(new Decimal('90.00'), new Decimal('18'), false, true).toFixed(2)).toBe('16.20');
      expect(lineTax(new Decimal('118.00'), new Decimal('18'), true, true).toFixed(2)).toBe('18.00');
      expect(lineTax(new Decimal('90.00'), new Decimal('18'), false, false).toFixed(2)).toBe('0.00');
    });

    it('return window: day 7 is inside, day 8 is late; days are Colombo calendar days', () => {
      expect(isInsideReturnWindow(7, 7)).toBe(true);
      expect(isInsideReturnWindow(8, 7)).toBe(false);
      // 23:30 Colombo on the 1st is still the 1st.
      expect(daysSinceBill('2026-03-01T18:00:00Z', '2026-03-08')).toBe(7);
      expect(daysSinceBill('2026-03-01T18:31:00Z', '2026-03-08')).toBe(6);
    });

    it('receipt quantity labels', () => {
      expect(receiptQuantityLabel('loose', 10, new Decimal(3))).toBe('3 loose');
      expect(receiptQuantityLabel('pack', 10, new Decimal(10))).toBe('1 pack');
      expect(receiptQuantityLabel('pack', 10, new Decimal(20))).toBe('2 packs');
      expect(receiptQuantityLabel('pack', 1, new Decimal(4))).toBe('4');
    });

    it('supplier due status and month-end due dates', () => {
      expect(addDays('2026-01-31', 30)).toBe('2026-03-02');
      expect(addDays('2024-01-31', 30)).toBe('2024-03-01');
      expect(addDays('2026-12-15', 30)).toBe('2027-01-14');
      expect(statusFor(-1)).toBe('overdue');
      expect(statusFor(0)).toBe('due_soon');
      expect(statusFor(7)).toBe('due_soon');
      expect(statusFor(8)).toBe('not_due');
    });
  });

  // =============================================================================================
  // Part A: customer returns
  // =============================================================================================
  describe('A. customer return window and pending supplier returns', () => {
    it('day 7 is inside the window: restocked as before', async () => {
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10 });
      const { saleId, saleItemId } = await backdatedSale(p, b, 7);
      const before = await batchQty(b);

      const elig = await api('GET', `/api/v1/sales/${saleId}/return-eligibility`, 'cashier');
      expect(elig.body).toMatchObject({ daysSinceSale: 7, windowDays: 7, isLateReturn: false });

      const r = await returnItems(saleId, 'pharmacist', [{ saleItemId, quantity: 1 }]);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.salesReturn.isLateReturn).toBe(false);
      expect(r.body.salesReturn.items[0]).toMatchObject({ isRestocked: true, disposition: 'restocked' });
      expect(new Decimal(await batchQty(b)).minus(before).toFixed(2)).toBe('1.00');
      const pending = await pool.query(`SELECT 1 FROM pending_supplier_returns WHERE batch_id = $1`, [b]);
      expect(pending.rows).toHaveLength(0);
    });

    it('day 8 is late: full refund, no restock, queued as pending supplier return; reason required', async () => {
      const supplierId = await createSupplier();
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10, supplierId, cost: '6.5000' });
      const { saleId, saleItemId } = await backdatedSale(p, b, 8, 2, '20.00', '6.5000');
      // Same bill shape inside the window, for the "refund identical" check.
      const inWindow = await backdatedSale(p, b, 1, 2, '20.00', '6.5000');
      const before = await batchQty(b);

      const elig = await api('GET', `/api/v1/sales/${saleId}/return-eligibility`, 'pharmacist');
      expect(elig.body).toMatchObject({ daysSinceSale: 8, isLateReturn: true, lateReturnAllowedForRole: true });

      const noReason = await returnItems(saleId, 'pharmacist', [{ saleItemId, quantity: 1 }]);
      expect(noReason.status).toBe(400);
      expect(noReason.body.error).toBe('LATE_RETURN_REASON_REQUIRED');

      const late = await returnItems(saleId, 'pharmacist', [{ saleItemId, quantity: 1 }], { lateReturnReason: 'Unopened, customer was abroad' });
      expect(late.status, JSON.stringify(late.body)).toBe(201);
      const ret = late.body.salesReturn;
      expect(ret).toMatchObject({ isLateReturn: true, daysSinceSale: 8, lateReturnReason: 'Unopened, customer was abroad' });
      expect(ret.items[0]).toMatchObject({ isRestocked: false, disposition: 'pending_supplier_return' });
      expect(await batchQty(b)).toBe(before); // no stock movement

      const normal = await returnItems(inWindow.saleId, 'pharmacist', [{ saleItemId: inWindow.saleItemId, quantity: 1 }]);
      expect(normal.status).toBe(201);
      expect(ret.refundAmount).toBe(normal.body.salesReturn.refundAmount); // refund maths identical
      expect(ret.refundAmount).toBe('20.00');

      const q = await pool.query(
        `SELECT psr.*, psr.quantity::text AS qty, psr.unit_cost::text AS cost FROM pending_supplier_returns psr
         JOIN sales_return_items sri ON sri.id = psr.sales_return_item_id WHERE sri.sales_return_id = $1`,
        [ret.id]
      );
      expect(q.rows).toHaveLength(1);
      expect(q.rows[0]).toMatchObject({ status: 'pending', supplier_id: supplierId, batch_id: b, product_id: p, qty: '1.00', cost: '6.5000' });

      const moves = await pool.query(`SELECT 1 FROM stock_movements WHERE ref_id = $1`, [ret.id]);
      expect(moves.rows).toHaveLength(0);
    });

    it('a cashier can never take a late return, even with cashier_can_return on', async () => {
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10 });
      const { saleId, saleItemId } = await backdatedSale(p, b, 9, 1);
      await putSetting('sales_settings', { sale_void_same_day_only: true, cashier_can_return: true, cashier_return_max_amount: 1000 });
      try {
        const elig = await api('GET', `/api/v1/sales/${saleId}/return-eligibility`, 'cashier');
        expect(elig.body.lateReturnAllowedForRole).toBe(false);
        const r = await returnItems(saleId, 'cashier', [{ saleItemId, quantity: 1 }], { lateReturnReason: 'try' });
        expect(r.status).toBe(403);
        expect(r.body.error).toBe('LATE_RETURN_REQUIRES_PHARMACIST');
      } finally {
        await putSetting('sales_settings', originalSettings.get('sales_settings'));
      }
    });

    it('customer_return_window_days is owner-editable, validated and audited', async () => {
      expect((await api('PUT', '/api/v1/settings/customer_return_window_days', 'pharmacist', { value: { days: 10 } })).status).toBe(403);
      expect((await api('PUT', '/api/v1/settings/customer_return_window_days', 'owner', { value: { days: -1 } })).status).toBe(400);
      expect((await api('PUT', '/api/v1/settings/customer_return_window_days', 'owner', { value: { days: 2.5 } })).status).toBe(400);
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10 });
      const { saleId, saleItemId } = await backdatedSale(p, b, 8, 1);
      await putSetting('customer_return_window_days', { days: 10 });
      try {
        const audit = await pool.query(
          `SELECT after_state FROM audit_logs WHERE action = 'SETTING_UPDATED' AND entity_id = 'customer_return_window_days'
           ORDER BY created_at DESC LIMIT 1`
        );
        expect(audit.rows[0].after_state.value).toEqual({ days: 10 });
        const r = await returnItems(saleId, 'pharmacist', [{ saleItemId, quantity: 1 }]);
        expect(r.status).toBe(201);
        expect(r.body.salesReturn.items[0].disposition).toBe('restocked');
      } finally {
        await putSetting('customer_return_window_days', { days: 7 });
      }
    });

    it('lists pending supplier returns for owner/pharmacist; cashier gets 403', async () => {
      const supplierId = await createSupplier();
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10, supplierId, cost: '4.2500', expiry: '2029-06-30' });
      const { saleId, saleItemId } = await backdatedSale(p, b, 12, 3, '10.00', '4.2500');
      const late = await returnItems(saleId, 'owner', [{ saleItemId, quantity: 3 }], { lateReturnReason: 'Owner accepted' });
      expect(late.status).toBe(201);

      expect((await api('GET', '/api/v1/supplier-returns/pending', 'cashier')).status).toBe(403);
      expect((await api('GET', '/api/v1/supplier-returns/pending/count', 'cashier')).status).toBe(403);

      const list = await api('GET', '/api/v1/supplier-returns/pending', 'pharmacist');
      expect(list.status).toBe(200);
      const item = list.body.items.find((i: any) => i.batchId === b);
      expect(item).toMatchObject({
        productId: p,
        supplierId,
        expiryDate: '2029-06-30',
        quantity: '3.00',
        unitCost: '4.2500',
        valueAtCost: '12.75',
        status: 'pending',
        returnDate: today(),
        daysWaiting: 0
      });
      expect(item.batchNo).toBeTruthy();
      expect(item.supplierName).toContain('S8C Supplier');
      const count = await api('GET', '/api/v1/supplier-returns/pending/count', 'owner');
      expect(count.body.pendingCount).toBe(list.body.pendingCount);
      expect(count.body.pendingCount).toBeGreaterThan(0);
    });

    it('stock valuation shows pending units as a separate "awaiting supplier return" line', async () => {
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10, cost: '3.3333' });
      const { saleId, saleItemId } = await backdatedSale(p, b, 20, 3, '10.00', '3.3333');
      const before = await getStockValuation();
      expect((await returnItems(saleId, 'owner', [{ saleItemId, quantity: 3 }], { lateReturnReason: 'x' })).status).toBe(201);
      const after = await getStockValuation();
      expect(after.awaitingSupplierReturn.itemCount).toBe(before.awaitingSupplierReturn.itemCount + 1);
      expect(new Decimal(after.awaitingSupplierReturn.valueAtCost).minus(before.awaitingSupplierReturn.valueAtCost).toFixed(2)).toBe('10.00');
      // Not in stock: the sellable totals did not change.
      expect(after.totals.valueAtCost).toBe(before.totals.valueAtCost);
    });

    /** A late return of `qty` units at `cost` from a batch of `supplierId`; returns the queue row id. */
    async function queuedLateReturn(supplierId: string, qty: number, cost: string, price = '20.00') {
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10, supplierId, cost });
      const { saleId, saleItemId } = await backdatedSale(p, b, 15, qty, price, cost);
      const late = await returnItems(saleId, 'owner', [{ saleItemId, quantity: qty }], { lateReturnReason: 'Expired on shelf at home' });
      expect(late.status, JSON.stringify(late.body)).toBe(201);
      const pendingId = (
        await pool.query(`SELECT id FROM pending_supplier_returns WHERE sales_return_item_id = $1`, [late.body.salesReturn.items[0].id])
      ).rows[0].id as string;
      return { pendingId, batchId: b };
    }
    const supplierBalance = async (id: string) =>
      (await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [id])).rows[0].b as string;
    const ledgerCount = async (id: string) =>
      (await pool.query(`SELECT count(*)::int AS n FROM supplier_ledger WHERE supplier_id = $1`, [id])).rows[0].n as number;
    const send = (role: Role, pendingIds: string[], supplierId: string, key = randomUUID()) =>
      api('POST', '/api/v1/supplier-returns/pending/send', role, { pendingIds, supplierId, reason: 'Customer late return', idempotencyKey: key });
    const credit = (role: Role, supplierReturnId: string, amount: string, key = randomUUID(), reference = 'CN-001') =>
      api('POST', '/api/v1/supplier-returns/pending/credit', role, { supplierReturnId, amount, reference, idempotencyKey: key });

    it('"sent to supplier": no stock deducted and NO supplier ledger entry; idempotent', async () => {
      const supplierId = await createSupplier({ balance: '500.00' });
      const otherSupplier = await createSupplier();
      const { pendingId, batchId } = await queuedLateReturn(supplierId, 2, '7.5000');
      const stockBefore = await batchQty(batchId);
      const ledgerBefore = await ledgerCount(supplierId);

      const wrong = await send('pharmacist', [pendingId], otherSupplier);
      expect(wrong.status).toBe(400);
      expect(wrong.body.error).toBe('SUPPLIER_MISMATCH');

      const key = randomUUID();
      const sent = await send('pharmacist', [pendingId], supplierId, key);
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      expect(sent.body.supplierReturn).toMatchObject({ source: 'pending_queue', totalAmount: '15.00', supplierId, credit: null });
      expect(sent.body.supplierReturn.items[0]).toMatchObject({ pendingSupplierReturnId: pendingId, quantity: '2.00', lineTotal: '15.00' });
      expect(await batchQty(batchId)).toBe(stockBefore);
      const moves = await pool.query(`SELECT 1 FROM stock_movements WHERE ref_id = $1`, [sent.body.supplierReturn.id]);
      expect(moves.rows).toHaveLength(0);

      // No ledger change until the supplier confirms a credit.
      expect(await supplierBalance(supplierId)).toBe('500.00');
      expect(await ledgerCount(supplierId)).toBe(ledgerBefore);
      const row = await pool.query(`SELECT status, supplier_return_id, sent_at IS NOT NULL AS sent FROM pending_supplier_returns WHERE id = $1`, [pendingId]);
      expect(row.rows[0]).toEqual({ status: 'sent_to_supplier', supplier_return_id: sent.body.supplierReturn.id, sent: true });
      const audit = await pool.query(`SELECT after_state FROM audit_logs WHERE action = 'SUPPLIER_RETURN' AND entity_id = $1`, [sent.body.supplierReturn.id]);
      expect(audit.rows[0].after_state).toMatchObject({ source: 'pending_queue', stockDeducted: false, ledgerPosted: false });

      const counts = await api('GET', '/api/v1/supplier-returns/pending/count', 'owner');
      expect(counts.body.awaitingCreditCount).toBeGreaterThan(0);
      const awaiting = await api('GET', '/api/v1/supplier-returns/pending?status=sent_to_supplier', 'pharmacist');
      expect(awaiting.body.items.map((i: any) => i.id)).toContain(pendingId);
      const valuation = await getStockValuation();
      expect(new Decimal(valuation.awaitingSupplierCredit.valueAtCost).gte('15.00')).toBe(true);

      const replay = await send('pharmacist', [pendingId], supplierId, key);
      expect(replay.status).toBe(200);
      expect(replay.body.supplierReturn.id).toBe(sent.body.supplierReturn.id);
      const again = await send('pharmacist', [pendingId], supplierId);
      expect(again.status).toBe(409);
      expect(await supplierBalance(supplierId)).toBe('500.00');
    });

    it('"supplier credited": the confirmed amount (not the cost) is posted once, with audit, idempotent', async () => {
      const supplierId = await createSupplier({ balance: '500.00' });
      const a = await queuedLateReturn(supplierId, 2, '7.5000'); // 15.00 at cost
      const b = await queuedLateReturn(supplierId, 1, '4.2500'); // 4.25 at cost
      const sent = await send('owner', [a.pendingId, b.pendingId], supplierId);
      expect(sent.status, JSON.stringify(sent.body)).toBe(201);
      const retId = sent.body.supplierReturn.id;

      expect((await credit('cashier', retId, '18.00')).status).toBe(403);
      expect((await credit('owner', retId, '0')).status).toBe(400);
      expect((await credit('owner', retId, '-1.00')).status).toBe(400);
      expect((await credit('owner', retId, '1.001')).status).toBe(400);
      expect((await api('POST', '/api/v1/supplier-returns/pending/credit', 'owner', {
        supplierReturnId: retId, amount: '18.00', reference: ' ', idempotencyKey: randomUUID()
      })).status).toBe(400);
      expect(await supplierBalance(supplierId)).toBe('500.00');

      // Supplier confirms 18.00 against 19.25 at cost.
      const key = randomUUID();
      const c = await credit('pharmacist', retId, '18.00', key, 'CN-7781');
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      expect(c.body.supplierReturn.credit).toMatchObject({ amount: '18.00', valueAtCost: '19.25', difference: '-1.25', reference: 'CN-7781' });
      expect(await supplierBalance(supplierId)).toBe('482.00');
      const ledger = await pool.query(
        `SELECT entry_type, amount::text AS amount, balance_after::text AS balance_after, ref_type
         FROM supplier_ledger WHERE ref_id = $1`,
        [c.body.supplierReturn.credit.id]
      );
      expect(ledger.rows).toEqual([{ entry_type: 'return_debit', amount: '-18.00', balance_after: '482.00', ref_type: 'supplier_return_credit' }]);
      const rows = await pool.query(`SELECT status FROM pending_supplier_returns WHERE id = ANY($1)`, [[a.pendingId, b.pendingId]]);
      expect(rows.rows.map((r) => r.status)).toEqual(['supplier_credited', 'supplier_credited']);
      const audit = await pool.query(`SELECT after_state FROM audit_logs WHERE action = 'SUPPLIER_RETURN_CREDITED' AND entity_id = $1`, [retId]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].after_state).toMatchObject({ amount: '18.00', valueAtCost: '19.25', difference: '-1.25', reference: 'CN-7781' });

      // Replay: same key + body => cached; same key + other body => conflict; new key => already credited.
      const replay = await credit('pharmacist', retId, '18.00', key, 'CN-7781');
      expect(replay.status).toBe(200);
      expect(replay.body.supplierReturn.credit.id).toBe(c.body.supplierReturn.credit.id);
      expect((await credit('pharmacist', retId, '19.00', key, 'CN-7781')).status).toBe(409);
      const twice = await credit('owner', retId, '18.00');
      expect(twice.status).toBe(409);
      expect(twice.body.error).toBe('ALREADY_CREDITED');
      expect(await supplierBalance(supplierId)).toBe('482.00');

      // A credit above cost is accepted as confirmed by the supplier.
      const other = await queuedLateReturn(supplierId, 1, '4.0000');
      const sent2 = await send('owner', [other.pendingId], supplierId);
      const c2 = await credit('owner', sent2.body.supplierReturn.id, '5.50');
      expect(c2.status).toBe(201);
      expect(c2.body.supplierReturn.credit).toMatchObject({ amount: '5.50', valueAtCost: '4.00', difference: '1.50' });
      expect(await supplierBalance(supplierId)).toBe('476.50');

      // Only queue shipments take a credit here.
      const direct = await pool.query(`SELECT id FROM supplier_returns WHERE source IS DISTINCT FROM 'pending_queue' LIMIT 1`);
      if (direct.rows.length > 0) {
        const r = await credit('owner', direct.rows[0].id, '1.00');
        expect(r.status).toBe(400);
        expect(r.body.error).toBe('NOT_A_QUEUE_RETURN');
      }
    });

    it('supplier refused: write-off from "sent to supplier" (owner only), no ledger entry; partial write-off then credit', async () => {
      const supplierId = await createSupplier({ balance: '100.00' });
      const a = await queuedLateReturn(supplierId, 1, '6.0000');
      const b = await queuedLateReturn(supplierId, 1, '3.0000');
      const sent = await send('owner', [a.pendingId, b.pendingId], supplierId);
      const retId = sent.body.supplierReturn.id;
      const ledgerBefore = await ledgerCount(supplierId);

      expect((await api('POST', `/api/v1/supplier-returns/pending/${a.pendingId}/write-off`, 'pharmacist', { reason: 'Refused' })).status).toBe(403);
      const w = await api('POST', `/api/v1/supplier-returns/pending/${a.pendingId}/write-off`, 'owner', { reason: 'Supplier refused: opened box' });
      expect(w.status, JSON.stringify(w.body)).toBe(200);
      expect(w.body.item).toMatchObject({ status: 'written_off' });
      const audit = await pool.query(`SELECT after_state FROM audit_logs WHERE action = 'PENDING_SUPPLIER_RETURN_WRITTEN_OFF' AND entity_id = $1`, [a.pendingId]);
      expect(audit.rows[0].after_state).toMatchObject({ refusedBySupplier: true, valueAtCost: '6.00' });
      expect(await ledgerCount(supplierId)).toBe(ledgerBefore);
      expect(await supplierBalance(supplierId)).toBe('100.00');

      // The rest of the shipment is credited; value at cost covers only the item still sent.
      const c = await credit('owner', retId, '3.00');
      expect(c.status, JSON.stringify(c.body)).toBe(201);
      expect(c.body.supplierReturn.credit).toMatchObject({ amount: '3.00', valueAtCost: '3.00', difference: '0.00' });
      expect(await supplierBalance(supplierId)).toBe('97.00');
      const st = await pool.query(`SELECT id, status FROM pending_supplier_returns WHERE id = ANY($1)`, [[a.pendingId, b.pendingId]]);
      const byId = Object.fromEntries(st.rows.map((r) => [r.id, r.status]));
      expect(byId).toEqual({ [a.pendingId]: 'written_off', [b.pendingId]: 'supplier_credited' });

      // Credited items are final: no write-off afterwards.
      const late = await api('POST', `/api/v1/supplier-returns/pending/${b.pendingId}/write-off`, 'owner', { reason: 'too late' });
      expect(late.status).toBe(409);

      // Everything written off => nothing left to credit.
      const c1 = await queuedLateReturn(supplierId, 1, '2.0000');
      const sent2 = await send('owner', [c1.pendingId], supplierId);
      await api('POST', `/api/v1/supplier-returns/pending/${c1.pendingId}/write-off`, 'owner', { reason: 'Supplier refused' });
      const none = await credit('owner', sent2.body.supplierReturn.id, '2.00');
      expect(none.status).toBe(409);
      expect(none.body.error).toBe('NOTHING_TO_CREDIT');
      expect(await supplierBalance(supplierId)).toBe('97.00');
    });

    it('the queue only moves forward (database trigger), and credits are append-only', async () => {
      const supplierId = await createSupplier();
      const { pendingId } = await queuedLateReturn(supplierId, 1, '5.0000');
      // Cannot skip "sent" and claim a credit.
      await expect(pool.query(`UPDATE pending_supplier_returns SET status = 'supplier_credited' WHERE id = $1`, [pendingId])).rejects.toThrow();
      const sent = await send('owner', [pendingId], supplierId);
      // Cannot go back to pending, or change where it was sent.
      await expect(pool.query(`UPDATE pending_supplier_returns SET status = 'pending', supplier_return_id = NULL, sent_at = NULL, sent_by = NULL WHERE id = $1`, [pendingId])).rejects.toThrow();
      await expect(pool.query(`UPDATE pending_supplier_returns SET sent_at = NOW() - interval '1 day' WHERE id = $1`, [pendingId])).rejects.toThrow();
      const c = await credit('owner', sent.body.supplierReturn.id, '5.00');
      expect(c.status).toBe(201);
      await expect(pool.query(`UPDATE pending_supplier_returns SET status = 'written_off', resolution_reason = 'x' WHERE id = $1`, [pendingId])).rejects.toThrow();
      await expect(pool.query(`UPDATE supplier_return_credits SET amount = 1 WHERE id = $1`, [c.body.supplierReturn.credit.id])).rejects.toThrow();
      await expect(pool.query(`DELETE FROM supplier_return_credits WHERE id = $1`, [c.body.supplierReturn.credit.id])).rejects.toThrow();
      await expect(pool.query(`DELETE FROM pending_supplier_returns WHERE id = $1`, [pendingId])).rejects.toThrow();
    });

    it('"written off" is owner only, needs a reason, is audited and idempotent; the queue is append-only', async () => {
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10, cost: '2.0000' });
      const { saleId, saleItemId } = await backdatedSale(p, b, 30, 1, '8.00', '2.0000');
      const late = await returnItems(saleId, 'owner', [{ saleItemId, quantity: 1 }], { lateReturnReason: 'Damaged box' });
      const pendingId = (
        await pool.query(`SELECT id FROM pending_supplier_returns WHERE sales_return_item_id = $1`, [late.body.salesReturn.items[0].id])
      ).rows[0].id;

      expect((await api('POST', `/api/v1/supplier-returns/pending/${pendingId}/write-off`, 'pharmacist', { reason: 'Supplier refused' })).status).toBe(403);
      expect((await api('POST', `/api/v1/supplier-returns/pending/${pendingId}/write-off`, 'cashier', { reason: 'Supplier refused' })).status).toBe(403);
      const noReason = await api('POST', `/api/v1/supplier-returns/pending/${pendingId}/write-off`, 'owner', { reason: ' ' });
      expect(noReason.status).toBe(400);

      const w = await api('POST', `/api/v1/supplier-returns/pending/${pendingId}/write-off`, 'owner', { reason: 'Supplier refused' });
      expect(w.status, JSON.stringify(w.body)).toBe(200);
      expect(w.body.item).toMatchObject({ status: 'written_off', resolutionReason: 'Supplier refused' });
      const audits = await pool.query(`SELECT after_state FROM audit_logs WHERE action = 'PENDING_SUPPLIER_RETURN_WRITTEN_OFF' AND entity_id = $1`, [pendingId]);
      expect(audits.rows).toHaveLength(1);
      expect(audits.rows[0].after_state).toMatchObject({ reason: 'Supplier refused', valueAtCost: '2.00' });

      const again = await api('POST', `/api/v1/supplier-returns/pending/${pendingId}/write-off`, 'owner', { reason: 'Supplier refused' });
      expect(again.status).toBe(200);
      expect((await pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'PENDING_SUPPLIER_RETURN_WRITTEN_OFF' AND entity_id = $1`, [pendingId])).rows[0].n).toBe(1);

      await expect(pool.query(`UPDATE pending_supplier_returns SET status = 'pending' WHERE id = $1`, [pendingId])).rejects.toThrow();
      await expect(pool.query(`DELETE FROM pending_supplier_returns WHERE id = $1`, [pendingId])).rejects.toThrow();
    });

    it('Phase 2 reports reconcile: late return counts as a return by its own date, COGS is not reversed', async () => {
      const period = { from: today(), to: today() };
      const p = await createProduct({ category: 'Step8c Late' });
      const b = await createBatch(p, { qty: 10, cost: '5.5000' });
      // 40 days ago is always in an earlier calendar month (cross-month return).
      const saleDate = dayShift(today(), -40);
      const { saleId, saleItemId } = await backdatedSale(p, b, 40, 2, '25.00', '5.5000');
      const saleMonth = { from: saleDate.slice(0, 8) + '01', to: saleDate };
      const monthBefore = await getSalesSummary(saleMonth);
      const before = await getSalesSummary(period);

      const r = await returnItems(saleId, 'owner', [{ saleItemId, quantity: 2 }], { lateReturnReason: 'Late' });
      expect(r.status).toBe(201);

      const after = await getSalesSummary(period);
      expect(new Decimal(after.returns).minus(before.returns).toFixed(2)).toBe('50.00');
      expect(after.grossSales).toBe(before.grossSales);
      expect(after.returnedCogs).toBe(before.returnedCogs); // not restocked => COGS stays
      expect(after.cogs).toBe(before.cogs);
      expect(await getSalesSummary(saleMonth)).toEqual(monthBefore); // original month untouched

      const cats = await getCategoryBreakdown(period);
      expect(cats.totals.grossSales).toBe(after.grossSales);
      expect(cats.totals.returns).toBe(after.returns);
      expect(cats.totals.cogs).toBe(after.cogs);
    });

    it('day-end rules: the late refund is in today\'s refunds; closed days block returns and queue actions', async () => {
      const p = await createProduct();
      const b = await createBatch(p, { qty: 10 });
      const { saleId, saleItemId } = await backdatedSale(p, b, 10, 1);
      const before = await api('GET', `/api/v1/day-end/report?date=${today()}`, 'owner');
      expect((await returnItems(saleId, 'owner', [{ saleItemId, quantity: 1 }], { lateReturnReason: 'late' })).status).toBe(201);
      const after = await api('GET', `/api/v1/day-end/report?date=${today()}`, 'owner');
      expect(new Decimal(after.body.refundsSummary.cash).minus(before.body.refundsSummary.cash).toFixed(2)).toBe('20.00');

      const closed = '2025-05-20';
      await ensureClosedDay(closed);
      const second = await backdatedSale(p, b, 11, 1);
      const pend = await pool.query(`SELECT id FROM pending_supplier_returns WHERE status = 'pending' LIMIT 1`);
      const spy = vi.spyOn(dateUtils, 'getColomboDateFormatted').mockReturnValue(closed);
      try {
        const r = await returnItems(second.saleId, 'owner', [{ saleItemId: second.saleItemId, quantity: 1 }], { lateReturnReason: 'late' });
        expect(r.status).toBe(400);
        expect(r.body.error).toBe('DAY_CLOSED');
        const w = await api('POST', `/api/v1/supplier-returns/pending/${pend.rows[0].id}/write-off`, 'owner', { reason: 'closed day' });
        expect(w.status).toBe(400);
        expect(w.body.error).toBe('DAY_CLOSED');
        const s = await api('POST', '/api/v1/supplier-returns/pending/send', 'owner', {
          pendingIds: [pend.rows[0].id],
          supplierId: await createSupplier(),
          reason: 'closed day',
          idempotencyKey: randomUUID()
        });
        expect(s.status).toBe(400);
        expect(s.body.error).toBe('DAY_CLOSED');
      } finally {
        spy.mockRestore();
      }
    });
  });

  // =============================================================================================
  // Part B: loose tablets
  // =============================================================================================
  describe('B. loose tablets', () => {
    it('pack and loose prices are computed on the server; stock moves in base units', async () => {
      const p = await createProduct({ packSize: 10 });
      const b = await createBatch(p, { qty: 50, mrp: '2.34', cost: '1.2000' });
      const detail = await api('GET', `/api/v1/products/${p}`, 'cashier');
      expect(detail.body.product).toMatchObject({ looseAvailable: true, packSize: 10 });
      expect(detail.body.product.batches[0]).toMatchObject({ packPrice: '23.40', loosePrice: '2.50' });
      expect(detail.body.product.batches[0].costPrice).toBeUndefined();

      const { sale, quote } = await sell('cashier', [
        { productId: p, quantity: 3, sellMode: 'loose' },
        { productId: p, quantity: 1, sellMode: 'pack' }
      ]);
      expect(quote.lines).toMatchObject([
        { lineNo: 1, sellMode: 'loose', baseQuantity: '3.00', lineTotal: '7.50' },
        { lineNo: 2, sellMode: 'pack', baseQuantity: '10.00', lineTotal: '23.40' }
      ]);
      expect(sale.totalAmount).toBe(30.9);
      expect(await batchQty(b)).toBe('37.00');
      const loose = sale.items.find((i: any) => i.sellMode === 'loose');
      expect(loose).toMatchObject({ quantity: 3, enteredQuantity: 3, packSize: 10, unitSellingPrice: 2.5 });
      const pack = sale.items.find((i: any) => i.sellMode === 'pack');
      expect(pack).toMatchObject({ quantity: 10, enteredQuantity: 1, packSize: 10, unitSellingPrice: 2.34 });

      const receipt = await api('GET', `/api/v1/sales/${sale.id}/receipt`, 'cashier');
      expect(receipt.body.receiptText).toContain('x 3 loose');
      expect(receipt.body.receiptText).toContain('x 1 pack');
    });

    it('per-product loose price override and the rounding step setting', async () => {
      const p = await createProduct({ packSize: 10, loosePrice: '3.00' });
      await createBatch(p, { qty: 50, mrp: '2.34' });
      const q1 = await api('POST', '/api/v1/sales/quote', 'cashier', { items: [{ productId: p, quantity: 2, sellMode: 'loose' }] });
      expect(q1.body.quote.totalAmount).toBe('6.00');

      const p2 = await createProduct({ packSize: 10 });
      await createBatch(p2, { qty: 50, mrp: '2.34' });
      await putSetting('loose_price_rounding', { step: 1 });
      try {
        const q2 = await api('POST', '/api/v1/sales/quote', 'cashier', { items: [{ productId: p2, quantity: 2, sellMode: 'loose' }] });
        expect(q2.body.quote.totalAmount).toBe('6.00');
      } finally {
        await putSetting('loose_price_rounding', { step: 0.5 });
      }
      expect((await api('PUT', '/api/v1/settings/loose_price_rounding', 'owner', { value: { step: 0 } })).status).toBe(400);
    });

    it('pack size 1 has no loose option; whole packs only in pack mode', async () => {
      const single = await createProduct({ packSize: 1 });
      await createBatch(single, { qty: 10 });
      const r = await api('POST', '/api/v1/sales/quote', 'cashier', { items: [{ productId: single, quantity: 1, sellMode: 'loose' }] });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe('LOOSE_NOT_AVAILABLE');

      const multi = await createProduct({ packSize: 10 });
      await createBatch(multi, { qty: 50 });
      await pool.query(`UPDATE products SET allow_fractional_qty = true WHERE id = $1`, [multi]);
      const half = await api('POST', '/api/v1/sales/quote', 'cashier', { items: [{ productId: multi, quantity: 0.5, sellMode: 'pack' }] });
      expect(half.status).toBe(400);
      expect(half.body.error).toBe('FRACTIONAL_PACK_NOT_ALLOWED');

      const setLoose = await api('PUT', `/api/v1/products/${single}`, 'owner', { loosePrice: '1.00' });
      expect(setLoose.status).toBe(400);
      expect(setLoose.body.error).toBe('LOOSE_NOT_AVAILABLE');
    });

    it('FEFO in base units across batches, stock check in base units', async () => {
      const p = await createProduct({ packSize: 10 });
      const early = await createBatch(p, { qty: 5, mrp: '3.00', expiry: '2028-01-31' });
      const late = await createBatch(p, { qty: 20, mrp: '3.00', expiry: '2029-01-31' });
      const tooMuch = await api('POST', '/api/v1/sales/quote', 'cashier', { items: [{ productId: p, quantity: 3, sellMode: 'pack' }] });
      expect(tooMuch.status).toBe(400);
      expect(tooMuch.body).toMatchObject({ error: 'INSUFFICIENT_STOCK', requestedQuantity: 30, availableQuantity: 25 });

      const { sale } = await sell('cashier', [{ productId: p, quantity: 1, sellMode: 'pack' }]);
      expect(sale.items.map((i: any) => [i.batchId, i.quantity])).toEqual([
        [early, 5],
        [late, 5]
      ]);
      expect(sale.totalAmount).toBe(30);
      expect(await batchQty(early)).toBe('0.00');
      expect(await batchQty(late)).toBe('15.00');
    });

    it('legacy API clients (no sellMode) keep base-unit quantities and MRP per unit', async () => {
      const p = await createProduct({ packSize: 10 });
      const b = await createBatch(p, { qty: 20, mrp: '2.34' });
      const r = await api('POST', '/api/v1/sales', 'owner', {
        idempotencyKey: randomUUID(),
        items: [{ productId: p, quantity: 3 }],
        payments: [{ type: 'cash', amount: 7.02 }],
        tenderedAmount: 7.02
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.sale.totalAmount).toBe(7.02);
      expect(await batchQty(b)).toBe('17.00');
    });

    it('returns of a loose sale use the same base units and loose price', async () => {
      const p = await createProduct({ packSize: 10 });
      const b = await createBatch(p, { qty: 30, mrp: '2.34', cost: '1.5000' });
      const { sale } = await sell('owner', [{ productId: p, quantity: 3, sellMode: 'loose' }]);
      const r = await returnItems(sale.id, 'pharmacist', [{ saleItemId: sale.items[0].id, quantity: 2 }]);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.salesReturn.refundAmount).toBe('5.00');
      expect(r.body.salesReturn.items[0]).toMatchObject({ quantity: '2.00', refundUnitPrice: '2.50', lineTotal: '5.00' });
      expect(await batchQty(b)).toBe('29.00');
    });

    it('COGS = ROUND(SUM(qty * unit_cost), 2) and Phase 2 reports reconcile with loose sales', async () => {
      const period = { from: today(), to: today() };
      const before = await getSalesSummary(period);
      const p = await createProduct({ packSize: 12, category: 'Step8c Loose' });
      // batches.mrp is per base unit with 2 decimals (pack 25.08 / 12); cost 17.50 / 12 at 4 decimals.
      await createBatch(p, { qty: 48, mrp: '2.09', cost: '1.4583' });
      await sell('owner', [
        { productId: p, quantity: 5, sellMode: 'loose' },
        { productId: p, quantity: 1, sellMode: 'pack' }
      ]);
      const after = await getSalesSummary(period);
      // 5 x 2.50 (loose: 2.09 rounded up to 0.50) + 12 x 2.09 = 12.50 + 25.08
      expect(new Decimal(after.grossSales).minus(before.grossSales).toFixed(2)).toBe('37.58');
      // 17 x 1.4583 = 24.7911 -> 24.79
      expect(new Decimal(after.cogsBeforeReturns).minus(before.cogsBeforeReturns).toFixed(2)).toBe('24.79');
      const cats = await getCategoryBreakdown(period);
      expect(cats.totals.grossSales).toBe(after.grossSales);
      expect(cats.totals.cogs).toBe(after.cogs);
      const direct = await pool.query(
        `SELECT COALESCE(sum(s.subtotal - s.discount_amount - CASE WHEN s.tax_inclusive THEN s.tax_amount ELSE 0 END), 0)::numeric(14,2)::text AS g
         FROM sales s WHERE s.status = 'completed' AND (s.created_at AT TIME ZONE 'Asia/Colombo')::date = $1::date`,
        [today()]
      );
      expect(direct.rows[0].g).toBe(after.grossSales);
    });

    describe('pack price exactness (12 tablets at Rs. 25.00)', () => {
      /** 12-tablet product; batch received at pack MRP 25.00 and pack cost 25.00 (unit cost 2.0833). */
      async function packProduct(category: string, qty = 48) {
        const p = await createProduct({ packSize: 12, category });
        const b = await createBatch(p, { qty, mrp: '2.08', packSize: 12, packPrice: '25.00', cost: '2.0833' });
        return { p, b };
      }
      const itemRows = (saleId: string) =>
        pool
          .query(
            `SELECT sell_mode, quantity::text AS quantity, unit_selling_price::text AS usp, gross_amount::text AS gross,
                    entered_unit_price::text AS entered, discount_amount::text AS disc, line_total::text AS line_total
             FROM sale_items WHERE sale_id = $1 ORDER BY line_no, id`,
            [saleId]
          )
          .then((r) => r.rows);

      it('one pack sells for exactly 25.00 (not 12 x 2.08 = 24.96); 3 loose = 3 x 2.50', async () => {
        const { p, b } = await packProduct('Step8c Pack Exact');
        const detail = await api('GET', `/api/v1/products/${p}`, 'cashier');
        expect(detail.body.product.batches[0]).toMatchObject({ packPrice: '25.00', loosePrice: '2.50' });

        const { sale, quote } = await sell('cashier', [
          { productId: p, quantity: 1, sellMode: 'pack' },
          { productId: p, quantity: 3, sellMode: 'loose' }
        ]);
        expect(quote.lines.map((l: any) => l.lineTotal)).toEqual(['25.00', '7.50']);
        expect(quote.totalAmount).toBe('32.50');
        expect(sale.totalAmount).toBe(32.5);
        expect(await batchQty(b)).toBe('33.00');
        expect(await itemRows(sale.id)).toEqual([
          { sell_mode: 'pack', quantity: '12.00', usp: '2.0833', gross: '25.00', entered: '25.00', disc: '0.00', line_total: '25.00' },
          { sell_mode: 'loose', quantity: '3.00', usp: '2.5000', gross: '7.50', entered: '2.50', disc: '0.00', line_total: '7.50' }
        ]);
        const pack = sale.items.find((i: any) => i.sellMode === 'pack');
        expect(pack).toMatchObject({ enteredQuantity: 1, enteredUnitPrice: 25, grossAmount: 25, lineTotal: 25 });
        const receipt = await api('GET', `/api/v1/sales/${sale.id}/receipt`, 'cashier');
        expect(receipt.body.receiptText).toMatch(/x 1 pack @ 25\.00|25\.00/);
        expect(receipt.body.receiptText).not.toContain('24.96');
      });

      it('a pack split over two batches (FEFO) still totals exactly 25.00; rows add up', async () => {
        const p = await createProduct({ packSize: 12, category: 'Step8c Pack Exact' });
        const early = await createBatch(p, { qty: 5, mrp: '2.08', packSize: 12, packPrice: '25.00', cost: '2.0833', expiry: '2028-01-31' });
        const late = await createBatch(p, { qty: 20, mrp: '2.08', packSize: 12, packPrice: '25.00', cost: '2.0833', expiry: '2029-01-31' });
        const { sale } = await sell('owner', [{ productId: p, quantity: 1, sellMode: 'pack' }]);
        expect(sale.totalAmount).toBe(25);
        const rows = await pool.query(
          `SELECT batch_id, quantity::text AS q, gross_amount::text AS g, line_total::text AS t FROM sale_items WHERE sale_id = $1`,
          [sale.id]
        );
        const byBatch = Object.fromEntries(rows.rows.map((r) => [r.batch_id, [r.q, r.g]]));
        // 5/12 x 25.00 = 10.4167 -> 10.42; the last slice takes the remainder 14.58.
        expect(byBatch[early]).toEqual(['5.00', '10.42']);
        expect(byBatch[late]).toEqual(['7.00', '14.58']);
        expect(rows.rows.reduce((s, r) => s.plus(r.t), new Decimal(0)).toFixed(2)).toBe('25.00');
      });

      it('bill discount + exclusive VAT on a pack and loose line; returning both refunds exactly what was charged', async () => {
        const { p, b } = await packProduct('Step8c Pack VAT');
        await putSetting('tax_rate', { rate: 10 });
        await putSetting('prices_include_tax', { enabled: false });
        try {
          const { sale } = await sell('owner', [
            { productId: p, quantity: 1, sellMode: 'pack' },
            { productId: p, quantity: 3, sellMode: 'loose' }
          ], { billDiscount: 3.25 });
          // subtotal 32.50; discount 3.25 by line value: 2.50 on the pack, 0.75 on the loose line.
          // VAT 10%: 22.50 -> 2.25, 6.75 -> 0.675 -> 0.68 (half-up per line) = 2.93
          expect(sale).toMatchObject({ subtotal: 32.5, discountAmount: 3.25, taxAmount: 2.93, totalAmount: 32.18 });
          const pack = sale.items.find((i: any) => i.sellMode === 'pack');
          const loose = sale.items.find((i: any) => i.sellMode === 'loose');
          expect([pack.taxAmount, loose.taxAmount]).toEqual([2.25, 0.68]);

          const r = await returnItems(sale.id, 'owner', [
            { saleItemId: pack.id, quantity: 12 },
            { saleItemId: loose.id, quantity: 3 }
          ]);
          expect(r.status, JSON.stringify(r.body)).toBe(201);
          const lines = Object.fromEntries(r.body.salesReturn.items.map((i: any) => [i.saleItemId, [i.lineTotal, i.taxAmount]]));
          expect(lines[pack.id]).toEqual(['22.50', '2.25']);
          expect(lines[loose.id]).toEqual(['6.75', '0.68']);
          expect(r.body.salesReturn.refundAmount).toBe('32.18');
          expect(await batchQty(b)).toBe('48.00');
        } finally {
          await putSetting('tax_rate', originalSettings.get('tax_rate'));
          await putSetting('prices_include_tax', originalSettings.get('prices_include_tax'));
        }
      });

      it('COGS uses the 4-decimal unit cost once per aggregate; summary, categories and top products agree to the cent', async () => {
        const period = { from: today(), to: today() };
        const category = `Step8c Pack COGS ${uniq()}`;
        const { p } = await packProduct(category);
        const before = await getSalesSummary(period);
        const { sale } = await sell('owner', [
          { productId: p, quantity: 1, sellMode: 'pack' },
          { productId: p, quantity: 3, sellMode: 'loose' }
        ]);
        // A partial return of the pack line: 6 of 12 tablets, refund 25.00 / 12 x 6 = 12.50.
        const pack = sale.items.find((i: any) => i.sellMode === 'pack');
        const r = await returnItems(sale.id, 'owner', [{ saleItemId: pack.id, quantity: 6 }]);
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body.salesReturn.refundAmount).toBe('12.50');

        const after = await getSalesSummary(period);
        const d = (k: keyof typeof after) => new Decimal(after[k] as string).minus(before[k] as string).toFixed(2);
        expect(d('grossSales')).toBe('32.50');
        expect(d('returns')).toBe('12.50');
        // COGS deltas of the whole-day summary are differences of two rounded aggregates (other
        // tests sell today too), so the exact cents are checked per product below.
        // cogsBeforeReturns: 15 x 2.0833 = 31.2495 -> 31.25 (rounded once, not per line).
        // returnedCogs: 6 x 2.0833 = 12.4998 -> 12.50 restocked.

        const perf = await getProductPerformance(period);
        const mine = perf.products.find((x) => x.productId === p)!;
        expect(mine).toMatchObject({ grossSales: '32.50', returns: '12.50', netSales: '20.00', cogsBeforeReturns: '31.25', returnedCogs: '12.50', cogs: '18.75', grossProfit: '1.25' });
        const cats = await getCategoryBreakdown(period);
        const cat = cats.categories.find((c: any) => c.category === category)!;
        expect(cat).toMatchObject({ grossSales: '32.50', returns: '12.50', cogs: '18.75' });
        for (const k of ['grossSales', 'returns', 'netSales', 'cogs', 'grossProfit'] as const) {
          expect((cats.totals as any)[k]).toBe((after as any)[k]);
          expect((perf.totals as any)[k]).toBe((after as any)[k]);
        }
        const top = await getTopProducts(period, { by: 'quantity', limit: 100 });
        const topMine = top.products.find((x) => x.productId === p);
        if (topMine) expect(topMine).toMatchObject({ grossSales: '32.50', netSales: '20.00', cogs: '18.75', netQuantity: mine.netQuantity });
        expect(mine.netQuantity).toBe('9.00');
      });

      it('GRN with pack MRP stores pack_price exactly; per-unit mrp is derived; the next sale charges the pack price', async () => {
        const supplierId = await createSupplier();
        const p = await createProduct({ packSize: 12, category: 'Step8c Pack GRN' });
        const r = await api('POST', '/api/v1/purchases', 'owner', {
          idempotencyKey: randomUUID(),
          supplierId,
          invoiceNo: `INV-${uniq()}`,
          purchaseDate: today(),
          items: [{ productId: p, batchNo: `PK${uniq()}`, expiryDate: '2029-12-31', packsReceived: 2, packCost: 20, packSize: 12, packMrp: 25 }]
        });
        expect(r.status, JSON.stringify(r.body)).toBe(201);
        expect(r.body.items[0]).toMatchObject({ quantity: 24, unitCostPrice: 1.6667, lineTotal: 40, packPrice: '25.00' });
        const batch = await pool.query(
          `SELECT mrp::text AS mrp, pack_price::text AS pp, pack_size, cost_price::text AS cost FROM batches WHERE id = $1`,
          [r.body.items[0].batchId]
        );
        expect(batch.rows[0]).toEqual({ mrp: '2.08', pp: '25.00', pack_size: 12, cost: '1.6667' });
        const { sale } = await sell('cashier', [{ productId: p, quantity: 1, sellMode: 'pack' }]);
        expect(sale.totalAmount).toBe(25);

        const below = await api('POST', '/api/v1/purchases', 'owner', {
          idempotencyKey: randomUUID(),
          supplierId,
          invoiceNo: `INV-${uniq()}`,
          purchaseDate: today(),
          items: [{ productId: p, batchNo: `PK${uniq()}`, expiryDate: '2029-12-31', packsReceived: 1, packCost: 30, packSize: 12, packMrp: 25 }]
        });
        expect(below.status).toBe(201);
        expect(below.body.warnings.join(' ')).toContain('pack MRP (Rs. 25.00) is below pack cost (Rs. 30.00)');
        const none = await api('POST', '/api/v1/purchases', 'owner', {
          idempotencyKey: randomUUID(),
          supplierId,
          invoiceNo: `INV-${uniq()}`,
          purchaseDate: today(),
          items: [{ productId: p, batchNo: `PK${uniq()}`, expiryDate: '2029-12-31', packsReceived: 1, packCost: 30, packSize: 12 }]
        });
        expect(none.status).toBe(400);
      });
    });

    it('idempotency hash distinguishes pack and loose lines', async () => {
      const p = await createProduct({ packSize: 10 });
      await createBatch(p, { qty: 50, mrp: '2.00' });
      const key = randomUUID();
      const first = await api('POST', '/api/v1/sales', 'owner', {
        idempotencyKey: key,
        items: [{ productId: p, quantity: 1, sellMode: 'loose' }],
        payments: [{ type: 'cash', amount: 2 }],
        tenderedAmount: 2
      });
      expect(first.status).toBe(201);
      const conflict = await api('POST', '/api/v1/sales', 'owner', {
        idempotencyKey: key,
        items: [{ productId: p, quantity: 1, sellMode: 'pack' }],
        payments: [{ type: 'cash', amount: 20 }],
        tenderedAmount: 20
      });
      expect(conflict.status).toBe(409);
    });

    it('hold bills keep the sell mode and price per entered unit', async () => {
      const p = await createProduct({ packSize: 10 });
      await createBatch(p, { qty: 50, mrp: '2.34' });
      const r = await api('POST', '/api/v1/hold-bills', 'cashier', {
        items: [
          { productId: p, quantity: 3, sellMode: 'loose' },
          { productId: p, quantity: 1, sellMode: 'pack' }
        ]
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      const items = r.body.holdBill?.items ?? r.body.items;
      expect(items.map((i: any) => [i.sellMode, i.unitPrice])).toEqual([
        ['loose', 2.5],
        ['pack', 23.4]
      ]);
    });
  });

  // =============================================================================================
  // Part C: VAT
  // =============================================================================================
  describe('C. VAT', () => {
    async function taxedProducts() {
      const taxable = await createProduct({ isTaxable: true });
      await createBatch(taxable, { qty: 20, mrp: '100.00', cost: '60.0000' });
      const exempt = await createProduct({ isTaxable: false });
      await createBatch(exempt, { qty: 20, mrp: '50.00', cost: '30.0000' });
      return { taxable, exempt };
    }

    it('exclusive VAT: per line after the bill-discount share, exempt lines 0; returns refund the matching VAT', async () => {
      const { taxable, exempt } = await taxedProducts();
      const period = { from: today(), to: today() };
      await putSetting('tax_rate', { rate: 10 });
      await putSetting('prices_include_tax', { enabled: false });
      try {
        const before = await getSalesSummary(period);
        const { sale } = await sell('owner', [
          { productId: taxable, quantity: 1, sellMode: 'pack' },
          { productId: exempt, quantity: 1, sellMode: 'pack' }
        ], { billDiscount: 15 });
        // subtotal 150, discount 15 => taxable share 10.00, exempt 5.00; VAT 10% of 90.00 = 9.00
        expect(sale).toMatchObject({ taxAmount: 9, taxRate: 10, taxInclusive: false, totalAmount: 144 });
        const t = sale.items.find((i: any) => i.productId === taxable);
        const e = sale.items.find((i: any) => i.productId === exempt);
        expect([t.taxAmount, t.isTaxable, e.taxAmount, e.isTaxable]).toEqual([9, true, 0, false]);

        const receipt = await api('GET', `/api/v1/sales/${sale.id}/receipt`, 'owner');
        expect(receipt.body.receiptText).toMatch(/Subtotal:/);
        expect(receipt.body.receiptText).toMatch(/VAT 10(\.00)?%/);

        const r1 = await returnItems(sale.id, 'owner', [{ saleItemId: t.id, quantity: 1 }]);
        expect(r1.status, JSON.stringify(r1.body)).toBe(201);
        expect(r1.body.salesReturn.items[0]).toMatchObject({ lineTotal: '90.00', taxAmount: '9.00' });
        expect(r1.body.salesReturn.refundAmount).toBe('99.00');
        const r2 = await returnItems(sale.id, 'owner', [{ saleItemId: e.id, quantity: 1 }]);
        expect(r2.body.salesReturn.items[0]).toMatchObject({ lineTotal: '45.00', taxAmount: '0.00' });
        expect(r2.body.salesReturn.refundAmount).toBe('45.00');

        const after = await getSalesSummary(period);
        const d = (k: keyof typeof after) => new Decimal(after[k] as string).minus(before[k] as string).toFixed(2);
        expect(d('taxCollected')).toBe('9.00');
        expect(d('taxRefunded')).toBe('9.00');
        expect(d('netTaxCollected')).toBe('0.00');
        expect(d('grossSales')).toBe('135.00');
        expect(d('returns')).toBe('135.00');
      } finally {
        await putSetting('tax_rate', originalSettings.get('tax_rate'));
      }
    });

    it('inclusive VAT: total unchanged, VAT extracted per line, reports exclude it', async () => {
      const { taxable, exempt } = await taxedProducts();
      const period = { from: today(), to: today() };
      await putSetting('tax_rate', { rate: 10 });
      await putSetting('prices_include_tax', { enabled: true });
      try {
        const before = await getSalesSummary(period);
        const { sale } = await sell('owner', [
          { productId: taxable, quantity: 1, sellMode: 'pack' },
          { productId: exempt, quantity: 1, sellMode: 'pack' }
        ], { billDiscount: 15 });
        // 90.00 x 10/110 = 8.1818 -> 8.18
        expect(sale).toMatchObject({ taxAmount: 8.18, taxInclusive: true, totalAmount: 135 });
        const after = await getSalesSummary(period);
        expect(new Decimal(after.grossSales).minus(before.grossSales).toFixed(2)).toBe('126.82');
        expect(new Decimal(after.taxCollected).minus(before.taxCollected).toFixed(2)).toBe('8.18');

        const t = sale.items.find((i: any) => i.productId === taxable);
        const r = await returnItems(sale.id, 'owner', [{ saleItemId: t.id, quantity: 1 }]);
        expect(r.body.salesReturn.items[0]).toMatchObject({ lineTotal: '81.82', taxAmount: '8.18' });
        expect(r.body.salesReturn.refundAmount).toBe('90.00');

        const cats = await getCategoryBreakdown(period);
        expect(cats.totals.grossSales).toBe((await getSalesSummary(period)).grossSales);
      } finally {
        await putSetting('prices_include_tax', { enabled: false });
        await putSetting('tax_rate', originalSettings.get('tax_rate'));
      }
    });

    it('tax settings are validated; per-product taxable flag via API and CSV import', async () => {
      expect((await api('PUT', '/api/v1/settings/tax_rate', 'owner', { value: { rate: 101 } })).status).toBe(400);
      expect((await api('PUT', '/api/v1/settings/prices_include_tax', 'owner', { value: { enabled: 'yes' } })).status).toBe(400);
      expect((await api('PUT', '/api/v1/settings/tax_rate', 'pharmacist', { value: { rate: 5 } })).status).toBe(403);

      const created = await api('POST', '/api/v1/products', 'pharmacist', {
        name: `S8C Exempt ${uniq()}`,
        category: 'Step8c',
        unit: 'tablet',
        packSize: 10,
        isTaxable: false,
        loosePrice: '1.50'
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.product).toMatchObject({ is_taxable: false, loose_price: '1.50' });
      const upd = await api('PUT', `/api/v1/products/${created.body.product.id}`, 'owner', { isTaxable: true });
      expect(upd.body.product.is_taxable).toBe(true);

      const name = `S8C CSV ${uniq()}`;
      const csv = [
        'product_name,category,unit,pack_size,is_taxable,batch_no,expiry_date,quantity,cost_price,mrp,reorder_level',
        `${name},Step8c,tablet,10,false,CSV-${uniq()},2029-12-31,20,1.00,2.00,5`
      ].join('\r\n');
      const imp = await api('POST', '/api/v1/products/import-csv', 'owner', { csvContent: csv });
      expect([200, 201], JSON.stringify(imp.body)).toContain(imp.status);
      const row = await pool.query(`SELECT is_taxable FROM products WHERE name = $1`, [name]);
      expect(row.rows[0].is_taxable).toBe(false);

      const bad = await api('POST', '/api/v1/products/import-csv', 'owner', {
        csvContent: csv.replace(',false,', ',maybe,').replace(name, `${name} 2`),
        dryRun: true
      });
      expect(JSON.stringify(bad.body)).toContain('is_taxable must be true/false');
    });

    it('POS config is readable by every role and exposes no cost data', async () => {
      const r = await api('GET', '/api/v1/settings/pos-config', 'cashier');
      expect(r.status).toBe(200);
      expect(Object.keys(r.body).sort()).toEqual(['looseStep', 'pricesIncludeTax', 'receiptFooter', 'returnWindowDays', 'shop', 'taxRate']);
    });
  });

  // =============================================================================================
  // Part D: suppliers
  // =============================================================================================
  describe('D. supplier credit terms and dues', () => {
    async function grn(supplierId: string, purchaseDate: string, amount: number, role: Role = 'owner', extra: Record<string, unknown> = {}) {
      const p = await createProduct();
      return api('POST', '/api/v1/purchases', role, {
        idempotencyKey: randomUUID(),
        supplierId,
        invoiceNo: `INV-${uniq()}`,
        purchaseDate,
        items: [{ productId: p, batchNo: `G${uniq()}`, expiryDate: '2029-12-31', packsReceived: 1, packCost: amount, packSize: 1, mrp: amount * 2 }],
        ...extra
      });
    }

    it('purchase maths with decimal.js: same results as before, no float artefacts', async () => {
      const s = await createSupplier({ balance: '0.10' });
      const p3 = await createProduct({ packSize: 3 });
      const p12 = await createProduct({ packSize: 12 });
      const p1 = await createProduct({ packSize: 1 });
      const item = (productId: string, packsReceived: number, packCost: number, packSize: number, mrp: number) => ({
        productId, batchNo: `D${uniq()}`, expiryDate: '2029-12-31', packsReceived, packCost, packSize, mrp
      });
      const r = await api('POST', '/api/v1/purchases', 'owner', {
        idempotencyKey: randomUUID(),
        supplierId: s,
        invoiceNo: `INV-${uniq()}`,
        purchaseDate: today(),
        items: [
          item(p3, 3, 33.33, 3, 10), // qty 9, unit 11.1100, line 99.99 (MRP 10.00 < cost: warning)
          item(p12, 1, 20, 12, 2), // unit 20 / 12 = 1.66666.. -> 1.6667 (half-up, 4 dp)
          item(p1, 3, 1.15, 1, 2), // 3 x 1.15 = 3.45 (float: 3.4499999999999997)
          item(p1, 1, 0.1, 1, 1), // 0.10 + 0.20 = 0.30 (float: 0.30000000000000004)
          item(p1, 1, 0.2, 1, 1)
        ]
      });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.items.map((i: any) => [i.quantity, i.unitCostPrice, i.lineTotal])).toEqual([
        [9, 11.11, 99.99],
        [12, 1.6667, 20],
        [3, 1.15, 3.45],
        [1, 0.1, 0.1],
        [1, 0.2, 0.2]
      ]);
      // 99.99 + 20.00 + 3.45 + 0.10 + 0.20
      expect(r.body.purchase.totalAmount).toBe('123.74');
      expect(r.body.purchase).toMatchObject({ previousSupplierBalance: 0.1, newSupplierBalance: 123.84 });
      expect(await (async () => (await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [s])).rows[0].b)()).toBe('123.84');
      const ledger = await pool.query(
        `SELECT amount::text AS a, balance_after::text AS b FROM supplier_ledger WHERE ref_id = $1`,
        [r.body.purchase.id]
      );
      expect(ledger.rows).toEqual([{ a: '123.74', b: '123.84' }]);
      const items = await pool.query(
        `SELECT quantity::text AS q, cost_price::text AS c, line_total::text AS t FROM purchase_items WHERE purchase_id = $1 ORDER BY line_total DESC`,
        [r.body.purchase.id]
      );
      expect(items.rows.map((x) => [x.q, x.c, x.t])).toEqual([
        ['9.00', '11.1100', '99.99'],
        ['12.00', '1.6667', '20.00'],
        ['3.00', '1.1500', '3.45'],
        ['1.00', '0.2000', '0.20'],
        ['1.00', '0.1000', '0.10']
      ]);
      // MRP below unit cost warning still fires per base unit.
      expect(r.body.warnings).toEqual([`Batch '${r.body.items[0].batchNo}': MRP (Rs. 10.00) is below unit cost (Rs. 11.1100)`]);

      // Voiding reverses exactly the posted total.
      const v = await api('POST', `/api/v1/purchases/${r.body.purchase.id}/void`, 'owner', { reason: 'test void' });
      expect(v.status, JSON.stringify(v.body)).toBe(200);
      expect((await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [s])).rows[0].b).toBe('0.10');
    });

    it('credit terms are owner-only and audited', async () => {
      const s = await createSupplier();
      const ph = await api('PUT', `/api/v1/suppliers/${s}`, 'pharmacist', { creditDays: 30 });
      expect(ph.status).toBe(403);
      expect((await api('PUT', `/api/v1/suppliers/${s}`, 'owner', { creditDays: -1 })).status).toBe(400);
      const ok = await api('PUT', `/api/v1/suppliers/${s}`, 'owner', { creditDays: 30, creditLimit: '1000.00' });
      expect(ok.status).toBe(200);
      expect(ok.body.supplier).toMatchObject({ credit_days: 30, credit_limit: '1000.00' });
      const audit = await pool.query(`SELECT 1 FROM audit_logs WHERE action = 'SUPPLIER_TERMS_UPDATED' AND entity_id = $1`, [s]);
      expect(audit.rows).toHaveLength(1);
      const create = await api('POST', '/api/v1/suppliers', 'pharmacist', { name: `S8C P ${uniq()}`, creditDays: 10 });
      expect(create.status).toBe(403);
      const plain = await api('PUT', `/api/v1/suppliers/${s}`, 'pharmacist', { phone: '0779999999' });
      expect(plain.status).toBe(200);
    });

    it('due date = purchase date + credit days (month ends); owner may override', async () => {
      const s = await createSupplier({ creditDays: 30 });
      const r = await grn(s, '2026-01-31', 100);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.purchase.dueDate).toBe('2026-03-02');

      const ph = await grn(s, '2026-02-01', 100, 'pharmacist', { dueDate: '2026-04-01' });
      expect(ph.status).toBe(403);
      const early = await grn(s, '2026-02-10', 100, 'owner', { dueDate: '2026-02-09' });
      expect(early.status).toBe(400);
      const own = await grn(s, '2026-02-10', 100, 'owner', { dueDate: '2026-02-28' });
      expect(own.status).toBe(201);
      expect(own.body.purchase.dueDate).toBe('2026-02-28');
      const detail = await api('GET', `/api/v1/purchases/${own.body.purchase.id}`, 'pharmacist');
      expect(detail.body.purchase.dueDate).toBe('2026-02-28');
    });

    it('over the credit limit warns; blocks only when block_over_supplier_limit is on', async () => {
      const s = await createSupplier({ creditLimit: '100.00', balance: '0.00' });
      const warn = await grn(s, today(), 150);
      expect(warn.status).toBe(201);
      expect(warn.body.purchase.creditLimitWarning).toEqual({ creditLimit: '100.00', balanceAfter: '150.00', overBy: '50.00' });
      expect(warn.body.warnings.join(' ')).toMatch(/credit limit/i);

      await putSetting('block_over_supplier_limit', { enabled: true });
      try {
        const blocked = await grn(s, today(), 10);
        expect(blocked.status).toBe(400);
        expect(blocked.body).toMatchObject({ error: 'SUPPLIER_CREDIT_LIMIT_EXCEEDED', overBy: '60.00' });
      } finally {
        await putSetting('block_over_supplier_limit', { enabled: false });
      }
    });

    it('dues: FIFO allocation, due soon / overdue / not due, per-supplier totals', async () => {
      const s = await createSupplier({ creditDays: 30 });
      const t = today();
      expect((await grn(s, dayShift(t, -40), 100)).status).toBe(201); // due t-10 -> paid by FIFO
      expect((await grn(s, dayShift(t, -25), 200)).status).toBe(201); // due t+5 -> due soon
      expect((await grn(s, t, 300)).status).toBe(201); // due t+30 -> not due
      const pay = await api('POST', `/api/v1/suppliers/${s}/payments`, 'owner', { amount: 150, paymentMethod: 'cash' });
      expect(pay.status).toBe(201);

      const d = await api('GET', `/api/v1/suppliers/${s}/dues`, 'pharmacist');
      expect(d.status).toBe(200);
      expect(d.body.invoices.map((i: any) => [i.invoiceAmount, i.allocated, i.outstanding, i.status, i.daysToDue])).toEqual([
        ['200.00', '50.00', '150.00', 'due_soon', 5],
        ['300.00', '0.00', '300.00', 'not_due', 30]
      ]);
      expect(d.body.supplier).toMatchObject({ outstandingBalance: '450.00', overdueAmount: '0.00', dueIn7DaysAmount: '150.00', notDueAmount: '300.00' });

      const s2 = await createSupplier({ creditDays: 7 });
      expect((await grn(s2, dayShift(t, -20), 80)).status).toBe(201);
      const d2 = await api('GET', `/api/v1/suppliers/${s2}/dues`, 'owner');
      expect(d2.body.invoices[0]).toMatchObject({ status: 'overdue', daysOverdue: 13, outstanding: '80.00' });
      expect(d2.body.supplier.overdueAmount).toBe('80.00');

      expect((await api('GET', `/api/v1/suppliers/${s}/dues`, 'cashier')).status).toBe(403);
    });

    it('supplier-invoices-due report, CSV with REPORT_EXPORTED audit, internal report fields; cashier 403', async () => {
      expect((await api('GET', '/api/v1/reports/supplier-invoices-due', 'cashier')).status).toBe(403);
      const rep = await api('GET', '/api/v1/reports/supplier-invoices-due', 'pharmacist');
      expect(rep.status).toBe(200);
      expect(rep.body).toHaveProperty('totals.overdueAmount');
      expect(rep.body).toHaveProperty('totals.dueIn7DaysAmount');
      const sumOut = rep.body.invoices.reduce((a: Decimal, i: any) => a.plus(i.outstanding), new Decimal(0)).toFixed(2);
      expect(sumOut).toBe(rep.body.totals.outstanding);

      const csv = await api('GET', '/api/v1/reports/supplier-invoices-due/export.csv', 'owner', undefined, true);
      expect(csv.status).toBe(200);
      expect(csv.text).toContain('Due Date');
      const audit = await pool.query(
        `SELECT 1 FROM audit_logs WHERE action = 'REPORT_EXPORTED' AND entity_id = 'supplier-invoices-due' AND created_at > now() - interval '1 minute'`
      );
      expect(audit.rows.length).toBeGreaterThan(0);

      const dues = await api('GET', '/api/v1/reports/supplier-dues', 'owner');
      expect(dues.body.totals).toHaveProperty('overdueAmount');
      expect(dues.body.totals).toHaveProperty('dueIn7DaysAmount');
    });
  });

  // =============================================================================================
  // Part E: customer opening balances
  // =============================================================================================
  describe('E. customer opening balances import', () => {
    const phone = () => `07${Math.floor(10000000 + Math.random() * 89999999)}`;
    const HEADER = 'customer_name,phone,opening_balance,as_of_date,credit_limit';
    const csvOf = (rows: string[]) => `﻿${[HEADER, ...rows].join('\r\n')}\r\n`;
    const importCsv = (role: Role, csvContent: string, extra: Record<string, unknown> = {}) =>
      api('POST', '/api/v1/customers/import-opening-balances', role, { csvContent, filename: 'opening.csv', ...extra });

    it('owner only', async () => {
      const csv = csvOf([`A,${phone()},100.00,${today()},`]);
      expect((await importCsv('pharmacist', csv, { dryRun: true })).status).toBe(403);
      expect((await importCsv('cashier', csv, { dryRun: true })).status).toBe(403);
    });

    it('dry run, then commit with the same hash; creates unknown customers; idempotent; audited', async () => {
      const existing = await pool.query(
        `INSERT INTO customers (name, phone, credit_limit) VALUES ($1, $2, 500.00) RETURNING id, phone`,
        [`S8C Existing ${uniq()}`, phone()]
      );
      const newPhone = phone();
      const asOf = dayShift(today(), -45);
      const csv = csvOf([
        `S8C New Customer ${uniq()},${newPhone},1250.50,${asOf},2000`,
        `S8C Existing,${existing.rows[0].phone},300.00,${today()},`
      ]);

      const dry = await importCsv('owner', csv, { dryRun: true });
      expect(dry.status, JSON.stringify(dry.body)).toBe(200);
      expect(dry.body).toMatchObject({ dryRun: true, validCount: 2, errorCount: 0, customersToCreate: 1, totalAmount: '1550.50', canCommit: true });
      const hash = dry.body.fileHash;
      expect((await pool.query(`SELECT 1 FROM customers WHERE phone = $1`, [newPhone])).rows).toHaveLength(0);

      expect((await importCsv('owner', csv)).status).toBe(400); // no hash
      expect((await importCsv('owner', csv, { fileHash: 'f'.repeat(64) })).status).toBe(409);

      const commit = await importCsv('owner', csv, { fileHash: hash });
      expect(commit.status, JSON.stringify(commit.body)).toBe(201);
      expect(commit.body.import).toMatchObject({ rowCount: 2, customersCreated: 1, totalAmount: '1550.50' });

      const created = await pool.query(`SELECT id, credit_balance::text AS bal, credit_limit::text AS lim FROM customers WHERE phone = $1`, [newPhone]);
      expect(created.rows[0]).toMatchObject({ bal: '1250.50', lim: '2000.00' });
      const ledger = await pool.query(
        `SELECT entry_type, amount::text AS amount, effective_date::text AS d FROM customer_ledger WHERE customer_id = $1`,
        [created.rows[0].id]
      );
      expect(ledger.rows).toEqual([{ entry_type: 'opening_balance', amount: '1250.50', d: asOf }]);
      const ex = await pool.query(`SELECT credit_balance::text AS bal FROM customers WHERE id = $1`, [existing.rows[0].id]);
      expect(ex.rows[0].bal).toBe('300.00');

      const importId = commit.body.import.id;
      const audits = await pool.query(
        `SELECT action, count(*)::int AS n FROM audit_logs
         WHERE (action = 'CUSTOMER_OPENING_BALANCES_IMPORTED' AND entity_id = $1)
            OR (action = 'CUSTOMER_OPENING_BALANCE_CREATED' AND after_state->>'importId' = $1)
         GROUP BY action`,
        [importId]
      );
      expect(Object.fromEntries(audits.rows.map((r: any) => [r.action, r.n]))).toEqual({
        CUSTOMER_OPENING_BALANCE_CREATED: 2,
        CUSTOMER_OPENING_BALANCES_IMPORTED: 1
      });

      // Same file again (LF line endings, no BOM): same hash, idempotent, nothing new.
      const again = await importCsv('owner', csv.replace(/^﻿/, '').replace(/\r\n/g, '\n'), { fileHash: hash });
      expect(again.status).toBe(200);
      expect(again.body.alreadyImported).toBe(true);
      expect((await pool.query(`SELECT count(*)::int AS n FROM customer_ledger WHERE customer_id = $1`, [created.rows[0].id])).rows[0].n).toBe(1);

      // Ageing starts from as_of_date (45 days ago => 31-60 bucket).
      const credit = await getCreditOutstanding();
      const row = credit.customers.find((c) => c.customerId === created.rows[0].id)!;
      expect(row.ageing).toMatchObject({ '31_60': '1250.50', '0_30': '0.00' });
      expect(row.oldestUnpaidDate).toBe(asOf);

      // One opening balance per customer, ever.
      const second = await importCsv('owner', csvOf([`Again,${newPhone},10.00,${today()},`]), { dryRun: true });
      expect(second.body.errors[0]).toMatchObject({ lineNumber: 2, field: 'phone' });
      expect(second.body.errors[0].message).toMatch(/already has an opening balance/);
    });

    it('validation: line-numbered errors, all-or-nothing, over-limit is only a warning', async () => {
      const dup = phone();
      const ok = phone();
      const csv = csvOf([
        `Zero,${phone()},0,${today()},`,
        `Negative,${phone()},-5.00,${today()},`,
        `Future,${phone()},10.00,${dayShift(today(), 1)},`,
        `Bad date,${phone()},10.00,2026-02-30,`,
        `Dup A,${dup},10.00,${today()},`,
        `Dup B,${dup},10.00,${today()},`,
        `Over limit,${ok},900.00,${today()},100`
      ]);
      const dry = await importCsv('owner', csv, { dryRun: true });
      expect(dry.status).toBe(200);
      expect(dry.body.canCommit).toBe(false);
      const byLine = Object.fromEntries(dry.body.errors.map((e: any) => [e.lineNumber, e.field]));
      expect(byLine).toEqual({ 2: 'opening_balance', 3: 'opening_balance', 4: 'as_of_date', 5: 'as_of_date', 7: 'phone' });
      // Line 6 is valid (its duplicate on line 7 is the error) and a new customer's limit defaults to 0.
      expect(dry.body.warnings.map((w: any) => [w.lineNumber, w.field])).toEqual([
        [6, 'opening_balance'],
        [8, 'opening_balance']
      ]);
      expect(dry.body.warnings[1].message).toMatch(/over the credit limit 100\.00/);

      const commit = await importCsv('owner', csv, { fileHash: dry.body.fileHash });
      expect(commit.status).toBe(422);
      expect((await pool.query(`SELECT 1 FROM customers WHERE phone = $1`, [ok])).rows).toHaveLength(0);

      const missing = await importCsv('owner', `customer_name,phone,opening_balance\r\nX,${phone()},5\r\n`, { dryRun: true });
      expect(missing.body.errors[0].message).toMatch(/as_of_date/);

      const many = csvOf(Array.from({ length: 2001 }, (_, i) => `C${i},07${String(10000000 + i)},1.00,${today()},`));
      const tooMany = await importCsv('owner', many, { dryRun: true });
      expect(tooMany.status).toBe(400);
      expect(tooMany.body.error).toBe('ROW_LIMIT_EXCEEDED');
    });

    it('closed-day rules: as_of_date on a closed day is rejected; a closed today blocks the commit', async () => {
      const closed = '2025-05-20';
      await ensureClosedDay(closed);
      const dry = await importCsv('owner', csvOf([`Closed,${phone()},10.00,${closed},`]), { dryRun: true });
      expect(dry.body.errors[0]).toMatchObject({ lineNumber: 2, field: 'as_of_date' });

      const csv = csvOf([`Today closed,${phone()},10.00,2025-05-01,`]);
      const dry2 = await importCsv('owner', csv, { dryRun: true });
      expect(dry2.body.errorCount).toBe(0);
      const spy = vi.spyOn(dateUtils, 'getColomboDateFormatted').mockReturnValue(closed);
      try {
        const commit = await importCsv('owner', csv, { fileHash: dry2.body.fileHash });
        expect(commit.status).toBe(400);
        expect(commit.body.error).toBe('DAY_CLOSED');
      } finally {
        spy.mockRestore();
      }
    });
  });
});
