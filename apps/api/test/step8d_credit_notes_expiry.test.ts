import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import Decimal from 'decimal.js';
import { pool } from '../src/db/pool.js';
import { app } from '../src/index.js';
import * as dateUtils from '../src/utils/date.js';
import { addDays } from '../src/services/reports/supplier-invoices.js';
import { getStockValuation } from '../src/services/reports/index.js';
import { buildMonthlyReport } from '../src/routes/internal-report.routes.js';
import { getExpiringStock, validateReturnWindow } from '../src/services/expiry-returns.service.js';

/**
 * Step 8d:
 *  A. one supplier credit note covering several returned shipments
 *  B. near-expiry stock to return to the supplier (90 / 70 / 60 days)
 *  C. returns made from stock wait for the supplier's credit (two stages)
 */
const today = () => dateUtils.getColomboDateFormatted(new Date());
const inDays = (n: number) => addDays(today(), n);
const AGENT_TOKEN = `agent-test-${randomUUID()}`;

describe('Step 8d: supplier credit notes and near-expiry returns', () => {
  let server: Server;
  let baseUrl = '';
  let ownerId = '';
  const tokens = { owner: '', pharmacist: '', cashier: '' };
  type Role = keyof typeof tokens;
  const savedToken = process.env.AGENT_SERVICE_TOKEN;
  const uniq = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  async function request(method: string, path: string, headers: Record<string, string>, body?: unknown) {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as any, text };
  }
  const api = (method: string, path: string, role: Role, body?: unknown) =>
    request(method, `/api/v1${path}`, { Authorization: `Bearer ${tokens[role]}` }, body);

  beforeAll(async () => {
    process.env.AGENT_SERVICE_TOKEN = AGENT_TOKEN;
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
        resolve();
      });
    });
    for (const [role, username] of [['owner', 'admin'], ['pharmacist', 'pharmacist'], ['cashier', 'cashier']] as const) {
      const r = await request('POST', '/api/v1/auth/login', {}, { username, password: 'password123' });
      expect(r.status).toBe(200);
      tokens[role] = r.body.accessToken;
      if (role === 'owner') ownerId = r.body.user.id;
    }
  });

  afterAll(async () => {
    if (savedToken === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = savedToken;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // ---------------------------------------------------------------------------------------------
  // fixtures
  // ---------------------------------------------------------------------------------------------
  async function createSupplier(o: { balance?: string; deadline?: number | null; start?: number | null } = {}) {
    const r = await pool.query(
      `INSERT INTO suppliers (name, outstanding_balance, is_active, return_deadline_days, return_window_start_days)
       VALUES ($1, $2, true, $3, $4) RETURNING id, name`,
      [`S8D Supplier ${uniq()}`, o.balance ?? '0.00', o.deadline ?? null, o.start ?? null]
    );
    return r.rows[0] as { id: string; name: string };
  }
  async function createProduct() {
    const r = await pool.query(
      `INSERT INTO products (name, barcode, category, unit, pack_size, is_rx_required, is_active)
       VALUES ($1, $2, 'Step8d', 'tablet', 1, false, true) RETURNING id, name`,
      [`S8D Prod ${uniq()}`, `S8D_${uniq()}`]
    );
    return r.rows[0] as { id: string; name: string };
  }
  async function createBatch(productId: string, o: { supplierId?: string | null; days?: number; qty?: number; cost?: string; active?: boolean } = {}) {
    const qty = o.qty ?? 10;
    const r = await pool.query(
      `INSERT INTO batches (product_id, supplier_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, $4, $5, 20.00, $6, 0, true) RETURNING id`,
      [productId, o.supplierId ?? null, `B${uniq()}`, inDays(o.days ?? 900), o.cost ?? '5.0000', qty]
    );
    const id = r.rows[0].id as string;
    if (qty > 0) {
      await pool.query(
        `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
         VALUES ($1, 'opening_stock', $2, 'initial_seed', $1, $3)`,
        [id, qty, ownerId]
      );
    }
    if (o.active === false) await pool.query(`UPDATE batches SET is_active = false WHERE id = $1`, [id]);
    return id;
  }

  /** A late customer return (real API) queued for `supplierId`. Returns the queue row id. */
  async function queuedReturn(supplierId: string, qty: number, cost: string) {
    const p = await createProduct();
    const b = await createBatch(p.id, { supplierId, cost });
    const total = new Decimal('20.00').times(qty).toFixed(2);
    const c = await pool.connect();
    let saleId = '';
    let saleItemId = '';
    try {
      await c.query('BEGIN');
      saleId = (
        await c.query(
          `INSERT INTO sales (bill_no, cashier_id, subtotal, discount_amount, total_amount, paid_amount, tendered_amount,
                              change_amount, balance_due, payment_status, status, created_at)
           VALUES ($1, $2, $3, 0, $3, $3, $3, 0, 0, 'paid', 'completed', $4) RETURNING id`,
          [`S8D-${uniq()}`, ownerId, total, `${inDays(-15)}T12:00:00+05:30`]
        )
      ).rows[0].id;
      saleItemId = (
        await c.query(
          `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_selling_price, discount_amount, line_total, unit_cost_price)
           VALUES ($1, $2, $3, $4, 20.00, 0, $5, $6) RETURNING id`,
          [saleId, p.id, b, qty, total, cost]
        )
      ).rows[0].id;
      await c.query(`INSERT INTO payments (sale_id, payment_type, amount) VALUES ($1, 'cash', $2)`, [saleId, total]);
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
    const r = await api('POST', `/sales/${saleId}/returns`, 'owner', {
      idempotencyKey: randomUUID(),
      refundMethod: 'cash',
      reason: 'Customer return',
      lateReturnReason: 'Brought back late',
      items: [{ saleItemId, quantity: qty }]
    });
    expect(r.status, r.text).toBe(201);
    const q = await pool.query(`SELECT id FROM pending_supplier_returns WHERE sales_return_item_id = $1`, [r.body.salesReturn.items[0].id]);
    return { pendingId: q.rows[0].id as string, batchId: b };
  }
  async function send(supplierId: string, pendingIds: string[]) {
    const r = await api('POST', '/supplier-returns/pending/send', 'pharmacist', {
      pendingIds,
      supplierId,
      reason: 'Late returns',
      idempotencyKey: randomUUID()
    });
    expect(r.status, r.text).toBe(201);
    return r.body.supplierReturn.id as string;
  }
  /** One shipment of `qty` units at `cost`. */
  const shipment = async (supplierId: string, qty: number, cost: string) => {
    const { pendingId } = await queuedReturn(supplierId, qty, cost);
    return send(supplierId, [pendingId]);
  };

  /** A return made from stock (real API), `qty` units at `cost`. */
  async function stockReturn(supplierId: string, qty: number, cost: string) {
    const p = await createProduct();
    const batchId = await createBatch(p.id, { supplierId, cost });
    const r = await api('POST', '/supplier-returns', 'pharmacist', {
      supplierId, reason: 'Near expiry', items: [{ batchId, quantity: qty }], idempotencyKey: randomUUID()
    });
    expect(r.status, r.text).toBe(201);
    return { id: r.body.supplierReturn.id as string, batchId, body: r.body };
  }
  /** A return as made before this step: it posted its own ledger debit when it was created. */
  async function legacyReturn(supplierId: string, amount: string) {
    const p = await createProduct();
    const batchId = await createBatch(p.id, { supplierId, cost: amount });
    const id = (
      await pool.query(
        `INSERT INTO supplier_returns (supplier_id, return_no, total_amount, reason, processed_by, credit_mode)
         VALUES ($1, $2, $3, 'Legacy', $4, 'immediate') RETURNING id`,
        [supplierId, `OLD-${uniq()}`, amount, ownerId]
      )
    ).rows[0].id as string;
    await pool.query(
      `INSERT INTO supplier_return_items (supplier_return_id, batch_id, quantity, unit_cost, line_total) VALUES ($1, $2, 1, $3, $3)`,
      [id, batchId, amount]
    );
    await pool.query(
      `INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
       SELECT id, 'return_debit', -$2::numeric, outstanding_balance - $2::numeric, 'supplier_return', $3, $4 FROM suppliers WHERE id = $1`,
      [supplierId, amount, id, ownerId]
    );
    return id;
  }
  const writeOff = (id: string, role: Role = 'owner', reason: unknown = 'Supplier refused') =>
    api('POST', `/supplier-returns/${id}/write-off`, role, { reason });
  const awaiting = async (id: string) => (await api('GET', `/suppliers/${id}`, 'pharmacist')).body.supplier.awaitingCredit;

  const noteBody = (supplierId: string, allocations: [string, string][], o: Record<string, unknown> = {}) => ({
    supplierId,
    creditNoteNumber: `CN-${uniq()}`,
    creditNoteDate: today(),
    totalAmount: allocations.reduce((s, [, a]) => s.plus(a), new Decimal(0)).toFixed(2),
    allocations: allocations.map(([supplierReturnId, amount]) => ({ supplierReturnId, amount })),
    idempotencyKey: randomUUID(),
    ...o
  });
  const postNote = (body: unknown, role: Role = 'pharmacist') => api('POST', '/supplier-credit-notes', role, body);
  const singleCredit = (supplierReturnId: string, amount: string) =>
    api('POST', '/supplier-returns/pending/credit', 'owner', { supplierReturnId, amount, reference: 'CN-OLD', idempotencyKey: randomUUID() });
  const balance = async (id: string) =>
    (await pool.query(`SELECT outstanding_balance::text AS b FROM suppliers WHERE id = $1`, [id])).rows[0].b as string;
  const ledger = async (id: string) =>
    (
      await pool.query(
        `SELECT entry_type, amount::text AS amount, balance_after::text AS balance_after, ref_type, ref_id
         FROM supplier_ledger WHERE supplier_id = $1 ORDER BY created_at`,
        [id]
      )
    ).rows;

  // =============================================================================================
  describe('A. supplier credit notes', () => {
    it('one note covers three shipments: ONE ledger entry, items credited, audited, listed', async () => {
      const s = await createSupplier({ balance: '1000.00' });
      const r1 = await shipment(s.id, 2, '7.5000'); // 15.00
      const r2 = await shipment(s.id, 1, '4.2500'); // 4.25
      const r3 = await shipment(s.id, 3, '3.3333'); // 10.00
      expect(await ledger(s.id)).toHaveLength(0);

      const creditable = await api('GET', `/supplier-returns/creditable?supplierId=${s.id}`, 'pharmacist');
      expect(creditable.status).toBe(200);
      expect(creditable.body.totalValueAtCost).toBe('29.25');
      expect(creditable.body.returns.map((r: any) => [r.supplierReturnId, r.valueAtCost])).toEqual([[r1, '15.00'], [r2, '4.25'], [r3, '10.00']]);

      const number = `CN-${uniq()}`;
      const r = await postNote(
        noteBody(s.id, [[r1, '14.10'], [r2, '4.20'], [r3, '10.01']], { creditNoteNumber: `  ${number} `, creditNoteDate: inDays(-3), notes: 'Three parcels' })
      );
      expect(r.status, r.text).toBe(201);
      const note = r.body.creditNote;
      expect(note).toMatchObject({
        supplierId: s.id, supplierName: s.name, creditNoteNumber: number, creditNoteDate: inDays(-3), businessDate: today(),
        totalAmount: '28.31', valueAtCost: '29.25', difference: '-0.94', notes: 'Three parcels', createdBy: 'pharmacist'
      });
      expect(note.allocations.map((a: any) => [a.supplierReturnId, a.allocatedAmount, a.valueAtCost])).toEqual([
        [r1, '14.10', '15.00'], [r2, '4.20', '4.25'], [r3, '10.01', '10.00']
      ]);

      // Exactly one ledger entry for the whole note.
      expect(await ledger(s.id)).toEqual([
        { entry_type: 'return_debit', amount: '-28.31', balance_after: '971.69', ref_type: 'supplier_credit_note', ref_id: note.id }
      ]);
      expect(await balance(s.id)).toBe('971.69');

      // The existing queue view shows each return's share of the credit.
      const queue = await api('GET', '/supplier-returns/pending?status=supplier_credited', 'owner');
      const mine = queue.body.items.filter((i: any) => i.supplierId === s.id);
      expect(mine.map((i: any) => [i.supplierReturnId, i.creditedAmount, i.creditReference, i.creditNoteId]).sort()).toEqual(
        [[r1, '14.10', number, note.id], [r2, '4.20', number, note.id], [r3, '10.01', number, note.id]].sort()
      );
      expect((await api('GET', `/supplier-returns/creditable?supplierId=${s.id}`, 'owner')).body.returns).toEqual([]);

      const audit = await pool.query(`SELECT user_id, before_state, after_state FROM audit_logs WHERE action = 'SUPPLIER_CREDIT_NOTE_CREATED' AND entity_id = $1`, [note.id]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].before_state).toEqual({ outstandingBalance: '1000.00' });
      expect(audit.rows[0].after_state).toMatchObject({ creditNoteNumber: number, totalAmount: '28.31', newOutstandingBalance: '971.69' });
      expect(audit.rows[0].after_state.allocations).toHaveLength(3);

      // List, filters, detail, supplier ledger.
      const list = await api('GET', `/supplier-credit-notes?supplierId=${s.id}&from=${inDays(-3)}&to=${inDays(-3)}`, 'owner');
      expect(list.body).toMatchObject({ total: 1, creditNotes: [{ id: note.id, totalAmount: '28.31' }] });
      expect((await api('GET', `/supplier-credit-notes?supplierId=${s.id}&from=${inDays(-2)}`, 'owner')).body.total).toBe(0);
      expect((await api('GET', `/supplier-credit-notes?limit=1`, 'owner')).body.creditNotes).toHaveLength(1);
      expect((await api('GET', `/supplier-credit-notes?limit=9999`, 'owner')).status).toBe(400);
      expect((await api('GET', `/supplier-credit-notes/${note.id}`, 'owner')).body.creditNote).toEqual(note);
      expect((await api('GET', `/supplier-credit-notes/${randomUUID()}`, 'owner')).status).toBe(404);
      const led = await api('GET', `/suppliers/${s.id}/ledger`, 'owner');
      expect(led.body.ledger[0]).toMatchObject({ refType: 'supplier_credit_note', creditReference: number, creditNoteDate: inDays(-3) });
      const detail = await api('GET', `/suppliers/${s.id}`, 'owner');
      expect(detail.body.supplier.recentLedger[0]).toMatchObject({ refId: note.id, creditReference: number });
    });

    it('a return can never be credited twice: note then single, single then note, note then note', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const r1 = await shipment(s.id, 1, '10.0000');
      const r2 = await shipment(s.id, 1, '8.0000');
      expect((await postNote(noteBody(s.id, [[r1, '10.00']]))).status).toBe(201);
      const viaOld = await singleCredit(r1, '10.00');
      expect([viaOld.status, viaOld.body.error]).toEqual([409, 'ALREADY_CREDITED']);

      expect((await singleCredit(r2, '8.00')).status).toBe(201); // old endpoint still works
      for (const ids of [[r2], [r1]]) {
        const again = await postNote(noteBody(s.id, ids.map((i) => [i, '1.00'] as [string, string])));
        expect([again.status, again.body.error]).toEqual([409, 'ALREADY_CREDITED']);
      }
      expect(await balance(s.id)).toBe('82.00');
      expect((await ledger(s.id)).map((l) => l.ref_type)).toEqual(['supplier_credit_note', 'supplier_return_credit']);
    });

    it('a note and a single credit racing for the same return: exactly one wins', async () => {
      const s = await createSupplier({ balance: '100.00' });
      for (let i = 0; i < 3; i++) {
        const r = await shipment(s.id, 1, '10.0000');
        const before = await balance(s.id);
        const res = await Promise.all([postNote(noteBody(s.id, [[r, '10.00']])), singleCredit(r, '10.00')]);
        expect(res.map((x) => x.status).sort()).toEqual([201, 409]);
        expect(new Decimal(before).minus(await balance(s.id)).toFixed(2)).toBe('10.00');
      }
    });

    it('rejects a wrong supplier, legacy returns, unknown returns and fully written-off shipments', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const other = await createSupplier();
      const r1 = await shipment(s.id, 1, '5.0000');
      const foreign = await shipment(other.id, 1, '5.0000');
      const wrong = await postNote(noteBody(s.id, [[r1, '5.00'], [foreign, '5.00']]));
      expect([wrong.status, wrong.body.error]).toEqual([422, 'SUPPLIER_MISMATCH']);

      const old = await legacyReturn(s.id, '10.00');
      const legacyNote = await postNote(noteBody(s.id, [[old, '10.00']]));
      expect([legacyNote.status, legacyNote.body.error]).toEqual([422, 'ALREADY_POSTED_AT_RETURN']);

      expect((await postNote(noteBody(s.id, [[randomUUID(), '5.00']]))).status).toBe(404);

      const q = await queuedReturn(s.id, 1, '5.0000');
      const refused = await send(s.id, [q.pendingId]);
      expect((await api('POST', `/supplier-returns/pending/${q.pendingId}/write-off`, 'owner', { reason: 'Refused' })).status).toBe(200);
      const none = await postNote(noteBody(s.id, [[refused, '5.00']]));
      expect([none.status, none.body.error]).toEqual([409, 'NOTHING_TO_CREDIT']);

      // Nothing was written by any rejected note.
      expect((await api('GET', `/supplier-credit-notes?supplierId=${s.id}`, 'owner')).body.total).toBe(0);
      expect(await balance(s.id)).toBe('90.00'); // only the legacy return's own posting
    });

    it('value at cost leaves out items written off from a partly refused shipment', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const a = await queuedReturn(s.id, 1, '6.0000');
      const b = await queuedReturn(s.id, 1, '3.0000');
      const ret = await send(s.id, [a.pendingId, b.pendingId]);
      await api('POST', `/supplier-returns/pending/${a.pendingId}/write-off`, 'owner', { reason: 'Refused' });
      const r = await postNote(noteBody(s.id, [[ret, '3.00']]));
      expect(r.body.creditNote).toMatchObject({ totalAmount: '3.00', valueAtCost: '3.00' });
      const st = await pool.query(`SELECT status FROM pending_supplier_returns WHERE id = ANY($1) ORDER BY unit_cost`, [[a.pendingId, b.pendingId]]);
      expect(st.rows.map((x) => x.status)).toEqual(['supplier_credited', 'written_off']);
    });

    it('the same note number cannot be entered twice for a supplier (case and spaces ignored)', async () => {
      const s = await createSupplier();
      const other = await createSupplier();
      const [r1, r2, r3] = [await shipment(s.id, 1, '5.0000'), await shipment(s.id, 1, '5.0000'), await shipment(other.id, 1, '5.0000')];
      const number = `CN-Dup-${uniq()}`;
      expect((await postNote(noteBody(s.id, [[r1, '5.00']], { creditNoteNumber: number }))).status).toBe(201);
      const dup = await postNote(noteBody(s.id, [[r2, '5.00']], { creditNoteNumber: ` ${number.toUpperCase()} ` }));
      expect([dup.status, dup.body.error]).toEqual([409, 'DUPLICATE_CREDIT_NOTE']);
      expect((await postNote(noteBody(other.id, [[r3, '5.00']], { creditNoteNumber: number }))).status).toBe(201);
      // The rejected note left its return creditable.
      expect((await api('GET', `/supplier-returns/creditable?supplierId=${s.id}`, 'owner')).body.returns).toHaveLength(1);
    });

    it('amounts: sum must equal the total exactly in decimals; bad amounts and dates are rejected', async () => {
      const s = await createSupplier({ balance: '1.00' });
      const r1 = await shipment(s.id, 1, '0.1000');
      const r2 = await shipment(s.id, 1, '0.2000');
      const off = await postNote(noteBody(s.id, [[r1, '0.10'], [r2, '0.20']], { totalAmount: '0.31' }));
      expect([off.status, off.body.error]).toEqual([422, 'ALLOCATION_SUM_MISMATCH']);

      for (const bad of [
        { totalAmount: '0.305' },
        { totalAmount: '-0.30' },
        { creditNoteNumber: '   ' },
        { creditNoteDate: '2026-02-30' },
        { allocations: [] },
        { allocations: [{ supplierReturnId: r1, amount: '0.00' }] },
        { allocations: [{ supplierReturnId: r1, amount: '0.15' }, { supplierReturnId: r1, amount: '0.15' }] },
        { idempotencyKey: '' }
      ]) {
        expect((await postNote(noteBody(s.id, [[r1, '0.10'], [r2, '0.20']], bad))).status, JSON.stringify(bad)).toBe(400);
      }
      const future = await postNote(noteBody(s.id, [[r1, '0.10'], [r2, '0.20']], { creditNoteDate: inDays(1) }));
      expect([future.status, future.body.error]).toEqual([422, 'CREDIT_NOTE_DATE_IN_FUTURE']);

      // 0.1 + 0.2 = 0.30 exactly (it is not with JS floats), also when sent as numbers.
      const ok = await api('POST', '/supplier-credit-notes', 'owner', {
        ...noteBody(s.id, []), totalAmount: 0.3, allocations: [{ supplierReturnId: r1, amount: 0.1 }, { supplierReturnId: r2, amount: 0.2 }]
      });
      expect(ok.status, ok.text).toBe(201);
      expect(ok.body.creditNote.totalAmount).toBe('0.30');
      expect(await balance(s.id)).toBe('0.70');
    });

    it('idempotent: same key + payload replays, changed payload conflicts, double submit posts once', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const r1 = await shipment(s.id, 1, '5.0000');
      const r2 = await shipment(s.id, 1, '6.0000');
      const body = noteBody(s.id, [[r1, '5.00'], [r2, '6.00']]);
      const results = await Promise.all(Array.from({ length: 5 }, () => postNote(body)));
      expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
      expect(new Set(results.map((r) => r.body.creditNote.id)).size).toBe(1);

      // Allocation order does not matter; a different amount does.
      expect((await postNote({ ...body, allocations: [...body.allocations].reverse() })).status).toBe(200);
      const changed = await postNote({ ...body, notes: 'changed' });
      expect([changed.status, changed.body.error]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
      expect(await ledger(s.id)).toHaveLength(1);
      expect(await balance(s.id)).toBe('89.00');

      // Two different submissions for the same return: one wins.
      const r3 = await shipment(s.id, 1, '5.0000');
      const race = await Promise.all([postNote(noteBody(s.id, [[r3, '5.00']])), postNote(noteBody(s.id, [[r3, '5.00']]), 'owner')]);
      expect(race.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await balance(s.id)).toBe('84.00');
    });

    it('closed business day blocks a note', async () => {
      const s = await createSupplier();
      const r1 = await shipment(s.id, 1, '5.0000');
      const closed = '2025-05-21';
      const rep = await api('GET', `/day-end/report?date=${closed}`, 'owner');
      if ((await pool.query(`SELECT 1 FROM day_end_closes WHERE business_date = $1`, [closed])).rows.length === 0) {
        const c = await api('POST', '/day-end/close', 'owner', {
          businessDate: closed, openingFloat: Number(rep.body.defaultOpeningFloat), countedCash: Number(rep.body.expectedCash)
        });
        expect(c.status, c.text).toBe(200);
      }
      const spy = vi.spyOn(dateUtils, 'getColomboDateFormatted').mockReturnValue(closed);
      try {
        const r = await postNote(noteBody(s.id, [[r1, '5.00']], { creditNoteDate: closed }));
        expect([r.status, r.body.error]).toEqual([400, 'DAY_CLOSED']);
      } finally {
        spy.mockRestore();
      }
    });

    it('database: tables are append-only, and an unbalanced or unposted note cannot be committed', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const r1 = await shipment(s.id, 1, '5.0000');
      const r2 = await shipment(s.id, 1, '5.0000');
      const id = (await postNote(noteBody(s.id, [[r1, '5.00']]))).body.creditNote.id;
      for (const sql of [
        `UPDATE supplier_credit_notes SET total_amount = 1 WHERE id = '${id}'`,
        `DELETE FROM supplier_credit_notes WHERE id = '${id}'`,
        `UPDATE supplier_credit_note_allocations SET allocated_amount = 1 WHERE credit_note_id = '${id}'`,
        `DELETE FROM supplier_credit_note_allocations WHERE credit_note_id = '${id}'`,
        `TRUNCATE supplier_credit_note_allocations`,
        `TRUNCATE supplier_credit_notes CASCADE`,
        // A later allocation would break sum = total (checked at commit).
        `INSERT INTO supplier_credit_note_allocations (credit_note_id, supplier_return_id, allocated_amount, value_at_cost) VALUES ('${id}', '${r2}', 5, 5)`,
        // A note on its own has no allocations and no ledger entry.
        `INSERT INTO supplier_credit_notes (supplier_id, credit_note_number, credit_note_date, total_amount, business_date, idempotency_key, idempotency_hash, created_by)
         VALUES ('${s.id}', 'RAW-${uniq()}', CURRENT_DATE, 5, CURRENT_DATE, '${randomUUID()}', 'x', '${ownerId}')`,
        // A credit row cannot point at a note that does not cover its return.
        `INSERT INTO supplier_return_credits (supplier_return_id, supplier_id, amount, value_at_cost, reference, business_date, idempotency_key, idempotency_hash, created_by, credit_note_id)
         VALUES ('${r2}', '${s.id}', 5, 5, 'x', CURRENT_DATE, '${randomUUID()}', 'x', '${ownerId}', '${id}')`
      ]) {
        await expect(pool.query(sql), sql.slice(0, 70)).rejects.toThrow();
      }
      // The note cannot be posted to the ledger a second time.
      await expect(
        pool.query(
          `INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
           VALUES ($1, 'return_debit', -5, 90, 'supplier_credit_note', $2, $3)`,
          [s.id, id, ownerId]
        )
      ).rejects.toThrow(/uq_supplier_ledger_credit_note/);
      expect(await balance(s.id)).toBe('95.00');
    });
  });

  // =============================================================================================
  describe('B. near-expiry returns', () => {
    const expiring = (role: Role, qs: string) => api('GET', `/supplier-returns/expiring?${qs}`, role);
    const byBatch = (body: any) => new Map<string, any>(body.items.map((i: any) => [i.batchId, i]));

    it('classifies every boundary, excludes empty and inactive batches, and totals each group', async () => {
      const s = await createSupplier();
      const p = await createProduct();
      const expected: [number, string | null][] = [
        [95, null], [91, null], [90, 'return_window'], [85, 'return_window'], [71, 'return_window'], [70, 'urgent'], [65, 'urgent'],
        [60, 'urgent'], [59, 'past_deadline'], [55, 'past_deadline'], [1, 'past_deadline'], [0, 'expired'], [-1, 'expired']
      ];
      const ids = new Map<string, [number, string | null]>();
      for (const e of expected) ids.set(await createBatch(p.id, { supplierId: s.id, days: e[0], qty: 3, cost: '1.1150' }), e);
      const empty = await createBatch(p.id, { supplierId: s.id, days: 65, qty: 0 });
      const inactive = await createBatch(p.id, { supplierId: s.id, days: 65, active: false });

      const r = await expiring('pharmacist', `supplierId=${s.id}`);
      expect(r.status, r.text).toBe(200);
      const items = byBatch(r.body);
      for (const [id, [days, group]] of ids) {
        expect(items.get(id)?.group ?? null, `${days} days`).toBe(group);
        if (group) expect(items.get(id)).toMatchObject({ daysToExpiry: days, expiryDate: inDays(days), daysToReturnDeadline: days - 60 });
      }
      expect(items.has(empty)).toBe(false);
      expect(items.has(inactive)).toBe(false);
      expect(r.body).toMatchObject({ asOf: today(), total: 11, settings: { startDays: 90, urgentDays: 70, deadlineDays: 60 } });
      // 3 x 1.1150 = 3.345 per batch; groups round once: 9 x 1.115 = 10.035 -> 10.04.
      expect(r.body.groups).toEqual({
        return_window: { batchCount: 3, quantity: '9.00', valueAtCost: '10.04' },
        urgent: { batchCount: 3, quantity: '9.00', valueAtCost: '10.04' },
        past_deadline: { batchCount: 3, quantity: '9.00', valueAtCost: '10.04' },
        expired: { batchCount: 2, quantity: '6.00', valueAtCost: '6.69' }
      });
      const first = r.body.items[0];
      expect(first).toMatchObject({
        productName: p.name, quantity: '3.00', unitCost: '1.1150', valueAtCost: '3.35', supplierId: s.id, supplierName: s.name,
        supplierMissing: false, usesSupplierOverride: false, supplierReturnOpen: false, quantityAlreadyReturned: '0.00'
      });

      const urgent = await expiring('owner', `supplierId=${s.id}&group=urgent&limit=2&offset=1`);
      expect(urgent.body).toMatchObject({ total: 3, limit: 2, offset: 1 });
      expect(urgent.body.items.map((i: any) => i.daysToExpiry)).toEqual([65, 70]);
      for (const bad of ['group=soon', 'limit=0', 'limit=501', 'offset=-1', 'supplierId=abc']) {
        expect((await expiring('owner', bad)).status, bad).toBe(400);
      }
    });

    it('the day changes at Colombo midnight, not UTC', async () => {
      const s = await createSupplier();
      const p = await createProduct();
      await createBatch(p.id, { supplierId: s.id, days: 90 });
      const d = today();
      // 23:59:59 in Colombo today is 18:29:59 UTC; one second later it is tomorrow in Colombo.
      const before = await getExpiringStock({ supplierId: s.id, now: new Date(`${d}T23:59:59+05:30`) });
      expect([before.asOf, before.items[0].daysToExpiry, before.items[0].group]).toEqual([d, 90, 'return_window']);
      const after = await getExpiringStock({ supplierId: s.id, now: new Date(new Date(`${d}T23:59:59+05:30`).getTime() + 1000) });
      expect([after.asOf, after.items[0].daysToExpiry]).toEqual([addDays(d, 1), 89]);
      // 00:30 Colombo today is still yesterday in UTC.
      const early = await getExpiringStock({ supplierId: s.id, now: new Date(`${d}T00:30:00+05:30`) });
      expect([early.asOf, early.items[0].daysToExpiry]).toEqual([d, 90]);
    });

    it('per-supplier override moves the whole window; a batch without supplier uses the global one and is flagged', async () => {
      const p = await createProduct();
      const strict = await createSupplier({ deadline: 90, start: 120 }); // urgent = 90 + (70 - 60) = 100
      const lenient = await createSupplier({ deadline: 30 }); // urgent 40, start 90
      const groupsFor = async (supplierId: string, days: number[]) => {
        for (const n of days) await createBatch(p.id, { supplierId, days: n });
        const r = await expiring('owner', `supplierId=${supplierId}`);
        expect(r.body.items.every((i: any) => i.usesSupplierOverride)).toBe(true);
        return Object.fromEntries(r.body.items.map((i: any) => [i.daysToExpiry, i.group]));
      };
      expect(await groupsFor(strict.id, [121, 120, 101, 100, 90, 89])).toEqual({
        120: 'return_window', 101: 'return_window', 100: 'urgent', 90: 'urgent', 89: 'past_deadline'
      });
      expect(await groupsFor(lenient.id, [90, 59, 41, 40, 30, 29])).toEqual({
        90: 'return_window', 59: 'return_window', 41: 'return_window', 40: 'urgent', 30: 'urgent', 29: 'past_deadline'
      });

      const orphan = await createBatch(p.id, { supplierId: null, days: 65 });
      const none = await expiring('owner', 'supplierId=none&limit=500');
      expect(none.body.items.every((i: any) => i.supplierMissing)).toBe(true);
      expect(byBatch(none.body).get(orphan)).toMatchObject({ supplierName: null, group: 'urgent', supplierMissing: true });
    });

    it('supplier override: owner only, validated, audited, can be cleared', async () => {
      const s = await createSupplier();
      const put = (role: Role, body: unknown) => api('PUT', `/suppliers/${s.id}`, role, body);
      expect((await put('pharmacist', { returnDeadlineDays: 45 })).status).toBe(403);
      expect((await put('pharmacist', { phone: '011' })).status).toBe(200);
      for (const bad of [{ returnDeadlineDays: 0 }, { returnDeadlineDays: 1.5 }, { returnDeadlineDays: 90 }, { returnWindowStartDays: 60 }, { returnDeadlineDays: 50, returnWindowStartDays: 50 }]) {
        expect((await put('owner', bad)).status, JSON.stringify(bad)).toBe(400);
      }
      expect((await put('owner', { returnDeadlineDays: 100, returnWindowStartDays: 130 })).status).toBe(200);
      expect((await api('GET', `/suppliers/${s.id}`, 'owner')).body.supplier).toMatchObject({ returnDeadlineDays: 100, returnWindowStartDays: 130 });
      expect((await put('owner', { returnWindowStartDays: null })).status).toBe(400); // 90 global start < 100
      expect((await put('owner', { returnDeadlineDays: null, returnWindowStartDays: null })).status).toBe(200);
      const made = await api('POST', '/suppliers', 'owner', { name: `S8D New ${uniq()}`, returnDeadlineDays: 45 });
      expect(made.status).toBe(201);
      expect(made.body.supplier.return_deadline_days).toBe(45);
      expect((await api('POST', '/suppliers', 'pharmacist', { name: 'x', returnDeadlineDays: 45 })).status).toBe(403);
    });

    it('settings: start > urgent >= deadline >= 1, owner only, audited, used by the list', async () => {
      const put = (role: Role, key: string, value: unknown) => api('PUT', `/settings/supplier_return_${key}_days`, role, { value });
      expect(validateReturnWindow({ startDays: 90, urgentDays: 60, deadlineDays: 60 })).toBeNull();
      expect(validateReturnWindow({ startDays: 2, urgentDays: 1, deadlineDays: 1 })).toBeNull();
      expect(validateReturnWindow({ startDays: 2, urgentDays: 1, deadlineDays: 0 })).toMatch(/at least 1/);

      expect((await put('pharmacist', 'urgent', { days: 75 })).status).toBe(403);
      for (const [key, days] of [['window_start', 70], ['urgent', 90], ['urgent', 59], ['deadline', 71]] as const) {
        const r = await put('owner', key, { days });
        expect([r.status, r.body.error], `${key}=${days}`).toEqual([400, 'INVALID_RETURN_WINDOW']);
      }
      for (const value of [{ days: 0 }, { days: 65.5 }, { days: '65' }, { days: 65, x: 1 }, 65]) {
        expect((await put('owner', 'urgent', value)).status, JSON.stringify(value)).toBe(400);
      }

      const s = await createSupplier();
      const p = await createProduct();
      await createBatch(p.id, { supplierId: s.id, days: 75 });
      const group = async () => (await expiring('owner', `supplierId=${s.id}`)).body.items[0].group;
      expect(await group()).toBe('return_window');
      try {
        expect((await put('owner', 'urgent', { days: 80 })).status).toBe(200);
        expect(await group()).toBe('urgent');
        const audit = await pool.query(
          `SELECT after_state FROM audit_logs WHERE action = 'SETTING_UPDATED' AND entity_id = 'supplier_return_urgent_days' ORDER BY created_at DESC LIMIT 1`
        );
        expect(audit.rows[0].after_state.value).toEqual({ days: 80 });
        // Two edits that are each valid alone but not together: one is refused.
        const race = await Promise.all([put('owner', 'deadline', { days: 80 }), put('owner', 'urgent', { days: 61 })]);
        expect(race.map((r) => r.status).sort()).toEqual([200, 400]);
      } finally {
        await put('owner', 'deadline', { days: 60 });
        expect((await put('owner', 'urgent', { days: 70 })).status).toBe(200);
      }
    });

    it('flags an open supplier return, and a stock return from the list reduces stock through the existing flow', async () => {
      const s = await createSupplier({ balance: '500.00' });
      const q = await queuedReturn(s.id, 1, '5.0000');
      await pool.query(`UPDATE batches SET expiry_date = $2 WHERE id = $1`, [q.batchId, inDays(65)]);
      const row = async () => byBatch((await expiring('owner', `supplierId=${s.id}`)).body).get(q.batchId);
      expect(await row()).toMatchObject({ supplierReturnOpen: true, quantity: '10.00' });
      const ret = await send(s.id, [q.pendingId]);
      expect((await row()).supplierReturnOpen).toBe(true);
      expect((await postNote(noteBody(s.id, [[ret, '5.00']]))).status).toBe(201);
      expect((await row()).supplierReturnOpen).toBe(false);

      const back = (quantity: number) =>
        api('POST', '/supplier-returns', 'pharmacist', {
          supplierId: s.id, reason: 'Near expiry', items: [{ batchId: q.batchId, quantity }], idempotencyKey: randomUUID()
        });
      expect((await back(4)).status).toBe(201);
      expect(await row()).toMatchObject({ quantity: '6.00', quantityAlreadyReturned: '4.00', supplierReturnOpen: true });
      expect((await back(6)).status).toBe(201);
      expect(await row()).toBeUndefined();
      expect(await balance(s.id)).toBe('495.00'); // 500 - 5 (note); the two stock returns wait for their credit
      expect(await awaiting(s.id)).toEqual({ returnCount: 2, valueAtCost: '50.00' });
    });

    it('selling is not blocked: FEFO still sells past-deadline, urgent and same-day-expiry stock first', async () => {
      const s = await createSupplier();
      const p = await createProduct();
      const d0 = await createBatch(p.id, { supplierId: s.id, days: 0, qty: 2 });
      const d55 = await createBatch(p.id, { supplierId: s.id, days: 55, qty: 2 });
      const d65 = await createBatch(p.id, { supplierId: s.id, days: 65, qty: 2 });
      const d400 = await createBatch(p.id, { supplierId: s.id, days: 400, qty: 2 });
      const r = await api('POST', '/sales', 'cashier', {
        idempotencyKey: randomUUID(), items: [{ productId: p.id, quantity: 5 }], payments: [{ type: 'cash', amount: 100 }], tenderedAmount: 100
      });
      expect(r.status, r.text).toBe(201);
      const left = await pool.query(`SELECT id, current_quantity::text AS q FROM batches WHERE product_id = $1`, [p.id]);
      expect(Object.fromEntries(left.rows.map((x) => [x.id, x.q]))).toEqual({ [d0]: '0.00', [d55]: '0.00', [d65]: '1.00', [d400]: '2.00' });

      // A batch that expired yesterday is never sold, for any role.
      const gone = await createProduct();
      await createBatch(gone.id, { supplierId: s.id, days: -1, qty: 2 });
      for (const role of ['cashier', 'owner'] as const) {
        const refused = await api('POST', '/sales', role, {
          idempotencyKey: randomUUID(), items: [{ productId: gone.id, quantity: 1 }], payments: [{ type: 'cash', amount: 20 }], tenderedAmount: 20
        });
        expect([refused.status, refused.body.error]).toEqual([400, 'INSUFFICIENT_STOCK']);
      }
    });

    it('summary and stock valuation count returnable stock the same way', async () => {
      const before = await getStockValuation();
      const s = await createSupplier();
      const p = await createProduct();
      for (const days of [85, 65, 55, -1]) await createBatch(p.id, { supplierId: s.id, days, qty: 1, cost: '2.5000' });
      const sum = await api('GET', '/supplier-returns/expiring/summary', 'pharmacist');
      expect(sum.status).toBe(200);
      const after = await getStockValuation();
      expect(sum.body.badgeCount).toBe(sum.body.groups.return_window.batchCount + sum.body.groups.urgent.batchCount);
      expect(after.expiryReturnWindow.batchCount).toBe(sum.body.badgeCount);
      expect(after.expiryReturnWindow.urgentCount).toBe(sum.body.urgentCount);
      expect(after.expiryReturnWindow.batchCount - before.expiryReturnWindow.batchCount).toBe(2);
      expect(new Decimal(after.expiryReturnWindow.valueAtCost).minus(before.expiryReturnWindow.valueAtCost).toFixed(2)).toBe('5.00');
    });
  });

  // =============================================================================================
  describe('C. returns from stock wait for the credit', () => {
    it('a new return takes the stock at once but leaves the supplier balance alone', async () => {
      const s = await createSupplier({ balance: '500.00' });
      const r = await stockReturn(s.id, 4, '12.5000');
      expect(r.body.message).toMatch(/balance will reduce when the credit note is recorded/);
      expect(r.body.supplierReturn).toMatchObject({
        source: 'stock', creditMode: 'await_credit', creditStatus: 'awaiting_credit', totalAmount: '50.00', credit: null, writeOff: null
      });
      const stock = await pool.query(`SELECT current_quantity::text AS q FROM batches WHERE id = $1`, [r.batchId]);
      expect(stock.rows[0].q).toBe('6.00');
      const mv = await pool.query(`SELECT movement_type, qty_change::text AS q FROM stock_movements WHERE ref_type = 'supplier_return' AND ref_id = $1`, [r.id]);
      expect(mv.rows).toEqual([{ movement_type: 'supplier_return', q: '-4.00' }]);

      expect(await ledger(s.id)).toEqual([]);
      expect(await balance(s.id)).toBe('500.00');
      const audit = await pool.query(`SELECT after_state FROM audit_logs WHERE action = 'SUPPLIER_RETURN' AND entity_id = $1`, [r.id]);
      expect(audit.rows[0].after_state).toMatchObject({ ledgerPosted: false, status: 'awaiting_credit', totalAmount: '50.00' });

      // Shown apart from the payable on the list, the detail and the ledger page.
      const expected = { returnCount: 1, valueAtCost: '50.00' };
      expect((await api('GET', `/suppliers/${s.id}`, 'owner')).body.supplier).toMatchObject({ outstandingBalance: '500.00', awaitingCredit: expected });
      expect((await api('GET', `/suppliers?search=${encodeURIComponent(s.name)}`, 'owner')).body.suppliers[0]).toMatchObject({ outstandingBalance: '500.00', awaitingCredit: expected });
      expect((await api('GET', `/suppliers/${s.id}/ledger`, 'owner')).body).toMatchObject({ total: 0, awaitingCredit: expected });
      expect((await api('GET', `/suppliers/${s.id}/dues`, 'owner')).body.supplier.outstandingBalance).toBe('500.00');
    });

    it('a credit for a different amount than cost posts the confirmed amount and keeps the difference (both paths)', async () => {
      const s = await createSupplier({ balance: '500.00' });
      const a = await stockReturn(s.id, 4, '12.5000'); // 50.00
      const b = await stockReturn(s.id, 2, '10.0000'); // 20.00
      const note = await postNote(noteBody(s.id, [[a.id, '44.25']]));
      expect(note.status, note.text).toBe(201);
      expect(note.body.creditNote).toMatchObject({ totalAmount: '44.25', valueAtCost: '50.00', difference: '-5.75' });
      expect(note.body.creditNote.allocations[0]).toMatchObject({ source: 'stock', difference: '-5.75' });
      expect(await balance(s.id)).toBe('455.75');
      expect(await awaiting(s.id)).toEqual({ returnCount: 1, valueAtCost: '20.00' });

      const single = await singleCredit(b.id, '21.00');
      expect(single.status, single.text).toBe(201);
      expect(single.body.supplierReturn).toMatchObject({ creditStatus: 'credited', credit: { amount: '21.00', valueAtCost: '20.00', difference: '1.00', creditNoteId: null } });
      expect(await balance(s.id)).toBe('434.75');
      expect(await awaiting(s.id)).toEqual({ returnCount: 0, valueAtCost: '0.00' });
      expect((await ledger(s.id)).map((l) => [l.ref_type, l.amount, l.balance_after])).toEqual([
        ['supplier_credit_note', '-44.25', '455.75'], ['supplier_return_credit', '-21.00', '434.75']
      ]);
      const stored = await pool.query(`SELECT amount::text AS a, value_at_cost::text AS c FROM supplier_return_credits WHERE supplier_id = $1 ORDER BY created_at`, [s.id]);
      expect(stored.rows).toEqual([{ a: '44.25', c: '50.00' }, { a: '21.00', c: '20.00' }]);
    });

    it('one note can mix late customer returns and stock returns: one ledger entry', async () => {
      const s = await createSupplier({ balance: '1000.00' });
      const late = await shipment(s.id, 2, '7.5000'); // 15.00
      const stock = await stockReturn(s.id, 3, '20.0000'); // 60.00
      const list = await api('GET', `/supplier-returns/creditable?supplierId=${s.id}`, 'pharmacist');
      expect(list.body.totalValueAtCost).toBe('75.00');
      expect(list.body.returns.map((r: any) => [r.supplierReturnId, r.source, r.valueAtCost])).toEqual([[late, 'pending_queue', '15.00'], [stock.id, 'stock', '60.00']]);
      expect(await awaiting(s.id)).toEqual({ returnCount: 2, valueAtCost: '75.00' });

      const r = await postNote(noteBody(s.id, [[late, '15.00'], [stock.id, '55.50']]));
      expect(r.status, r.text).toBe(201);
      expect(r.body.creditNote).toMatchObject({ totalAmount: '70.50', valueAtCost: '75.00', difference: '-4.50' });
      expect(await ledger(s.id)).toEqual([
        { entry_type: 'return_debit', amount: '-70.50', balance_after: '929.50', ref_type: 'supplier_credit_note', ref_id: r.body.creditNote.id }
      ]);
      const statuses = await api('GET', `/supplier-returns?supplierId=${s.id}&creditStatus=credited`, 'owner');
      expect(statuses.body).toMatchObject({ total: 2 });
      expect(statuses.body.supplierReturns.map((x: any) => x.id).sort()).toEqual([late, stock.id].sort());
      const q = await pool.query(`SELECT status FROM pending_supplier_returns WHERE supplier_return_id = $1`, [late]);
      expect(q.rows).toEqual([{ status: 'supplier_credited' }]);
    });

    it('legacy immediate returns can never be credited or written off, on any path or in the database', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const old = await legacyReturn(s.id, '10.00');
      const fresh = await stockReturn(s.id, 1, '5.0000');
      expect(await balance(s.id)).toBe('90.00');
      expect((await api('GET', `/supplier-returns/creditable?supplierId=${s.id}`, 'owner')).body.returns.map((r: any) => r.supplierReturnId)).toEqual([fresh.id]);
      expect(await awaiting(s.id)).toEqual({ returnCount: 1, valueAtCost: '5.00' });

      for (const r of [
        await postNote(noteBody(s.id, [[old, '10.00']])),
        await postNote(noteBody(s.id, [[fresh.id, '5.00'], [old, '10.00']])),
        await singleCredit(old, '10.00'),
        await writeOff(old)
      ]) expect([r.status, r.body.error]).toEqual([422, 'ALREADY_POSTED_AT_RETURN']);
      const listed = await api('GET', `/supplier-returns?supplierId=${s.id}&creditStatus=credited_at_return`, 'owner');
      expect(listed.body.supplierReturns).toMatchObject([{ id: old, creditMode: 'immediate', credit: null }]);

      for (const [sql, message] of [
        [`INSERT INTO supplier_return_credits (supplier_return_id, supplier_id, amount, value_at_cost, reference, business_date, idempotency_key, idempotency_hash, created_by)
          VALUES ('${old}', '${s.id}', 10, 10, 'x', CURRENT_DATE, '${randomUUID()}', 'x', '${ownerId}')`, /already reduced/],
        [`UPDATE supplier_returns SET credit_mode = 'await_credit' WHERE id = '${old}'`, /cannot change/],
        [`UPDATE supplier_returns SET credit_mode = 'immediate' WHERE id = '${fresh.id}'`, /cannot change/],
        // What an API build from before this step would do after creating its return.
        [`INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
          VALUES ('${s.id}', 'return_debit', -5, 85, 'supplier_return', '${fresh.id}', '${ownerId}')`, /only when the supplier credit is recorded/]
      ] as const) await expect(pool.query(sql), sql.slice(0, 60)).rejects.toThrow(message);
      expect(await balance(s.id)).toBe('90.00');
      expect(await ledger(s.id)).toHaveLength(1);
    });

    it('a stock return is credited once on every path, also when the paths race', async () => {
      const s = await createSupplier({ balance: '300.00' });
      const viaNote = await stockReturn(s.id, 1, '10.0000');
      const viaSingle = await stockReturn(s.id, 1, '10.0000');
      expect((await postNote(noteBody(s.id, [[viaNote.id, '10.00']]))).status).toBe(201);
      expect((await singleCredit(viaSingle.id, '10.00')).status).toBe(201);
      for (const id of [viaNote.id, viaSingle.id]) {
        for (const r of [await postNote(noteBody(s.id, [[id, '10.00']])), await singleCredit(id, '10.00'), await writeOff(id)]) {
          expect([r.status, r.body.error]).toEqual([409, 'ALREADY_CREDITED']);
        }
      }
      expect(await balance(s.id)).toBe('280.00');

      for (let i = 0; i < 3; i++) {
        const r = await stockReturn(s.id, 1, '10.0000');
        const before = await balance(s.id);
        const res = await Promise.all([postNote(noteBody(s.id, [[r.id, '10.00']])), singleCredit(r.id, '10.00'), writeOff(r.id)]);
        expect(res.filter((x) => x.status < 300), res.map((x) => x.text).join()).toHaveLength(1);
        expect(new Decimal(before).minus(await balance(s.id)).toFixed(2)).toBe(res[2].status === 200 ? '0.00' : '10.00');
      }

      // A double click on the single-credit form posts once and answers both.
      const d = await stockReturn(s.id, 1, '10.0000');
      const before = await balance(s.id);
      const body = { supplierReturnId: d.id, amount: '9.00', reference: 'CN-D', idempotencyKey: randomUUID() };
      const twice = await Promise.all([1, 2, 3].map(() => api('POST', '/supplier-returns/pending/credit', 'owner', body)));
      expect(twice.map((x) => x.status).sort()).toEqual([200, 200, 201]);
      expect(new Decimal(before).minus(await balance(s.id)).toFixed(2)).toBe('9.00');
    });

    it('write-off: owner only, reason required, audited, no ledger entry, final and append-only', async () => {
      const s = await createSupplier({ balance: '100.00' });
      const r = await stockReturn(s.id, 2, '6.0000');
      expect((await writeOff(r.id, 'pharmacist')).status).toBe(403);
      expect((await writeOff(r.id, 'cashier')).status).toBe(403);
      const noReason = await writeOff(r.id, 'owner', '  ');
      expect([noReason.status, noReason.body.error]).toEqual([400, 'REASON_REQUIRED']);
      expect((await writeOff(randomUUID())).status).toBe(404);
      const queue = await shipment(s.id, 1, '5.0000');
      const wrong = await writeOff(queue);
      expect([wrong.status, wrong.body.error]).toEqual([422, 'NOT_A_STOCK_RETURN']);

      const ok = await writeOff(r.id);
      expect(ok.status, ok.text).toBe(200);
      expect(ok.body.supplierReturn).toMatchObject({
        creditStatus: 'written_off', credit: null, writeOff: { reason: 'Supplier refused', valueAtCost: '12.00', businessDate: today(), writtenOffBy: 'admin' }
      });
      expect((await writeOff(r.id)).status).toBe(200); // repeat: same answer, nothing written again
      const audit = await pool.query(`SELECT after_state FROM audit_logs WHERE action = 'SUPPLIER_RETURN_WRITTEN_OFF' AND entity_id = $1`, [r.id]);
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0].after_state).toMatchObject({ reason: 'Supplier refused', valueAtCost: '12.00', ledgerPosted: false });
      expect(await ledger(s.id)).toEqual([]);
      expect(await balance(s.id)).toBe('100.00');
      expect(await awaiting(s.id)).toEqual({ returnCount: 1, valueAtCost: '5.00' }); // the queue shipment

      for (const res of [await postNote(noteBody(s.id, [[r.id, '12.00']])), await singleCredit(r.id, '12.00')]) {
        expect([res.status, res.body.error]).toEqual([409, 'NOTHING_TO_CREDIT']);
      }
      for (const sql of [
        `UPDATE supplier_return_write_offs SET reason = 'x' WHERE supplier_return_id = '${r.id}'`,
        `DELETE FROM supplier_return_write_offs WHERE supplier_return_id = '${r.id}'`,
        `TRUNCATE supplier_return_write_offs`,
        `INSERT INTO supplier_return_credits (supplier_return_id, supplier_id, amount, value_at_cost, reference, business_date, idempotency_key, idempotency_hash, created_by)
         VALUES ('${r.id}', '${s.id}', 1, 1, 'x', CURRENT_DATE, '${randomUUID()}', 'x', '${ownerId}')`
      ]) await expect(pool.query(sql), sql.slice(0, 60)).rejects.toThrow();
    });

    it('creating a return is idempotent, counted for the badge, and an invalid filter is refused', async () => {
      const s = await createSupplier({ balance: '50.00' });
      const p = await createProduct();
      const batchId = await createBatch(p.id, { supplierId: s.id });
      const count = async () => (await api('GET', '/supplier-returns/pending/count', 'pharmacist')).body.stockReturnsAwaitingCredit as number;
      const before = await count();
      const body = { supplierId: s.id, reason: 'x', items: [{ batchId, quantity: 1 }], idempotencyKey: randomUUID() };
      const first = await api('POST', '/supplier-returns', 'owner', body);
      const again = await api('POST', '/supplier-returns', 'owner', body);
      expect([first.status, again.status]).toEqual([201, 200]);
      expect(again.body.supplierReturn).toEqual(first.body.supplierReturn);
      const changed = await api('POST', '/supplier-returns', 'owner', { ...body, reason: 'y' });
      expect([changed.status, changed.body.error]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
      expect(await count()).toBe(before + 1);
      const page = await api('GET', `/supplier-returns?supplierId=${s.id}&source=stock&creditStatus=awaiting_credit&limit=1`, 'owner');
      expect(page.body).toMatchObject({ total: 1, supplierReturns: [{ id: first.body.supplierReturn.id, processedBy: 'admin' }] });
      expect((await api('GET', '/supplier-returns?creditStatus=nope', 'owner')).status).toBe(400);
    });
  });

  // =============================================================================================
  it('cashier gets 403 (and no data) on every new endpoint; no token gets 401', async () => {
    for (const [method, path] of [
      ['POST', '/supplier-credit-notes'],
      ['POST', '/supplier-returns'],
      ['POST', `/supplier-returns/${randomUUID()}/write-off`],
      ['POST', '/supplier-returns/pending/credit'],
      ['GET', '/supplier-returns'],
      ['GET', '/supplier-credit-notes'],
      ['GET', `/supplier-credit-notes/${randomUUID()}`],
      ['GET', `/supplier-returns/creditable?supplierId=${randomUUID()}`],
      ['GET', '/supplier-returns/expiring'],
      ['GET', '/supplier-returns/expiring/summary']
    ]) {
      const r = await api(method, path, 'cashier', method === 'POST' ? {} : undefined);
      expect(r.status, path).toBe(403);
      expect(Object.keys(r.body).sort()).toEqual(['error', 'message']);
      expect((await request(method, `/api/v1${path}`, {}, method === 'POST' ? {} : undefined)).status, path).toBe(401);
    }
  });

  // =============================================================================================
  describe('internal expiry alerts', () => {
    const get = (headers: Record<string, string> = { Authorization: `Bearer ${AGENT_TOKEN}` }, qs = '') =>
      request('GET', `/api/internal/reports/expiry-alerts${qs}`, headers);

    it('same guards as the monthly endpoint', async () => {
      expect((await get({})).status).toBe(401);
      expect((await get({ Authorization: 'Bearer wrong' })).status).toBe(401);
      expect((await get({ Authorization: `Bearer ${tokens.owner}` })).status).toBe(401); // a user JWT
      expect((await get(undefined, '?limit=5')).status).toBe(400);
      process.env.AGENT_SERVICE_TOKEN = '';
      expect((await get()).status).toBe(503);
      process.env.AGENT_SERVICE_TOKEN = AGENT_TOKEN;

      const saved = app.get('trust proxy');
      app.set('trust proxy', true);
      try {
        const auth = { Authorization: `Bearer ${AGENT_TOKEN}` };
        expect((await get({ ...auth, 'X-Forwarded-For': '8.8.8.8' })).status).toBe(403);
        const statuses = [];
        for (let i = 0; i < 31; i++) statuses.push((await get({ ...auth, 'X-Forwarded-For': '10.9.8.7', 'x-enforce-rate-limit': '1' })).status);
        expect(statuses.slice(0, 30).every((x) => x === 200)).toBe(true);
        expect(statuses[30]).toBe(429);
      } finally {
        app.set('trust proxy', saved);
      }
    });

    it('returns totals and a capped list ordered by urgency, with only the contract fields, and audits', async () => {
      const s = await createSupplier();
      const p = await createProduct();
      await createBatch(p.id, { supplierId: s.id, days: 60, qty: 4, cost: '2.2500' });
      // More expired stock than the cap must not hide what can still be returned.
      for (let i = 0; i < 52; i++) await createBatch(p.id, { supplierId: s.id, days: -5, qty: 1 });
      const auditCount = async () =>
        (await pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'INTERNAL_REPORT_ACCESSED' AND entity_id = 'expiry-alerts'`)).rows[0].n;
      const n = await auditCount();
      const r = await get();
      expect(r.status, r.text).toBe(200);
      expect(await auditCount()).toBe(n + 1);
      expect(Object.keys(r.body)).toEqual(['asOf', 'currency', 'timezone', 'settings', 'groups', 'itemLimit', 'totalItems', 'items']);
      expect(r.body).toMatchObject({ asOf: today(), itemLimit: 50, settings: { startDays: 90, urgentDays: 70, deadlineDays: 60 } });
      expect(r.body.items).toHaveLength(50);
      expect(r.body.totalItems).toBeGreaterThan(52);
      expect(r.body.totalItems).toBe(Object.values(r.body.groups).reduce((a: number, g: any) => a + g.batchCount, 0));
      const mine = r.body.items.find((i: any) => i.supplierName === s.name && i.group === 'urgent');
      expect(mine).toEqual({
        group: 'urgent', productName: p.name, batchNo: expect.any(String), expiryDate: inDays(60), daysToExpiry: 60,
        daysToReturnDeadline: 0, quantity: '4.00', valueAtCost: '9.00', supplierName: s.name, supplierReturnOpen: false
      });
      const order = ['urgent', 'return_window', 'past_deadline', 'expired'];
      const ranks = r.body.items.map((i: any) => order.indexOf(i.group));
      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
      expect(r.text).not.toMatch(/phone|customer|balance|supplierId|batchId/i);
    });

    it('the monthly payload keeps its exact shape (the agent forbids extra fields)', async () => {
      const m: any = await buildMonthlyReport('2025-03');
      expect(Object.keys(m)).toEqual([
        'month', 'previousMonth', 'period', 'previousPeriod', 'isCurrentMonth', 'currency', 'timezone', 'sales', 'topProducts',
        'categories', 'inventoryRisk', 'slowMovers', 'creditOutstanding', 'supplierDues'
      ]);
      expect(Object.keys(m.inventoryRisk)).toEqual(['asOf', 'expiring', 'cumulative', 'expired', 'lowStock']);
      expect(JSON.stringify(m)).not.toMatch(/expiryReturnWindow|creditNote/);
    });
  });
});
