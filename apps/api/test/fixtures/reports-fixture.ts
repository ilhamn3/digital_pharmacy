/**
 * Hand-calculated report fixture (February 2024, Asia/Colombo).
 *
 * Call inside a transaction that the test rolls back. It writes through the real tables and
 * triggers (stock via stock_movements, credit via customer_ledger), so every row is valid.
 *
 * Products and batches (costs are the sale-time snapshot):
 *   TAB  pack 10   B1 cost 2.5000  mrp 5.00 | B2 cost 3.1234 mrp 5.00
 *   BOX  pack 30   B3 cost 33.3333 mrp 45.00 (a 1000.00 box of 30 units)
 *
 * Sales (Colombo time):
 *   S1 2024-02-10 10:00  TAB 10 x B1 = 50.00, BOX 7 x B3 = 315.00, bill discount 15.00 -> 350.00 cash
 *                        COGS 25.0000 + 233.3331
 *   S2 2024-02-10 11:00  TAB 4 x B1 = 20.00 + 6 x B2 = 30.00, tax 5.00 -> 55.00 card
 *                        COGS 10.0000 + 18.7404
 *   S3 2024-02-11 12:00  TAB 20 x B2 = 100.00 cash, VOIDED (must never count)
 *   S4 2024-02-12 09:00  BOX 3 x B3 = 135.00 full credit           COGS 99.9999
 *   S5 2024-02-15 00:30  TAB 2 x B1 = 10.00 cash (2024-02-14 19:00 UTC)  COGS 5.0000
 *   S6-S8 2024-02-20     BOX 1 x B3 = 45.00 cash, three bills       COGS 33.3333 each
 *
 * Returns (by return business date):
 *   R1 2024-02-13  S1, BOX 2 units, value 87.00, restocked   -> returned COGS 66.6666
 *   R2 2024-02-14  S2, TAB 1 unit from B2, value 5.00, damaged (not restocked) -> returned COGS 0
 *   R3 2024-03-02  S5, TAB 1 unit from B1, value 5.00, restocked (outside February)
 *
 * February totals (2024-02-01 .. 2024-02-29):
 *   grossSales   350 + 50 + 135 + 10 + 45*3              = 680.00
 *   returns      87 + 5                                   =  92.00
 *   netSales                                              = 588.00
 *   cogsBefore   ROUND(492.0733) = 492.07   (per-line rounding would give 492.06)
 *   returnedCogs ROUND(66.6666)  =  66.67
 *   cogs         492.07 - 66.67                           = 425.40
 *   grossProfit  588.00 - 425.40                          = 162.60
 *   margin       162.60 / 588.00                          = 27.65 %
 *   billCount    S1 S2 S4 S5 S6 S7 S8                     = 7
 *   averageBill  588.00 / 7                               =  84.00
 *   tax                                                   =   5.00
 */
import Decimal from 'decimal.js';
import { PoolClient } from 'pg';

export const FIXTURE_PERIOD = { from: '2024-02-01', to: '2024-02-29' };

export const FIXTURE_FEBRUARY = {
  grossSales: '680.00',
  returns: '92.00',
  netSales: '588.00',
  cogs: '425.40',
  cogsBeforeReturns: '492.07',
  returnedCogs: '66.67',
  grossProfit: '162.60',
  marginPercent: '27.65',
  billCount: 7,
  averageBill: '84.00',
  taxCollected: '5.00'
};

/** Colombo wall-clock time -> UTC Date (Asia/Colombo is fixed UTC+05:30). */
export function colombo(date: string, time: string): Date {
  return new Date(`${date}T${time}:00+05:30`);
}

interface Line {
  batch: string;
  qty: number;
  discount?: string;
}

export interface ReportFixture {
  users: { owner: string; pharmacist: string; cashier: string };
  products: { tab: string; box: string };
  batches: { b1: string; b2: string; b3: string };
  customer: string;
  sales: Record<string, string>;
}

