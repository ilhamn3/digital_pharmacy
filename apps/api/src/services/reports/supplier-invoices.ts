import Decimal from 'decimal.js';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { allocateLedger, daysBetween, LedgerEntry } from './ageing.js';
import { colomboDateSchema, ReportParamsError } from './params.js';
import { Money, Queryable } from './types.js';

/**
 * Supplier invoices due (Step 8c, Part D).
 *
 * Payments, supplier returns and negative adjustments are allocated to purchases with the same
 * FIFO rules as the ageing report (./ageing.ts): a purchase void cancels its own invoice first,
 * everything else pays the oldest invoice first. What is left open on each invoice is compared
 * with its due date (purchases.due_date = purchase date + supplier credit days, or the owner's
 * override):
 *
 *   overdue   today is after the due date
 *   due_soon  due today or within the next 7 days
 *   not_due   due more than 7 days from today
 *
 * An opening balance (supplier created with an outstanding balance and no ledger row) is treated
 * as one invoice dated on the supplier's creation date, due creation date + credit days. Any other
 * positive ledger entry (an adjustment) is due on its own date + credit days.
 *
 * Read-only. Money as 2-decimal strings.
 */

export const DUE_SOON_DAYS = 7;
export type InvoiceDueStatus = 'not_due' | 'due_soon' | 'overdue';

export interface SupplierInvoiceDue {
  supplierId: string;
  supplierName: string;
  /** purchases.id, or null for an opening balance / adjustment. */
  purchaseId: string | null;
  invoiceNo: string;
  /** YYYY-MM-DD */
  invoiceDate: string;
  dueDate: string;
  invoiceAmount: Money;
  /** Paid or credited against this invoice so far (FIFO). */
  allocated: Money;
  outstanding: Money;
  /** Days from today to the due date (negative once overdue). */
  daysToDue: number;
  daysOverdue: number;
  status: InvoiceDueStatus;
}

export interface SupplierInvoiceTotals {
  supplierId: string;
  supplierName: string;
  creditDays: number;
  creditLimit: Money | null;
  outstandingBalance: Money;
  openInvoiceCount: number;
  overdueAmount: Money;
  dueIn7DaysAmount: Money;
  notDueAmount: Money;
  /** Advance paid to the supplier and not yet used. */
  unappliedCredit: Money;
}

export interface SupplierInvoicesDueReport {
  asOf: string;
  dueSoonDays: number;
  invoices: SupplierInvoiceDue[];
  suppliers: SupplierInvoiceTotals[];
  totals: {
    supplierCount: number;
    openInvoiceCount: number;
    outstanding: Money;
    overdueAmount: Money;
    dueIn7DaysAmount: Money;
    notDueAmount: Money;
  };
}

const optionsSchema = z
  .object({ today: colomboDateSchema.optional(), supplierId: z.string().uuid().optional() })
  .strict();

export function statusFor(daysToDue: number): InvoiceDueStatus {
  if (daysToDue < 0) return 'overdue';
  if (daysToDue <= DUE_SOON_DAYS) return 'due_soon';
  return 'not_due';
}

/** Adds whole days to a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

const ZERO = new Decimal(0);

interface SupplierRow {
  id: string;
  name: string;
  credit_days: number;
  credit_limit: string | null;
  balance: string;
  opened: string;
  opening: string;
}

/**
 * Core computation, shared by the report, GET /suppliers/:id/dues and getSupplierDues.
 * `supplierIds` = null means every supplier with a non-zero balance.
 */
