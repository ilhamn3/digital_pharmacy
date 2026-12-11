import Decimal from 'decimal.js';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { Ageing, AGEING_BUCKETS, AgeingBucket, ageingToMoney, ageLedger, daysBetween, LedgerEntry } from './ageing.js';
import { colomboDateSchema, ReportParamsError } from './params.js';
import { AsOfOptions } from './stock.js';
import { Money, Queryable } from './types.js';
import { computeSupplierInvoices } from './supplier-invoices.js';

/**
 * Customer credit and supplier dues. As-of-now reports (balances are current; date filters do not
 * apply). Ageing follows the rules in ./ageing.ts: repayments FIFO to the oldest debt, voids and
 * returns against their own document first. For every account the ageing buckets minus
 * `unappliedCredit` equal the current balance.
 *
 * Opening balances: the supplier create route accepts an opening `outstanding_balance` without a
 * ledger row. Any difference between the current balance and the ledger total is treated as an
 * opening entry dated on the account's creation date (Colombo), placed before all ledger rows.
 *
 * Privacy: customer phone numbers are not included (spec section 8).
 */

export interface CustomerCredit {
  customerId: string;
  name: string;
  creditLimit: Money;
  /** customers.credit_balance; negative when the customer is in credit. */
  balance: Money;
  /** balance > creditLimit. */
  overLimit: boolean;
  ageing: Ageing;
  /** Overpayment held as store credit. */
  unappliedCredit: Money;
  /** Business date of the oldest unpaid credit sale (after FIFO), or null. */
  oldestUnpaidDate: string | null;
  daysOutstanding: number | null;
  lastPaymentDate: string | null;
  lastPaymentAmount: Money | null;
}

export interface CreditOutstandingReport {
  asOf: string;
  /** Customers with a non-zero balance, largest balance first. */
  customers: CustomerCredit[];
  totals: { customerCount: number; overLimitCount: number; balance: Money; ageing: Ageing; unappliedCredit: Money };
}

export interface SupplierDue {
  supplierId: string;
  name: string;
  /** suppliers.outstanding_balance; negative when we have paid in advance. */
  outstandingBalance: Money;
  ageing: Ageing;
  /** Advance paid to the supplier and not yet used against a purchase. */
  unappliedCredit: Money;
  oldestUnpaidDate: string | null;
  daysOutstanding: number | null;
  lastPaymentDate: string | null;
  lastPaymentAmount: Money | null;
  daysSinceLastPayment: number | null;
  /** Latest purchase (GRN) date that was not voided. */
  lastPurchaseDate: string | null;
  /** Step 8c: open invoice amounts past their due date (FIFO, see ./supplier-invoices.ts). */
  overdueAmount: Money;
  /** Step 8c: open invoice amounts due today or within the next 7 days. */
  dueIn7DaysAmount: Money;
}

export interface SupplierDuesReport {
  asOf: string;
  /** Suppliers with a non-zero balance, largest first. */
  suppliers: SupplierDue[];
  totals: {
    supplierCount: number;
    outstandingBalance: Money;
    ageing: Ageing;
    unappliedCredit: Money;
    overdueAmount: Money;
    dueIn7DaysAmount: Money;
  };
}

const asOfSchema = z.object({ today: colomboDateSchema.optional() }).strict();

