import Decimal from 'decimal.js';
import type { PoolClient } from 'pg';
import { pool } from '../db/pool.js';
import { Queryable } from './business-settings.service.js';

/**
 * Step 8d: returns to a supplier that wait for the supplier's credit.
 *
 * Both kinds work the same way: late customer returns sent from the queue (source 'pending_queue')
 * and returns made from stock (source 'stock'). Creating them does not touch the supplier ledger; the
 * credit does, for the amount the supplier confirmed. Returns from before this step
 * (credit_mode 'immediate') reduced the balance when they were created and are never credited.
 */

/**
 * Lines still waiting for a credit, one row per supplier_return_items line. Leaves out legacy
 * 'immediate' returns, credited returns, written-off stock returns and written-off queue items.
 * sri.line_total is the value at cost of the line.
 */
export const AWAITING_CREDIT_FROM = `
  FROM supplier_returns sr
  JOIN supplier_return_items sri ON sri.supplier_return_id = sr.id
  LEFT JOIN pending_supplier_returns psr ON psr.id = sri.pending_supplier_return_id
  WHERE sr.credit_mode = 'await_credit'
    AND (sr.source = 'stock' OR psr.status = 'sent_to_supplier')
    AND NOT EXISTS (SELECT 1 FROM supplier_return_credits c WHERE c.supplier_return_id = sr.id)
    AND NOT EXISTS (SELECT 1 FROM supplier_return_write_offs w WHERE w.supplier_return_id = sr.id)
`;

export const CREDIT_STATUSES = ['awaiting_credit', 'credited', 'written_off', 'credited_at_return'] as const;
export type CreditStatus = (typeof CREDIT_STATUSES)[number];

/**
 * Credit status of `supplier_returns sr`. 'credited_at_return' = legacy 'immediate' return. A queue
 * shipment is 'written_off' once none of its items is waiting any more.
 */
export const CREDIT_STATUS_SQL = `
  CASE WHEN sr.credit_mode = 'immediate' THEN 'credited_at_return'
       WHEN EXISTS (SELECT 1 FROM supplier_return_credits c WHERE c.supplier_return_id = sr.id) THEN 'credited'
       WHEN EXISTS (SELECT 1 FROM supplier_return_write_offs w WHERE w.supplier_return_id = sr.id) THEN 'written_off'
       WHEN sr.source = 'pending_queue' AND NOT EXISTS (
         SELECT 1 FROM pending_supplier_returns q WHERE q.supplier_return_id = sr.id AND q.status = 'sent_to_supplier'
       ) THEN 'written_off'
       ELSE 'awaiting_credit' END`;

export interface AwaitingCredit {
  returnCount: number;
  /** Value at cost. Information only: it is NOT taken off the payable balance. */
  valueAtCost: string;
}

/** What each supplier still has to credit, for the given suppliers. Suppliers without any are left out. */
export async function getAwaitingCredit(supplierIds: string[], db: Queryable = pool): Promise<Map<string, AwaitingCredit>> {
  if (supplierIds.length === 0) return new Map();
  const res = await db.query(
    `SELECT sr.supplier_id, COUNT(DISTINCT sr.id)::int AS n, SUM(sri.line_total)::text AS value
     ${AWAITING_CREDIT_FROM} AND sr.supplier_id = ANY($1::uuid[])
     GROUP BY sr.supplier_id`,
    [supplierIds]
  );
  return new Map(res.rows.map((r) => [r.supplier_id, { returnCount: r.n, valueAtCost: new Decimal(r.value).toFixed(2) }]));
}

export const NO_AWAITING_CREDIT: AwaitingCredit = { returnCount: 0, valueAtCost: '0.00' };

/** A business rejection inside a credit transaction; the route rolls back and sends it. */
export class CreditRejected extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

export interface ReturnToCredit {
  id: string;
  returnNo: string;
  supplierId: string;
  source: 'stock' | 'pending_queue';
  valueAtCost: Decimal;
  itemCount: number;
  /** Queue items to move to 'supplier_credited' (empty for a return from stock). */
  pendingIds: string[];
}

/**
 * Locks the returns (and their queue items) and checks that each one can still be credited. Used by
 * both credit paths, so they apply the same rules and lock in the same order: returns, then queue
 * items; the caller locks the supplier afterwards.
 */
export async function lockReturnsForCredit(client: PoolClient, returnIds: string[], supplierId?: string): Promise<Map<string, ReturnToCredit>> {
  const retRes = await client.query(
    `SELECT id, supplier_id, return_no, source, credit_mode FROM supplier_returns WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
    [returnIds]
  );
  if (retRes.rows.length !== returnIds.length) {
    throw new CreditRejected(404, 'NOT_FOUND', returnIds.length === 1 ? 'Supplier return not found' : 'One or more supplier returns were not found');
  }
  const names = (rows: any[]) => rows.map((r) => r.return_no).join(', ');
  const rejectIf = (bad: any[], status: number, code: string, message: string) => {
    if (bad.length > 0) throw new CreditRejected(status, code, `${message}: ${names(bad)}`);
  };

  if (supplierId) {
    rejectIf(
      retRes.rows.filter((r) => r.supplier_id !== supplierId.toLowerCase()),
      422, 'SUPPLIER_MISMATCH', 'These returns went to a different supplier'
    );
  }
  rejectIf(
    retRes.rows.filter((r) => r.credit_mode === 'immediate'),
    422, 'ALREADY_POSTED_AT_RETURN', 'The supplier balance was already reduced when these returns were created'
  );
  const credited = await client.query(`SELECT supplier_return_id AS id FROM supplier_return_credits WHERE supplier_return_id = ANY($1::uuid[])`, [returnIds]);
  const creditedIds = new Set(credited.rows.map((r) => r.id));
  rejectIf(retRes.rows.filter((r) => creditedIds.has(r.id)), 409, 'ALREADY_CREDITED', 'Already credited');

  await client.query(`SELECT id FROM pending_supplier_returns WHERE supplier_return_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [returnIds]);
  const lines = await client.query(
    `SELECT sr.id, sri.line_total::text AS value, sri.pending_supplier_return_id AS pending_id
     ${AWAITING_CREDIT_FROM} AND sr.id = ANY($1::uuid[])`,
    [returnIds]
  );
  const result = new Map<string, ReturnToCredit>(
    retRes.rows.map((r) => [
      r.id,
      { id: r.id, returnNo: r.return_no, supplierId: r.supplier_id, source: r.source, valueAtCost: new Decimal(0), itemCount: 0, pendingIds: [] }
    ])
  );
  for (const l of lines.rows) {
    const ret = result.get(l.id)!;
    ret.valueAtCost = ret.valueAtCost.plus(l.value);
    ret.itemCount += 1;
    if (l.pending_id) ret.pendingIds.push(l.pending_id);
  }
  rejectIf(
    retRes.rows.filter((r) => result.get(r.id)!.itemCount === 0),
    409, 'NOTHING_TO_CREDIT', 'Nothing is waiting for a supplier credit (written off?)'
  );
  return result;
}

/** Closes the queue items a credit covers. */
export async function markQueueItemsCredited(client: PoolClient, pendingIds: string[], creditId: string, userId: string): Promise<void> {
  if (pendingIds.length === 0) return;
  await client.query(
    `UPDATE pending_supplier_returns
     SET status = 'supplier_credited', supplier_credit_id = $2, resolved_at = NOW(), resolved_by = $3
     WHERE id = ANY($1::uuid[])`,
    [pendingIds, creditId, userId]
  );
}