export async function createReportFixture(c: PoolClient): Promise<ReportFixture> {
  await c.query('SET CONSTRAINTS ALL DEFERRED');
  const users = (await c.query(`SELECT DISTINCT ON (role) id, role FROM users WHERE is_active ORDER BY role, created_at`)).rows;
  const u = Object.fromEntries(users.map((r: any) => [r.role, r.id])) as Record<string, string>;
  const owner = u.owner;
  const pharmacist = u.pharmacist;
  const cashier = u.cashier;
  if (!owner || !pharmacist || !cashier) throw new Error('fixture needs owner, pharmacist and cashier users');

  const opening = colombo('2024-01-02', '08:00');

  const product = async (code: string, packSize: number, category: string) =>
    (
      await c.query(
        `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, is_rx_required, reorder_level, created_at)
         VALUES ($1, $1, $2, $3, 'tablet', $4, false, 10, $5) RETURNING id`,
        [`Report Fixture ${code}`, `RPTFIX-${code}`, category, packSize, opening]
      )
    ).rows[0].id as string;
  const tab = await product('TAB', 10, 'Fixture Analgesics');
  const box = await product('BOX', 30, 'Fixture Supplements');

  const batch = async (productId: string, no: string, cost: string, mrp: string) => {
    const id = (
      await c.query(
        `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, created_at)
         VALUES ($1, $2, '2030-12-31', $3, $4, 1000, 0, $5) RETURNING id`,
        [productId, no, cost, mrp, opening]
      )
    ).rows[0].id as string;
    await c.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by, created_at)
       VALUES ($1, 'opening_stock', 1000, 'opening_stock', $1, $2, $3)`,
      [id, owner, opening]
    );
    return id;
  };
  const b1 = await batch(tab, 'RPTFIX-B1', '2.5000', '5.00');
  const b2 = await batch(tab, 'RPTFIX-B2', '3.1234', '5.00');
  const b3 = await batch(box, 'RPTFIX-B3', '33.3333', '45.00');
  const batchInfo: Record<string, { product: string; cost: string; mrp: string }> = {
    [b1]: { product: tab, cost: '2.5000', mrp: '5.00' },
    [b2]: { product: tab, cost: '3.1234', mrp: '5.00' },
    [b3]: { product: box, cost: '33.3333', mrp: '45.00' }
  };

  const customer = (
    await c.query(
      `INSERT INTO customers (name, phone, credit_limit, created_at) VALUES ('Report Fixture Customer', '+94 70 999 0001', 10000, $1) RETURNING id`,
      [opening]
    )
  ).rows[0].id as string;

  let billSeq = 0;
  const sale = async (opts: {
    at: Date;
    lines: Line[];
    billDiscount?: string;
    tax?: string;
    pay: 'cash' | 'card' | 'credit';
    voided?: boolean;
  }) => {
    const items = opts.lines.map((l) => {
      const info = batchInfo[l.batch];
      const disc = new Decimal(l.discount ?? '0');
      const lineTotal = new Decimal(l.qty).times(info.mrp).minus(disc).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
      return { ...l, ...info, disc, lineTotal };
    });
    const subtotal = items.reduce((a, i) => a.plus(i.lineTotal), new Decimal(0));
    const billDiscount = new Decimal(opts.billDiscount ?? '0');
    const tax = new Decimal(opts.tax ?? '0');
    const total = subtotal.minus(billDiscount).plus(tax);
    const paid = opts.pay === 'credit' ? new Decimal(0) : total;
    billSeq++;
    const saleId = (
      await c.query(
        `INSERT INTO sales (bill_no, customer_id, subtotal, discount_amount, tax_amount, total_amount, paid_amount,
                            tendered_amount, change_amount, balance_due, payment_status, status,
                            void_reason, voided_by, voided_at, cashier_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, 0, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING id`,
        [
          `RPTFIX-${String(billSeq).padStart(4, '0')}`,
          opts.pay === 'credit' ? customer : null,
          subtotal.toFixed(2), billDiscount.toFixed(2), tax.toFixed(2), total.toFixed(2), paid.toFixed(2),
          total.minus(paid).toFixed(2),
          opts.pay === 'credit' ? 'credit' : 'paid',
          opts.voided ? 'voided' : 'completed',
          opts.voided ? 'Fixture void' : null,
          opts.voided ? owner : null,
          opts.voided ? new Date(opts.at.getTime() + 5 * 60000) : null,
          cashier,
          opts.at
        ]
      )
    ).rows[0].id as string;
    for (const i of items) {
      await c.query(
        `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_cost_price, unit_selling_price, discount_amount, line_total, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [saleId, i.product, i.batch, i.qty, i.cost, i.mrp, i.disc.toFixed(2), i.lineTotal.toFixed(2), opts.at]
      );
      await c.query(
        `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by, created_at)
         VALUES ($1, 'sale', $2, 'sale', $3, $4, $5)`,
        [i.batch, -i.qty, saleId, cashier, opts.at]
      );
      if (opts.voided) {
        await c.query(
          `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by, created_at)
           VALUES ($1, 'void', $2, 'sale_void', $3, $4, $5)`,
          [i.batch, i.qty, saleId, owner, new Date(opts.at.getTime() + 5 * 60000)]
        );
      }
    }
    if (opts.pay !== 'credit') {
      await c.query(`INSERT INTO payments (sale_id, payment_type, amount, created_at) VALUES ($1, $2, $3, $4)`, [saleId, opts.pay, paid.toFixed(2), opts.at]);
    } else {
      const bal = new Decimal((await c.query(`SELECT credit_balance FROM customers WHERE id = $1`, [customer])).rows[0].credit_balance);
      await c.query(
        `INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by, created_at)
         VALUES ($1, 'credit_sale', $2, $3, 'sale', $4, $5, $6)`,
        [customer, total.toFixed(2), bal.plus(total).toFixed(2), saleId, cashier, opts.at]
      );
    }
    return saleId;
  };

  let returnSeq = 0;
  const saleReturn = async (saleId: string, opts: { date: string; batch: string; qty: number; value: string; damaged?: boolean }) => {
    const at = colombo(opts.date, '15:00');
    const info = batchInfo[opts.batch];
    const saleItemId = (await c.query(`SELECT id FROM sale_items WHERE sale_id = $1 AND batch_id = $2`, [saleId, opts.batch])).rows[0].id;
    returnSeq++;
    const returnId = (
      await c.query(
        `INSERT INTO sales_returns (original_sale_id, return_no, refund_amount, refund_payment_type, reason, processed_by, business_date, created_at)
         VALUES ($1, $2, $3, 'cash', 'Fixture return', $4, $5, $6) RETURNING id`,
        [saleId, `RPTFIX-R${returnSeq}`, opts.value, pharmacist, opts.date, at]
      )
    ).rows[0].id;
    const unit = new Decimal(opts.value).dividedBy(opts.qty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
    await c.query(
      `INSERT INTO sales_return_items (sales_return_id, sale_item_id, batch_id, quantity, refund_unit_price, line_total, unit_cost_price, is_damaged, is_restocked, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [returnId, saleItemId, opts.batch, opts.qty, unit.toFixed(2), opts.value, info.cost, Boolean(opts.damaged), !opts.damaged, at]
    );
    if (!opts.damaged) {
      await c.query(
        `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by, created_at)
         VALUES ($1, 'sales_return', $2, 'sales_return', $3, $4, $5)`,
        [opts.batch, opts.qty, returnId, pharmacist, at]
      );
    }
  };

  const s1 = await sale({ at: colombo('2024-02-10', '10:00'), lines: [{ batch: b1, qty: 10 }, { batch: b3, qty: 7 }], billDiscount: '15.00', pay: 'cash' });
  const s2 = await sale({ at: colombo('2024-02-10', '11:00'), lines: [{ batch: b1, qty: 4 }, { batch: b2, qty: 6 }], tax: '5.00', pay: 'card' });
  const s3 = await sale({ at: colombo('2024-02-11', '12:00'), lines: [{ batch: b2, qty: 20 }], pay: 'cash', voided: true });
  const s4 = await sale({ at: colombo('2024-02-12', '09:00'), lines: [{ batch: b3, qty: 3 }], pay: 'credit' });
  const s5 = await sale({ at: colombo('2024-02-15', '00:30'), lines: [{ batch: b1, qty: 2 }], pay: 'cash' });
  const s6 = await sale({ at: colombo('2024-02-20', '10:00'), lines: [{ batch: b3, qty: 1 }], pay: 'cash' });
  const s7 = await sale({ at: colombo('2024-02-20', '11:00'), lines: [{ batch: b3, qty: 1 }], pay: 'cash' });
  const s8 = await sale({ at: colombo('2024-02-20', '12:00'), lines: [{ batch: b3, qty: 1 }], pay: 'cash' });

  await saleReturn(s1, { date: '2024-02-13', batch: b3, qty: 2, value: '87.00' });
  await saleReturn(s2, { date: '2024-02-14', batch: b2, qty: 1, value: '5.00', damaged: true });
  await saleReturn(s5, { date: '2024-03-02', batch: b1, qty: 1, value: '5.00' });

  // Fire deferred sales integrity triggers now, as COMMIT would.
  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  return {
    users: { owner, pharmacist, cashier },
    products: { tab, box },
    batches: { b1, b2, b3 },
    customer,
    sales: { s1, s2, s3, s4, s5, s6, s7, s8 }
  };
}

/**
 * Extra stock for the as-of-now reports, valued in whole cents so bucket deltas are exact.
 * Use with `today = STOCK_FIXTURE_TODAY` (2024-03-10).
 *
 *   RISK (category "Fixture Risk", reorder level 50), opening stock 2024-01-02:
 *     E1 expiry 2024-03-09 (-1 day, expired)  10 x 1.0000 = 10.00   mrp 2.00
 *     E2 expiry 2024-03-10 ( 0 days)            3 x 3.3300 =  9.99   mrp 5.00
 *     E3 expiry 2024-04-09 (30 days)            4 x 2.5000 = 10.00   mrp 4.00
 *     E4 expiry 2024-04-10 (31 days)            7 x 2.0000 = 14.00   mrp 3.00
 *     E5 expiry 2024-06-08 (90 days)            4 x 5.5500 = 22.20   mrp 8.00
 *     E6 expiry 2024-06-09 (91 days)            5 x 1.0000 =  5.00   mrp 2.00
 *   OUT  (category "Fixture Risk", reorder level 5): no stock at all.
 *   FAST (category "Fixture Fast"): 30 units, 25 sold on 2024-04-01 -> 5 left, a fast mover.
 */
export const STOCK_FIXTURE_TODAY = '2024-03-10';

export interface StockFixture {
  products: { risk: string; out: string; fast: string };
  batches: Record<'e1' | 'e2' | 'e3' | 'e4' | 'e5' | 'e6' | 'fast', string>;
}

export async function createStockFixture(c: PoolClient, base: ReportFixture): Promise<StockFixture> {
  // createReportFixture ended with SET CONSTRAINTS ALL IMMEDIATE; defer again while writing sales.
  await c.query('SET CONSTRAINTS ALL DEFERRED');
  const opening = colombo('2024-01-02', '08:00');
  const product = async (code: string, category: string, reorder: number) =>
    (
      await c.query(
        `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, is_rx_required, reorder_level, created_at)
         VALUES ($1, $1, $2, $3, 'tablet', 1, false, $4, $5) RETURNING id`,
        [`Report Fixture ${code}`, `RPTFIX-${code}`, category, reorder, opening]
      )
    ).rows[0].id as string;
  const risk = await product('RISK', 'Fixture Risk', 50);
  const out = await product('OUT', 'Fixture Risk', 5);
  const fast = await product('FAST', 'Fixture Fast', 5);

  const batch = async (productId: string, no: string, expiry: string, qty: number, cost: string, mrp: string) => {
    const id = (
      await c.query(
        `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, $7) RETURNING id`,
        [productId, no, expiry, cost, mrp, qty, opening]
      )
    ).rows[0].id as string;
    await c.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by, created_at)
       VALUES ($1, 'opening_stock', $2, 'opening_stock', $1, $3, $4)`,
      [id, qty, base.users.owner, opening]
    );
    return id;
  };
  const batches = {
    e1: await batch(risk, 'RPTFIX-E1', '2024-03-09', 10, '1.0000', '2.00'),
    e2: await batch(risk, 'RPTFIX-E2', '2024-03-10', 3, '3.3300', '5.00'),
    e3: await batch(risk, 'RPTFIX-E3', '2024-04-09', 4, '2.5000', '4.00'),
    e4: await batch(risk, 'RPTFIX-E4', '2024-04-10', 7, '2.0000', '3.00'),
    e5: await batch(risk, 'RPTFIX-E5', '2024-06-08', 4, '5.5500', '8.00'),
    e6: await batch(risk, 'RPTFIX-E6', '2024-06-09', 5, '1.0000', '2.00'),
    fast: await batch(fast, 'RPTFIX-F1', '2030-12-31', 30, '4.0000', '6.00')
  };

  // FAST: one cash sale of 25 units on 2024-04-01 (outside February, so the February totals are unchanged).
  const at = colombo('2024-04-01', '10:00');
  const saleId = (
    await c.query(
      `INSERT INTO sales (bill_no, subtotal, discount_amount, tax_amount, total_amount, paid_amount, tendered_amount,
                          change_amount, balance_due, payment_status, status, cashier_id, created_at)
       VALUES ('RPTFIX-FAST', 150.00, 0, 0, 150.00, 150.00, 150.00, 0, 0, 'paid', 'completed', $1, $2) RETURNING id`,
      [base.users.cashier, at]
    )
  ).rows[0].id as string;
  await c.query(
    `INSERT INTO sale_items (sale_id, product_id, batch_id, quantity, unit_cost_price, unit_selling_price, discount_amount, line_total, created_at)
     VALUES ($1, $2, $3, 25, 4.0000, 6.00, 0, 150.00, $4)`,
    [saleId, fast, batches.fast, at]
  );
  await c.query(
    `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by, created_at)
     VALUES ($1, 'sale', -25, 'sale', $2, $3, $4)`,
    [batches.fast, saleId, base.users.cashier, at]
  );
  await c.query(`INSERT INTO payments (sale_id, payment_type, amount, created_at) VALUES ($1, 'cash', 150.00, $2)`, [saleId, at]);
  await c.query('SET CONSTRAINTS ALL IMMEDIATE');

  return { products: { risk, out, fast }, batches };
}
