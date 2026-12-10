import crypto from 'crypto';
import Decimal from 'decimal.js';
import { parseCsv } from '../utils/csv.js';

/**
 * Customer opening balances import (Step 8c, Part E): validation only, no database writes.
 *
 * CSV columns: customer_name, phone, opening_balance, as_of_date, [credit_limit]
 * - opening_balance: amount owed by the customer, > 0, at most 2 decimals (zero/negative rejected).
 * - as_of_date: YYYY-MM-DD, not after today (Colombo), not a closed business day.
 * - phone: required; identifies the customer. Unknown phone => a new customer is created.
 *   Duplicate phones within the file are rejected.
 * - credit_limit: optional, >= 0; used for new customers only (existing limits are not changed).
 * - Over the credit limit is a warning, not an error.
 * - A customer can have one opening balance, ever.
 * All-or-nothing: one error rejects the whole file.
 */

export const OPENING_BALANCE_MAX_ROWS = 2000;
export const REQUIRED_COLUMNS = ['customer_name', 'phone', 'opening_balance', 'as_of_date'] as const;

const MONEY_RE = /^\d{1,10}(\.\d{1,2})?$/;

export interface OpeningBalanceRow {
  lineNumber: number;
  customerName: string;
  phone: string;
  openingBalance: string;
  asOfDate: string;
  creditLimit: string | null;
  /** Existing customer matched by phone, or null when one will be created. */
  existingCustomerId: string | null;
  action: 'create_customer' | 'existing_customer';
}

export interface ImportIssue {
  lineNumber: number;
  field?: string;
  message: string;
}

export interface ExistingCustomer {
  id: string;
  name: string;
  phone: string;
  creditLimit: string;
  hasOpeningBalance: boolean;
}

export interface ValidationContext {
  today: string;
  closedDates: Set<string>;
  customersByPhone: Map<string, ExistingCustomer>;
}

export function normalisePhone(raw: string): string {
  return raw.replace(/[\s\-()]/g, '').trim();
}

export function hashCsv(csvText: string): string {
  // Hash the content with line endings and BOM normalised, so the same file saved on Windows or
  // Linux, with or without a BOM, has one hash.
  const normalised = csvText.replace(/^﻿/, '').replace(/\r\n?/g, '\n').replace(/\n+$/, '');
  return crypto.createHash('sha256').update(normalised, 'utf8').digest('hex');
}

function isCalendarDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function parseOpeningBalanceCsv(csvText: string): {
  rows: Record<string, string>[];
  lineNumbers: number[];
  errors: ImportIssue[];
} {
  const parsed = parseCsv(csvText);
  const errors: ImportIssue[] = parsed.errors.map((e) => ({ lineNumber: e.rowNumber, message: e.message }));
  if (parsed.headers.length > 0) {
    const missing = REQUIRED_COLUMNS.filter((c) => !parsed.headers.includes(c));
    if (missing.length > 0) {
      errors.push({ lineNumber: 1, message: `Missing required column(s): ${missing.join(', ')}` });
    }
  }
  // parseCsv skips blank lines; map each data row back to its physical line in the file.
  const physical: number[] = [];
  const lines = csvText.replace(/^﻿/, '').split(/\r\n|\n|\r/);
  let headerSeen = false;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    if (!headerSeen) {
      headerSeen = true;
      continue;
    }
    physical.push(i + 1);
  }
  const lineNumbers = parsed.rows.map((_, idx) => physical[idx] ?? idx + 2);
  return { rows: parsed.rows, lineNumbers, errors };
}

