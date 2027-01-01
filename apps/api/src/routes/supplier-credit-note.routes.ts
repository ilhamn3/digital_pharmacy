import { Response } from 'express';
import { z } from 'zod';
import Decimal from 'decimal.js';
import crypto from 'crypto';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAuditWithClient } from '../services/audit.service.js';
import { colomboDateSchema } from '../services/reports/index.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted } from '../utils/date.js';
import { CreditRejected, lockReturnsForCredit, markQueueItemsCredited } from '../services/supplier-return-credit.service.js';
import { businessDayClosed } from './supplier-return.routes.js';
import { withTransaction } from '../db/transaction.js';
import { createRouter } from '../utils/async-router.js';
import { sendServerError } from '../utils/http-errors.js';

/**
 * Step 8d: one supplier credit note covering several returns: late customer returns that were sent to
 * the supplier, returns made from stock, or both together.
 *
 * The note is the only thing that posts to the supplier ledger. Each covered return also gets its
 * supplier_return_credits row (credit_note_id set, no ledger entry of its own), the same table the
 * single-credit endpoint (POST /supplier-returns/pending/credit) writes: its UNIQUE
 * supplier_return_id is what makes crediting a return twice impossible across both paths.
 */
export const supplierCreditNoteRouter = createRouter();

supplierCreditNoteRouter.use(authenticate, requireRoles('owner', 'pharmacist'));

const moneySchema = (label: string) =>
  z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d{1,10}(\.\d{1,2})?$/.test(v) && new Decimal(v).gt(0), {
      message: `${label} must be greater than 0 with at most 2 decimals`
    });

const createSchema = z
  .object({
    supplierId: z.string().uuid(),
    creditNoteNumber: z.string().trim().min(1, 'The credit note number is required').max(100),
    creditNoteDate: colomboDateSchema,
    totalAmount: moneySchema('Total amount'),
    notes: z.string().trim().max(500).optional().nullable(),
    allocations: z
      .array(z.object({ supplierReturnId: z.string().uuid(), amount: moneySchema('Allocated amount') }))
      .min(1, 'Select at least one return')
      .max(200)
      .refine((a) => new Set(a.map((x) => x.supplierReturnId.toLowerCase())).size === a.length, {
        message: 'A return can be listed only once'
      }),
    idempotencyKey: z.string().min(1).max(100)
  });
type CreatePayload = z.output<typeof createSchema>;