export async function computeSupplierInvoices(
  db: Queryable,
  asOf: string,
  supplierIds: string[] | null
): Promise<{ invoices: SupplierInvoiceDue[]; suppliers: SupplierInvoiceTotals[] }> {
  const suppliers: SupplierRow[] = (
    await db.query(
      `SELECT s.id, s.name, s.credit_days, s.credit_limit::text AS credit_limit, s.outstanding_balance::text AS balance,
              (s.created_at AT TIME ZONE 'Asia/Colombo')::date::text AS opened,
              (s.outstanding_balance - COALESCE((SELECT sum(l.amount) FROM supplier_ledger l WHERE l.supplier_id = s.id), 0))::text AS opening
       FROM suppliers s
       WHERE ${supplierIds ? 's.id = ANY($1::uuid[])' : 's.outstanding_balance <> 0'}
       ORDER BY s.name, s.id`,
      supplierIds ? [supplierIds] : []
    )
  ).rows;
  if (suppliers.length === 0) return { invoices: [], suppliers: [] };
  const ids = suppliers.map((s) => s.id);

  const ledger = (
    await db.query(
      `SELECT l.supplier_id, l.amount::text AS amount, l.ref_id, l.ref_type,
              (l.created_at AT TIME ZONE 'Asia/Colombo')::date::text AS date,
              CASE WHEN l.ref_type = 'purchase_void' THEN l.ref_id END AS target
       FROM supplier_ledger l
       WHERE l.supplier_id = ANY($1::uuid[])
       ORDER BY l.supplier_id, l.created_at, l.id`,
      [ids]
    )
  ).rows;

  const purchases = new Map<string, { invoice_no: string; purchase_date: string; due_date: string }>(
    (
      await db.query(
        `SELECT id, invoice_no, purchase_date::text AS purchase_date, due_date::text AS due_date
         FROM purchases WHERE supplier_id = ANY($1::uuid[])`,
        [ids]
      )
    ).rows.map((p) => [p.id, p])
  );

  const entriesBySupplier = new Map<string, LedgerEntry[]>();
  const refTypes = new Map<string, string>();
  for (const r of ledger) {
    const list = entriesBySupplier.get(r.supplier_id) ?? [];
    list.push({ amount: r.amount, date: r.date, refId: r.ref_id, targetRefId: r.target });
    entriesBySupplier.set(r.supplier_id, list);
    if (Number(r.amount) > 0) refTypes.set(r.ref_id, r.ref_type);
  }

  const invoices: SupplierInvoiceDue[] = [];
  const totals: SupplierInvoiceTotals[] = [];

  for (const s of suppliers) {
    let entries = entriesBySupplier.get(s.id) ?? [];
    if (!new Decimal(s.opening).isZero()) {
      entries = [{ amount: s.opening, date: s.opened, refId: 'opening-balance', targetRefId: null }, ...entries];
    }
    const { lots, unappliedCredit } = allocateLedger(entries);
    let overdue = ZERO;
    let dueSoon = ZERO;
    let notDue = ZERO;
    let open = 0;

    for (const lot of lots) {
      if (lot.open.isZero()) continue;
      const purchase = refTypes.get(lot.refId) === 'purchase' ? purchases.get(lot.refId) : undefined;
      const invoiceDate = purchase ? purchase.purchase_date : lot.date;
      const dueDate = purchase ? purchase.due_date : addDays(lot.date, Number(s.credit_days));
      const daysToDue = daysBetween(asOf, dueDate);
      const status = statusFor(daysToDue);
      if (status === 'overdue') overdue = overdue.plus(lot.open);
      else if (status === 'due_soon') dueSoon = dueSoon.plus(lot.open);
      else notDue = notDue.plus(lot.open);
      open++;
      invoices.push({
        supplierId: s.id,
        supplierName: s.name,
        purchaseId: purchase ? lot.refId : null,
        invoiceNo: purchase ? purchase.invoice_no : lot.refId === 'opening-balance' ? 'Opening balance' : 'Adjustment',
        invoiceDate,
        dueDate,
        invoiceAmount: lot.original.toFixed(2),
        allocated: lot.original.minus(lot.open).toFixed(2),
        outstanding: lot.open.toFixed(2),
        daysToDue,
        daysOverdue: Math.max(0, -daysToDue),
        status
      });
    }

    totals.push({
      supplierId: s.id,
      supplierName: s.name,
      creditDays: Number(s.credit_days),
      creditLimit: s.credit_limit,
      outstandingBalance: new Decimal(s.balance).toFixed(2),
      openInvoiceCount: open,
      overdueAmount: overdue.toFixed(2),
      dueIn7DaysAmount: dueSoon.toFixed(2),
      notDueAmount: notDue.toFixed(2),
      unappliedCredit: unappliedCredit.toFixed(2)
    });
  }

  invoices.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.supplierName.localeCompare(b.supplierName) || a.invoiceNo.localeCompare(b.invoiceNo));
  return { invoices, suppliers: totals };
}

/**
 * Open supplier invoices with due dates and status, plus per-supplier totals.
 *
 * @param options `{ today?, supplierId? }`
 * @throws ReportParamsError on invalid options.
 */
export async function getSupplierInvoicesDue(
  options: { today?: string; supplierId?: string } = {},
  db: Queryable = pool
): Promise<SupplierInvoicesDueReport> {
  const parsed = optionsSchema.safeParse(options ?? {});
  if (!parsed.success) {
    throw new ReportParamsError(parsed.error.issues.map((i) => `${i.path.join('.') || 'options'}: ${i.message}`));
  }
  const { today, supplierId } = parsed.data;
  const asOf: string = (
    await db.query(`SELECT COALESCE($1::date, (now() AT TIME ZONE 'Asia/Colombo')::date)::text AS d`, [today ?? null])
  ).rows[0].d;

  const { invoices, suppliers } = await computeSupplierInvoices(db, asOf, supplierId ? [supplierId] : null);
  const sum = (vals: string[]) => vals.reduce((a, v) => a.plus(v), ZERO).toFixed(2);
  return {
    asOf,
    dueSoonDays: DUE_SOON_DAYS,
    invoices,
    suppliers,
    totals: {
      supplierCount: suppliers.length,
      openInvoiceCount: invoices.length,
      outstanding: sum(invoices.map((i) => i.outstanding)),
      overdueAmount: sum(suppliers.map((s) => s.overdueAmount)),
      dueIn7DaysAmount: sum(suppliers.map((s) => s.dueIn7DaysAmount)),
      notDueAmount: sum(suppliers.map((s) => s.notDueAmount))
    }
  };
}