export function validateOpeningBalanceRows(
  rows: Record<string, string>[],
  lineNumbers: number[],
  ctx: ValidationContext
): { valid: OpeningBalanceRow[]; errors: ImportIssue[]; warnings: ImportIssue[] } {
  const valid: OpeningBalanceRow[] = [];
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  const seenPhones = new Map<string, number>();

  rows.forEach((r, idx) => {
    const lineNumber = lineNumbers[idx];
    const rowErrors: ImportIssue[] = [];
    const err = (field: string, message: string) => rowErrors.push({ lineNumber, field, message });

    const name = (r.customer_name ?? '').trim();
    const phone = normalisePhone(r.phone ?? '');
    const amountRaw = (r.opening_balance ?? '').trim().replace(/,/g, '');
    const asOf = (r.as_of_date ?? '').trim();
    const limitRaw = (r.credit_limit ?? '').trim().replace(/,/g, '');

    if (!name) err('customer_name', 'Customer name is required');
    else if (name.length > 200) err('customer_name', 'Customer name is longer than 200 characters');

    if (!phone) err('phone', 'Phone is required (it identifies the customer)');
    else if (!/^\+?\d{6,15}$/.test(phone)) err('phone', `Invalid phone '${r.phone}'`);
    else if (seenPhones.has(phone)) err('phone', `Duplicate phone ${phone} (also on line ${seenPhones.get(phone)})`);
    else seenPhones.set(phone, lineNumber);

    let amount: Decimal | null = null;
    if (!amountRaw) err('opening_balance', 'Opening balance is required');
    else if (/^-/.test(amountRaw)) err('opening_balance', `Opening balance cannot be negative: '${r.opening_balance}'`);
    else if (!MONEY_RE.test(amountRaw)) err('opening_balance', `Opening balance must be an amount with at most 2 decimals: '${r.opening_balance}'`);
    else {
      amount = new Decimal(amountRaw);
      if (amount.isZero()) err('opening_balance', 'Opening balance must be greater than zero');
    }

    if (!asOf) err('as_of_date', 'as_of_date is required');
    else if (!isCalendarDate(asOf)) err('as_of_date', `as_of_date must be a real date in YYYY-MM-DD format: '${asOf}'`);
    else if (asOf > ctx.today) err('as_of_date', `as_of_date ${asOf} is in the future (today is ${ctx.today})`);
    else if (ctx.closedDates.has(asOf)) err('as_of_date', `as_of_date ${asOf} is a closed business day`);

    let limit: Decimal | null = null;
    if (limitRaw) {
      if (!MONEY_RE.test(limitRaw)) err('credit_limit', `Credit limit must be a non-negative amount with at most 2 decimals: '${r.credit_limit}'`);
      else limit = new Decimal(limitRaw);
    }

    const existing = phone ? ctx.customersByPhone.get(phone) : undefined;
    if (existing?.hasOpeningBalance) {
      err('phone', `Customer ${existing.name} (${phone}) already has an opening balance`);
    }

    if (rowErrors.length > 0) {
      errors.push(...rowErrors);
      return;
    }

    if (existing && existing.name.trim().toLowerCase() !== name.toLowerCase()) {
      warnings.push({ lineNumber, field: 'customer_name', message: `Phone ${phone} belongs to existing customer '${existing.name}'; the balance will be added to that customer` });
    }
    if (existing && limit && !limit.eq(existing.creditLimit)) {
      warnings.push({ lineNumber, field: 'credit_limit', message: `credit_limit is ignored for existing customer '${existing.name}' (current limit ${new Decimal(existing.creditLimit).toFixed(2)})` });
    }
    const effectiveLimit = existing ? new Decimal(existing.creditLimit) : limit ?? new Decimal(0);
    if (amount!.gt(effectiveLimit)) {
      warnings.push({ lineNumber, field: 'opening_balance', message: `Opening balance ${amount!.toFixed(2)} is over the credit limit ${effectiveLimit.toFixed(2)}` });
    }

    valid.push({
      lineNumber,
      customerName: name,
      phone,
      openingBalance: amount!.toFixed(2),
      asOfDate: asOf,
      creditLimit: existing ? null : (limit ?? new Decimal(0)).toFixed(2),
      existingCustomerId: existing?.id ?? null,
      action: existing ? 'existing_customer' : 'create_customer'
    });
  });

  return { valid, errors, warnings };
}