export function computeCreditNoteHash(p: Omit<CreatePayload, 'idempotencyKey'>): string {
  const canonical = {
    supplierId: p.supplierId.toLowerCase(),
    creditNoteNumber: p.creditNoteNumber.trim(),
    creditNoteDate: p.creditNoteDate,
    totalAmount: new Decimal(p.totalAmount).toFixed(2),
    notes: p.notes?.trim() || null,
    allocations: p.allocations
      .map((a) => ({ supplierReturnId: a.supplierReturnId.toLowerCase(), amount: new Decimal(a.amount).toFixed(2) }))
      .sort((a, b) => (a.supplierReturnId < b.supplierReturnId ? -1 : 1))
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

type Db = { query: typeof pool.query };

const NOTE_SELECT = `
  SELECT n.id, n.supplier_id, s.name AS supplier_name, n.credit_note_number, n.credit_note_date::text AS credit_note_date,
         n.total_amount::text AS total_amount, n.notes, n.business_date::text AS business_date, n.created_at,
         u.username AS created_by_username
  FROM supplier_credit_notes n
  JOIN suppliers s ON s.id = n.supplier_id
  JOIN users u ON u.id = n.created_by
`;

/** Notes with the returns each one covers (one query for all allocations). */
async function toNoteDtos(db: Db, rows: any[]) {
  if (rows.length === 0) return [];
  const allocRes = await db.query(
    `SELECT a.credit_note_id, a.supplier_return_id, sr.return_no, sr.source, sr.business_date::text AS return_date,
            a.allocated_amount::text AS amount, a.value_at_cost::text AS cost
     FROM supplier_credit_note_allocations a
     JOIN supplier_returns sr ON sr.id = a.supplier_return_id
     WHERE a.credit_note_id = ANY($1::uuid[])
     ORDER BY sr.created_at, sr.id`,
    [rows.map((r) => r.id)]
  );
  return rows.map((n) => {
    const allocations = allocRes.rows
      .filter((a) => a.credit_note_id === n.id)
      .map((a) => ({
        supplierReturnId: a.supplier_return_id as string,
        returnNo: a.return_no as string,
        source: a.source as 'stock' | 'pending_queue',
        returnDate: a.return_date as string,
        allocatedAmount: new Decimal(a.amount).toFixed(2),
        valueAtCost: new Decimal(a.cost).toFixed(2),
        difference: new Decimal(a.amount).minus(a.cost).toFixed(2)
      }));
    const cost = allocations.reduce((s, a) => s.plus(a.valueAtCost), new Decimal(0));
    return {
      id: n.id,
      supplierId: n.supplier_id,
      supplierName: n.supplier_name,
      creditNoteNumber: n.credit_note_number,
      creditNoteDate: n.credit_note_date,
      totalAmount: new Decimal(n.total_amount).toFixed(2),
      valueAtCost: cost.toFixed(2),
      difference: new Decimal(n.total_amount).minus(cost).toFixed(2),
      notes: n.notes,
      businessDate: n.business_date,
      createdBy: n.created_by_username,
      createdAt: n.created_at,
      allocations
    };
  });
}

async function loadNote(db: Db, id: string) {
  const res = await db.query(`${NOTE_SELECT} WHERE n.id = $1`, [id]);
  return (await toNoteDtos(db, res.rows))[0] ?? null;
}

/**
 * POST /api/v1/supplier-credit-notes
 * Body { supplierId, creditNoteNumber, creditNoteDate, totalAmount, notes?,
 *        allocations: [{ supplierReturnId, amount }], idempotencyKey }.
 * One transaction: note + allocations, one credit row per return, queue items -> supplier_credited,
 * ONE supplier_ledger return_debit of -totalAmount, SUPPLIER_CREDIT_NOTE_CREATED audit.
 */
supplierCreditNoteRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      message: parsed.error.issues[0]?.message ?? 'Invalid credit note',
      details: parsed.error.format()
    });
  }
  const payload = parsed.data;
  const total = new Decimal(payload.totalAmount);
  const allocated = payload.allocations.reduce((s, a) => s.plus(a.amount), new Decimal(0));
  if (!allocated.equals(total)) {
    return res.status(422).json({
      error: 'ALLOCATION_SUM_MISMATCH',
      message: `The amounts per return add up to ${allocated.toFixed(2)}, but the credit note total is ${total.toFixed(2)}.`
    });
  }
  const todayColombo = getColomboDateFormatted(new Date());
  const hash = computeCreditNoteHash(payload);

  try {
    return await withTransaction(async (client) => {
      // Double submits of the same form queue here; the second one then finds the first one's note.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`supplier_credit_note:${userId}:${payload.idempotencyKey}`]);
      const existing = await client.query(
        `SELECT id, idempotency_hash FROM supplier_credit_notes WHERE created_by = $1 AND idempotency_key = $2`,
        [userId, payload.idempotencyKey]
      );
      if (existing.rows.length > 0) {
        if (existing.rows[0].idempotency_hash !== hash) {
          throw new CreditRejected(409, 'IDEMPOTENCY_CONFLICT', 'Idempotency key has already been used with different parameters.');
        }
        const note = await loadNote(client as unknown as Db, existing.rows[0].id);
        await client.query('ROLLBACK');
        return res.status(200).json({ message: 'Credit note already recorded (idempotent cached response)', creditNote: note });
      }

      if (payload.creditNoteDate > todayColombo) {
        throw new CreditRejected(422, 'CREDIT_NOTE_DATE_IN_FUTURE', 'The credit note date cannot be in the future.');
      }
      if (await businessDayClosed(client, todayColombo)) {
        throw new CreditRejected(400, 'DAY_CLOSED', `Cannot record a credit note: Business date ${todayColombo} has already been closed.`);
      }

      // Same checks and lock order as the single-credit endpoint; the supplier is locked last.
      const returns = await lockReturnsForCredit(client, payload.allocations.map((a) => a.supplierReturnId), payload.supplierId);

      const suppRes = await client.query(`SELECT id, name, outstanding_balance FROM suppliers WHERE id = $1 FOR UPDATE`, [payload.supplierId]);
      const supplier = suppRes.rows[0];

      const noteRes = await client.query(
        `INSERT INTO supplier_credit_notes (
           supplier_id, credit_note_number, credit_note_date, total_amount, notes, business_date,
           idempotency_key, idempotency_hash, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          supplier.id, payload.creditNoteNumber, payload.creditNoteDate, total.toFixed(2), payload.notes || null, todayColombo,
          payload.idempotencyKey, hash, userId
        ]
      );
      const noteId = noteRes.rows[0].id as string;

      const auditAllocations = [];
      let totalCost = new Decimal(0);
      for (const a of payload.allocations) {
        const ret = returns.get(a.supplierReturnId.toLowerCase())!;
        const returnId = ret.id;
        const cost = ret.valueAtCost;
        const amount = new Decimal(a.amount).toFixed(2);
        totalCost = totalCost.plus(cost);

        await client.query(
          `INSERT INTO supplier_credit_note_allocations (credit_note_id, supplier_return_id, allocated_amount, value_at_cost)
           VALUES ($1, $2, $3, $4)`,
          [noteId, returnId, amount, cost.toFixed(2)]
        );
        // The row the queue list reads. No ledger entry here: the note posts the single one below.
        const creditRes = await client.query(
          `INSERT INTO supplier_return_credits (
             supplier_return_id, supplier_id, amount, value_at_cost, reference, notes, business_date,
             idempotency_key, idempotency_hash, created_by, credit_note_id
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
          [
            returnId, supplier.id, amount, cost.toFixed(2), payload.creditNoteNumber, payload.notes || null, todayColombo,
            `scn:${noteId}:${returnId}`, hash, userId, noteId
          ]
        );
        await markQueueItemsCredited(client, ret.pendingIds, creditRes.rows[0].id, userId);
        auditAllocations.push({
          supplierReturnId: returnId,
          returnNo: ret.returnNo,
          source: ret.source,
          allocatedAmount: amount,
          valueAtCost: cost.toFixed(2),
          difference: new Decimal(amount).minus(cost).toFixed(2),
          itemsCredited: ret.itemCount
        });
      }

      const before = new Decimal(supplier.outstanding_balance);
      const after = before.minus(total);
      await client.query(
        `INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
         VALUES ($1, 'return_debit', $2, $3, 'supplier_credit_note', $4, $5)`,
        [supplier.id, total.negated().toFixed(2), after.toFixed(2), noteId, userId]
      );

      await logAuditWithClient(client, {
        userId,
        action: 'SUPPLIER_CREDIT_NOTE_CREATED',
        entity: 'SUPPLIER_CREDIT_NOTE',
        entityId: noteId,
        beforeState: { outstandingBalance: before.toFixed(2) },
        afterState: {
          supplierId: supplier.id,
          creditNoteNumber: payload.creditNoteNumber,
          creditNoteDate: payload.creditNoteDate,
          totalAmount: total.toFixed(2),
          valueAtCost: totalCost.toFixed(2),
          difference: total.minus(totalCost).toFixed(2),
          allocations: auditAllocations,
          newOutstandingBalance: after.toFixed(2)
        },
        ipAddress: getClientIp(req)
      });

      await client.query('COMMIT');
      return res.status(201).json({ message: 'Supplier credit note recorded', creditNote: await loadNote(client, noteId) });
    });
  } catch (error: any) {
    if (error instanceof CreditRejected) {
      return res.status(error.status).json({ error: error.code, message: error.message });
    }
    if (error.code === '23505' && error.constraint === 'uq_supplier_credit_notes_number') {
      return res.status(409).json({
        error: 'DUPLICATE_CREDIT_NOTE',
        message: `Credit note ${payload.creditNoteNumber} has already been recorded for this supplier.`
      });
    }
    if (error.code === '23505') {
      return res.status(409).json({ error: 'ALREADY_CREDITED', message: 'One of these returns has already been credited.' });
    }
    console.error('Create supplier credit note error:', error);
    return sendServerError(res, error, 'Failed to record the supplier credit note');
  }
});