function parseAsOf(input: unknown): AsOfOptions {
  const result = asOfSchema.safeParse(input ?? {});
  if (!result.success) {
    throw new ReportParamsError(result.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`));
  }
  return result.data;
}

async function resolveToday(db: Queryable, today?: string): Promise<string> {
  return (await db.query(`SELECT COALESCE($1::date, (now() AT TIME ZONE 'Asia/Colombo')::date)::text AS d`, [today ?? null])).rows[0].d;
}

/** Ledger entries for one account, with a synthetic opening entry when the ledger does not explain the balance. */
function withOpening(account: { opening: string; opened: string }, entries: LedgerEntry[]): LedgerEntry[] {
  if (new Decimal(account.opening).isZero()) return entries;
  return [{ amount: account.opening, date: account.opened, refId: 'opening-balance', targetRefId: null }, ...entries];
}

function groupEntries(rows: any[], key: string): Map<string, LedgerEntry[]> {
  const map = new Map<string, LedgerEntry[]>();
  for (const r of rows) {
    const list = map.get(r[key]) ?? [];
    list.push({ amount: r.amount, date: r.date, refId: r.ref_id, targetRefId: r.target });
    map.set(r[key], list);
  }
  return map;
}

function sumAgeing(rows: { ageing: Ageing }[]): Ageing {
  const out = {} as Record<AgeingBucket, string>;
  for (const b of AGEING_BUCKETS) out[b] = rows.reduce((a, r) => a.plus(r.ageing[b]), new Decimal(0)).toFixed(2);
  return out;
}

const sumMoney = (values: string[]) => values.reduce((a, v) => a.plus(v), new Decimal(0)).toFixed(2);

/**
 * Customers with outstanding credit (or store credit), with ageing buckets
 * `0_30`, `31_60`, `61_90`, `over_90` days.
 *
 * @param options `{ today? }` Colombo date used as "today" for ages (default: current date).
 * @throws ReportParamsError on invalid options.
 */
export async function getCreditOutstanding(options: AsOfOptions = {}, db: Queryable = pool): Promise<CreditOutstandingReport> {
  const { today } = parseAsOf(options);
  const asOf = await resolveToday(db, today);

  const customers = (
    await db.query(
      `SELECT c.id, c.name, c.credit_limit::text AS credit_limit, c.credit_balance::text AS balance,
              (c.created_at AT TIME ZONE 'Asia/Colombo')::date::text AS opened,
              (c.credit_balance - COALESCE((SELECT sum(l.amount) FROM customer_ledger l WHERE l.customer_id = c.id), 0))::text AS opening,
              lp.business_date::text AS last_payment_date, lp.amount::text AS last_payment_amount
       FROM customers c
       LEFT JOIN LATERAL (
         SELECT cp.business_date, cp.amount FROM customer_payments cp
         WHERE cp.customer_id = c.id ORDER BY cp.business_date DESC, cp.created_at DESC, cp.id DESC LIMIT 1
       ) lp ON true
       WHERE c.credit_balance <> 0`
    )
  ).rows;

  const ledger = (
    await db.query(
      `SELECT l.customer_id, l.amount::text AS amount, COALESCE(l.ref_id::text, l.id::text) AS ref_id,
              COALESCE(l.effective_date, (l.created_at AT TIME ZONE 'Asia/Colombo')::date)::text AS date,
              CASE WHEN l.ref_type = 'sale_void' THEN l.ref_id
                   WHEN l.ref_type = 'sales_return' THEN sr.original_sale_id END AS target
       FROM customer_ledger l
       LEFT JOIN sales_returns sr ON l.ref_type = 'sales_return' AND sr.id = l.ref_id
       WHERE l.customer_id IN (SELECT id FROM customers WHERE credit_balance <> 0)
       ORDER BY l.customer_id,
                COALESCE(l.effective_date, (l.created_at AT TIME ZONE 'Asia/Colombo')::date),
                l.created_at, l.id`
    )
  ).rows;
  const entries = groupEntries(ledger, 'customer_id');

  const rows: CustomerCredit[] = customers.map((c) => {
    const aged = ageLedger(withOpening(c, entries.get(c.id) ?? []), asOf);
    return {
      customerId: c.id,
      name: c.name,
      creditLimit: c.credit_limit,
      balance: c.balance,
      overLimit: new Decimal(c.balance).gt(c.credit_limit),
      ageing: ageingToMoney(aged.ageing),
      unappliedCredit: aged.unappliedCredit.toFixed(2),
      oldestUnpaidDate: aged.oldestOpenDate,
      daysOutstanding: aged.oldestOpenDate ? Math.max(0, daysBetween(aged.oldestOpenDate, asOf)) : null,
      lastPaymentDate: c.last_payment_date,
      lastPaymentAmount: c.last_payment_amount
    };
  });
  rows.sort((a, b) => new Decimal(b.balance).comparedTo(a.balance) || a.name.localeCompare(b.name));

  return {
    asOf,
    customers: rows,
    totals: {
      customerCount: rows.length,
      overLimitCount: rows.filter((r) => r.overLimit).length,
      balance: sumMoney(rows.map((r) => r.balance)),
      ageing: sumAgeing(rows),
      unappliedCredit: sumMoney(rows.map((r) => r.unappliedCredit))
    }
  };
}

/**
 * Suppliers we owe (or have paid in advance), with ageing of unpaid purchases, last payment and
 * last purchase dates.
 *
 * @param options `{ today? }`
 * @throws ReportParamsError on invalid options.
 */
export async function getSupplierDues(options: AsOfOptions = {}, db: Queryable = pool): Promise<SupplierDuesReport> {
  const { today } = parseAsOf(options);
  const asOf = await resolveToday(db, today);

  const suppliers = (
    await db.query(
      `SELECT s.id, s.name, s.outstanding_balance::text AS balance,
              (s.created_at AT TIME ZONE 'Asia/Colombo')::date::text AS opened,
              (s.outstanding_balance - COALESCE((SELECT sum(l.amount) FROM supplier_ledger l WHERE l.supplier_id = s.id), 0))::text AS opening,
              lp.business_date::text AS last_payment_date, lp.amount::text AS last_payment_amount,
              (SELECT max(p.purchase_date) FROM purchases p WHERE p.supplier_id = s.id AND p.status = 'received')::text AS last_purchase_date
       FROM suppliers s
       LEFT JOIN LATERAL (
         SELECT sp.business_date, sp.amount FROM supplier_payments sp
         WHERE sp.supplier_id = s.id ORDER BY sp.business_date DESC, sp.created_at DESC, sp.id DESC LIMIT 1
       ) lp ON true
       WHERE s.outstanding_balance <> 0`
    )
  ).rows;

  const ledger = (
    await db.query(
      `SELECT l.supplier_id, l.amount::text AS amount, l.ref_id,
              (l.created_at AT TIME ZONE 'Asia/Colombo')::date::text AS date,
              CASE WHEN l.ref_type = 'purchase_void' THEN l.ref_id END AS target
       FROM supplier_ledger l
       WHERE l.supplier_id IN (SELECT id FROM suppliers WHERE outstanding_balance <> 0)
       ORDER BY l.supplier_id, l.created_at, l.id`
    )
  ).rows;
  const entries = groupEntries(ledger, 'supplier_id');
  const due = new Map(
    (await computeSupplierInvoices(db, asOf, suppliers.map((s) => s.id))).suppliers.map((d) => [d.supplierId, d])
  );

  const rows: SupplierDue[] = suppliers.map((s) => {
    const aged = ageLedger(withOpening(s, entries.get(s.id) ?? []), asOf);
    return {
      supplierId: s.id,
      name: s.name,
      outstandingBalance: s.balance,
      ageing: ageingToMoney(aged.ageing),
      unappliedCredit: aged.unappliedCredit.toFixed(2),
      oldestUnpaidDate: aged.oldestOpenDate,
      daysOutstanding: aged.oldestOpenDate ? Math.max(0, daysBetween(aged.oldestOpenDate, asOf)) : null,
      lastPaymentDate: s.last_payment_date,
      lastPaymentAmount: s.last_payment_amount,
      daysSinceLastPayment: s.last_payment_date ? daysBetween(s.last_payment_date, asOf) : null,
      lastPurchaseDate: s.last_purchase_date,
      overdueAmount: due.get(s.id)?.overdueAmount ?? '0.00',
      dueIn7DaysAmount: due.get(s.id)?.dueIn7DaysAmount ?? '0.00'
    };
  });
  rows.sort((a, b) => new Decimal(b.outstandingBalance).comparedTo(a.outstandingBalance) || a.name.localeCompare(b.name));

  return {
    asOf,
    suppliers: rows,
    totals: {
      supplierCount: rows.length,
      outstandingBalance: sumMoney(rows.map((r) => r.outstandingBalance)),
      ageing: sumAgeing(rows),
      unappliedCredit: sumMoney(rows.map((r) => r.unappliedCredit)),
      overdueAmount: sumMoney(rows.map((r) => r.overdueAmount)),
      dueIn7DaysAmount: sumMoney(rows.map((r) => r.dueIn7DaysAmount))
    }
  };
}