const listSchema = z.object({
  supplierId: z.string().uuid().optional(),
  from: colomboDateSchema.optional(),
  to: colomboDateSchema.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});

/** GET /api/v1/supplier-credit-notes?supplierId=&from=&to=&limit=&offset=  (from/to: date on the note) */
supplierCreditNoteRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = listSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid filter', details: parsed.error.format() });
  }
  const { supplierId, from, to, limit, offset } = parsed.data;
  const where = `WHERE ($1::uuid IS NULL OR n.supplier_id = $1) AND ($2::date IS NULL OR n.credit_note_date >= $2)
                   AND ($3::date IS NULL OR n.credit_note_date <= $3)`;
  const params = [supplierId ?? null, from ?? null, to ?? null];
  try {
    const count = await pool.query(`SELECT COUNT(*)::int AS n FROM supplier_credit_notes n ${where}`, params);
    const rows = await pool.query(
      `${NOTE_SELECT} ${where} ORDER BY n.credit_note_date DESC, n.created_at DESC, n.id LIMIT $4 OFFSET $5`,
      [...params, limit, offset]
    );
    return res.json({ total: count.rows[0].n, limit, offset, creditNotes: await toNoteDtos(pool, rows.rows) });
  } catch (error) {
    console.error('List supplier credit notes error:', error);
    return sendServerError(res, error, 'Failed to retrieve supplier credit notes');
  }
});

/** GET /api/v1/supplier-credit-notes/:id */
supplierCreditNoteRouter.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
  const id = String(req.params.id);
  if (!z.string().uuid().safeParse(id).success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid id' });
  }
  try {
    const note = await loadNote(pool, id);
    if (!note) return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier credit note not found' });
    return res.json({ creditNote: note });
  } catch (error) {
    console.error('Get supplier credit note error:', error);
    return sendServerError(res, error, 'Failed to retrieve the supplier credit note');
  }
});
