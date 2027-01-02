import { Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import Decimal from 'decimal.js';
import crypto from 'crypto';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAuditWithClient } from '../services/audit.service.js';
import { EXPIRY_GROUPS, getExpiringStock, getExpirySummary } from '../services/expiry-returns.service.js';
import {
  AWAITING_CREDIT_FROM,
  CREDIT_STATUS_SQL,
  CREDIT_STATUSES,
  CreditRejected,
  CreditStatus,
  lockReturnsForCredit,
  markQueueItemsCredited
} from '../services/supplier-return-credit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted } from '../utils/date.js';
import { withTransaction } from '../db/transaction.js';
import { isDatabaseUnavailable, nullUnlessUnavailable } from '../utils/db-errors.js';
import { createRouter } from '../utils/async-router.js';
import { sendDatabaseUnavailable, sendServerError } from '../utils/http-errors.js';

export const supplierReturnRouter = createRouter();

// Strict RBAC: Supplier returns can only be processed by Owner or Pharmacist
supplierReturnRouter.use(authenticate, requireRoles('owner', 'pharmacist'));

const supplierReturnItemSchema = z.object({
  batchId: z.string().uuid(),
  quantity: z.number().positive('Quantity must be greater than zero'),
  unitCost: z.number().min(0).optional()
});

const createSupplierReturnSchema = z.object({
  supplierId: z.string().uuid(),
  originalPurchaseId: z.string().uuid().optional().nullable(),
  reason: z.string().min(1, 'Reason for return is required'),
  items: z.array(supplierReturnItemSchema).min(1, 'At least one item required'),
  idempotencyKey: z.string().optional().nullable()
});

export function computeSupplierReturnHash(payload: any): string {
  const canonical = {
    supplierId: payload.supplierId,
    originalPurchaseId: payload.originalPurchaseId || null,
    reason: (payload.reason || '').trim(),
    items: (payload.items || []).map((i: any) => ({
      batchId: i.batchId,
      quantity: new Decimal(i.quantity).toFixed(2),
      unitCost: i.unitCost !== undefined ? new Decimal(i.unitCost).toFixed(4) : null
    })).sort((a: any, b: any) => a.batchId.localeCompare(b.batchId))
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * POST /api/v1/supplier-returns
 * Stage 1 of a return made from stock: the units leave stock now (stock_movements 'supplier_return').
 * The supplier ledger is NOT touched (credit_mode 'await_credit'): the balance falls when the supplier's
 * credit is recorded, by a credit note or POST /pending/credit, for the amount the supplier confirmed.
 */
supplierReturnRouter.post('/', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);

  const parseResult = createSupplierReturnSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const payload = parseResult.data;
  const idempotencyHash = payload.idempotencyKey ? computeSupplierReturnHash(payload) : null;

  const replay = async (): Promise<Response | null> => {
    const existing = await pool.query(
      `SELECT id, idempotency_hash FROM supplier_returns WHERE processed_by = $1 AND idempotency_key = $2`,
      [userId, payload.idempotencyKey]
    );
    if (existing.rows.length === 0) return null;
    if (existing.rows[0].idempotency_hash !== idempotencyHash) {
      return res.status(409).json({
        error: 'IDEMPOTENCY_CONFLICT',
        message: 'Idempotency key has already been used with different supplier return parameters.'
      });
    }
    return res.status(200).json({
      message: 'Supplier return completed (idempotent cached response)',
      supplierReturn: await loadSupplierReturnDto(pool, existing.rows[0].id)
    });
  };

  // Idempotency check
  if (payload.idempotencyKey) {
    try {
      const cached = await replay();
      if (cached) return cached;
    } catch (err: any) {
      console.error('Supplier return idempotency check error:', err);
    }
  }

  try {
    return await withTransaction(async (client) => {
      // 1. Shared advisory lock & check if business date is closed
      const todayColombo = getColomboDateFormatted(new Date());
      await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${todayColombo}`]);
      const dayCloseCheck = await client.query(
        `SELECT status FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`,
        [todayColombo]
      );
      if (dayCloseCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'DAY_CLOSED',
          message: `Cannot process supplier return: Business date ${todayColombo} has already been closed.`
        });
      }

      // 2. Lock supplier FOR UPDATE
      const suppRes = await client.query(
        `SELECT * FROM suppliers WHERE id = $1 FOR UPDATE`,
        [payload.supplierId]
      );

      if (suppRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
      }

      const supplier = suppRes.rows[0];

      // 3. Lock and validate batches and available stock
      const processedItems: any[] = [];
      let totalReturnAmountDec = new Decimal(0);

      for (const itemInput of payload.items) {
        const batchRes = await client.query(
          `SELECT b.*, p.name as product_name
           FROM batches b
           JOIN products p ON b.product_id = p.id
           WHERE b.id = $1 FOR UPDATE`,
          [itemInput.batchId]
        );

        if (batchRes.rows.length === 0) {
          await client.query('ROLLBACK');
          return res.status(404).json({
            error: 'BATCH_NOT_FOUND',
            message: `Batch ${itemInput.batchId} not found`
          });
        }

        const batch = batchRes.rows[0];
        const currentQty = new Decimal(batch.current_quantity);
        const requestedQty = new Decimal(itemInput.quantity);

        // Cannot return more than batch current quantity
        if (requestedQty.gt(currentQty)) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'INSUFFICIENT_BATCH_STOCK',
            message: `Cannot return ${requestedQty.toFixed(2)} units for batch '${batch.batch_no}'. Current batch stock is only ${currentQty.toFixed(2)} units.`
          });
        }

        const unitCostDec = itemInput.unitCost !== undefined
          ? new Decimal(itemInput.unitCost)
          : new Decimal(batch.cost_price);

        const lineTotalDec = requestedQty.times(unitCostDec).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        totalReturnAmountDec = totalReturnAmountDec.plus(lineTotalDec);

        processedItems.push({
          batchId: batch.id,
          batchNo: batch.batch_no,
          productName: batch.product_name,
          quantity: requestedQty,
          unitCost: unitCostDec,
          lineTotal: lineTotalDec
        });
      }

      // 4. Generate sequence return number via bill_sequences (SRET:YYYYMMDD)
      const seqKey = `SRET:${todayColombo.replace(/-/g, '')}`;
      const seqRes = await client.query(
        `INSERT INTO bill_sequences (sequence_key, current_number)
         VALUES ($1, 1)
         ON CONFLICT (sequence_key) DO UPDATE
         SET current_number = bill_sequences.current_number + 1
         RETURNING current_number`,
        [seqKey]
      );
      const returnSeqNumber = seqRes.rows[0].current_number;
      const returnNo = `SRET-${todayColombo.replace(/-/g, '')}-${String(returnSeqNumber).padStart(4, '0')}`;

      // 5. Insert into supplier_returns
      const insertReturnRes = await client.query(
        `INSERT INTO supplier_returns (
           supplier_id, original_purchase_id, return_no, total_amount,
           reason, processed_by, idempotency_key, idempotency_hash, business_date, credit_mode
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'await_credit')
         RETURNING *`,
        [
          payload.supplierId,
          payload.originalPurchaseId || null,
          returnNo,
          totalReturnAmountDec.toFixed(2),
          payload.reason.trim(),
          userId,
          payload.idempotencyKey || null,
          idempotencyHash,
          todayColombo
        ]
      );

      const createdReturn = insertReturnRes.rows[0];

      // 6. Insert supplier_return_items and write stock_movements (supplier_return with negative qty_change)
      for (const it of processedItems) {
        await client.query(
          `INSERT INTO supplier_return_items (
             supplier_return_id, batch_id, quantity, unit_cost, line_total
           ) VALUES ($1, $2, $3, $4, $5)`,
          [
            createdReturn.id,
            it.batchId,
            it.quantity.toFixed(2),
            it.unitCost.toFixed(4),
            it.lineTotal.toFixed(2)
          ]
        );

        // Movement type 'supplier_return' with negative qty_change reduces stock via trigger
        await client.query(
          `INSERT INTO stock_movements (
             batch_id, movement_type, qty_change, ref_type, ref_id, created_by
           ) VALUES ($1, 'supplier_return', $2, 'supplier_return', $3, $4)`,
          [
            it.batchId,
            it.quantity.negated().toNumber(), // Strictly negative
            createdReturn.id,
            userId
          ]
        );
      }

      // 7. No supplier_ledger entry: what the supplier will credit is not known yet.

      // 8. Audit logging
      await logAuditWithClient(client, {
        userId,
        action: 'SUPPLIER_RETURN',
        entity: 'SUPPLIER_RETURN',
        entityId: createdReturn.id,
        beforeState: { supplierId: supplier.id },
        afterState: {
          returnNo,
          source: 'stock',
          creditMode: 'await_credit',
          status: 'awaiting_credit',
          supplierId: supplier.id,
          totalAmount: totalReturnAmountDec.toFixed(2),
          itemsCount: processedItems.length,
          stockDeducted: true,
          ledgerPosted: false
        },
        ipAddress
      });

      await client.query('COMMIT');

      return res.status(201).json({
        message: 'Supplier return created. The supplier balance will reduce when the credit note is recorded.',
        supplierReturn: await loadSupplierReturnDto(client, createdReturn.id)
      });
    });
  } catch (error: any) {
    if (error.code === '23505' && payload.idempotencyKey) {
      try {
        const cached = await replay();
        if (cached) return cached;
      } catch (cacheErr) {
        console.error('Supplier return 23505 cache fetch error:', cacheErr);
        if (isDatabaseUnavailable(cacheErr)) return sendDatabaseUnavailable(res);
      }
    }
    console.error('Supplier return error:', error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to process supplier return',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  }
});

const listReturnsSchema = z.object({
  supplierId: z.string().uuid().optional(),
  source: z.enum(['stock', 'pending_queue']).optional(),
  creditStatus: z.enum(CREDIT_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).default(0)
});

/**
 * GET /api/v1/supplier-returns?supplierId=&source=&creditStatus=&limit=&offset=
 * List supplier returns, newest first (all of them when no limit is given)
 */
supplierReturnRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = listReturnsSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid filter', details: parsed.error.format() });
  }
  const { supplierId, source, creditStatus, limit, offset } = parsed.data;
  try {
    const matching = `
      FROM (SELECT sr.id, sr.supplier_id, sr.source, sr.created_at, ${CREDIT_STATUS_SQL} AS credit_status FROM supplier_returns sr) x
      WHERE ($1::uuid IS NULL OR supplier_id = $1) AND ($2::text IS NULL OR source = $2) AND ($3::text IS NULL OR credit_status = $3)`;
    const params = [supplierId ?? null, source ?? null, creditStatus ?? null];
    const total = await pool.query(`SELECT COUNT(*)::int AS n ${matching}`, params);
    const page = await pool.query(`SELECT id ${matching} ORDER BY created_at DESC, id LIMIT $4 OFFSET $5`, [...params, limit ?? null, offset]);
    return res.json({ total: total.rows[0].n, supplierReturns: await loadSupplierReturnDtos(pool, page.rows.map((r) => r.id)) });
  } catch (error: any) {
    console.error('List supplier returns error:', error);
    return sendServerError(res, error, 'Failed to retrieve supplier returns');
  }
});

// ---------------------------------------------------------------------------------------------
// Step 8c: queue of late customer returns awaiting the supplier ("pending supplier returns").
// These units were refunded in full but never restocked, so resolving them never moves stock.
//
// Life cycle (forward only, enforced by a trigger):
//   pending --send--> sent_to_supplier --credit--> supplier_credited
//   pending | sent_to_supplier --write-off (owner)--> written_off
// Sending posts NOTHING to the supplier ledger: the shop does not know yet what the supplier will
// accept. Only the credit the supplier confirms (amount + reference) reduces what we owe.
// ---------------------------------------------------------------------------------------------

export const PENDING_STATUSES = ['pending', 'sent_to_supplier', 'supplier_credited', 'written_off'] as const;
type PendingStatus = (typeof PENDING_STATUSES)[number];

const PENDING_SELECT = `
  SELECT psr.id, psr.product_id, p.name AS product_name, psr.batch_id, b.batch_no, b.expiry_date,
         psr.supplier_id, s.name AS supplier_name, psr.quantity, psr.unit_cost, psr.status,
         psr.supplier_return_id, spr.return_no AS supplier_return_no, psr.sent_at,
         psr.supplier_credit_id, src.amount AS credited_amount, src.reference AS credit_reference,
         src.credit_note_id,
         psr.resolution_reason, psr.resolved_at, psr.created_at,
         sr.return_no AS sales_return_no, sr.created_at AS returned_at,
         (to_char(timezone('Asia/Colombo', NOW()), 'YYYY-MM-DD')::date
            - to_char(timezone('Asia/Colombo', psr.created_at), 'YYYY-MM-DD')::date) AS days_waiting
  FROM pending_supplier_returns psr
  JOIN products p ON p.id = psr.product_id
  JOIN batches b ON b.id = psr.batch_id
  LEFT JOIN suppliers s ON s.id = psr.supplier_id
  JOIN sales_return_items sri ON sri.id = psr.sales_return_item_id
  JOIN sales_returns sr ON sr.id = sri.sales_return_id
  LEFT JOIN supplier_returns spr ON spr.id = psr.supplier_return_id
  LEFT JOIN supplier_return_credits src ON src.id = psr.supplier_credit_id
`;

function valueAtCostOf(quantity: Decimal.Value, unitCost: Decimal.Value): Decimal {
  return new Decimal(quantity).times(unitCost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

function mapPendingRow(r: any) {
  const qty = new Decimal(r.quantity);
  const unitCost = new Decimal(r.unit_cost);
  return {
    id: r.id,
    productId: r.product_id,
    productName: r.product_name,
    batchId: r.batch_id,
    batchNo: r.batch_no,
    expiryDate: getColomboDateFormatted(new Date(r.expiry_date)),
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    quantity: qty.toFixed(2),
    unitCost: unitCost.toFixed(4),
    valueAtCost: valueAtCostOf(qty, unitCost).toFixed(2),
    status: r.status as PendingStatus,
    salesReturnNo: r.sales_return_no,
    returnDate: getColomboDateFormatted(new Date(r.returned_at)),
    daysWaiting: Number(r.days_waiting),
    supplierReturnId: r.supplier_return_id,
    supplierReturnNo: r.supplier_return_no ?? null,
    sentAt: r.sent_at ?? null,
    supplierCreditId: r.supplier_credit_id ?? null,
    creditedAmount: r.credited_amount !== null && r.credited_amount !== undefined ? new Decimal(r.credited_amount).toFixed(2) : null,
    creditReference: r.credit_reference ?? null,
    /** Set when the credit came on a note covering several returns (creditedAmount is this return's share). */
    creditNoteId: r.credit_note_id ?? null,
    resolutionReason: r.resolution_reason,
    resolvedAt: r.resolved_at
  };
}

async function countOpen(db: { query: typeof pool.query }) {
  const r = await db.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
            COUNT(*) FILTER (WHERE status = 'sent_to_supplier')::int AS sent
     FROM pending_supplier_returns`
  );
  const stock = await db.query(`SELECT COUNT(DISTINCT sr.id)::int AS n ${AWAITING_CREDIT_FROM} AND sr.source = 'stock'`);
  return {
    pendingCount: r.rows[0].pending as number,
    awaitingCreditCount: r.rows[0].sent as number,
    /** Returns made from stock that wait for the supplier's credit (returns, not items). */
    stockReturnsAwaitingCredit: stock.rows[0].n as number
  };
}

/**
 * GET /api/v1/supplier-returns/pending
 * Late-returned units and their progress (owner + pharmacist; cashier 403).
 * ?status=pending (default) | sent_to_supplier | supplier_credited | written_off | open | all
 * ("open" = pending + sent_to_supplier).
 */
supplierReturnRouter.get('/pending', async (req: AuthenticatedRequest, res: Response) => {
  const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
  if (![...PENDING_STATUSES, 'open', 'all'].includes(status)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid status filter' });
  }
  try {
    const params: unknown[] = [];
    let where = '';
    if (status === 'open') where = `WHERE psr.status IN ('pending', 'sent_to_supplier')`;
    else if (status !== 'all') {
      where = `WHERE psr.status = $1`;
      params.push(status);
    }
    const rows = await pool.query(`${PENDING_SELECT} ${where} ORDER BY psr.created_at ASC, psr.id ASC`, params);
    const items = rows.rows.map(mapPendingRow);
    const totalValue = items.reduce((sum, i) => sum.plus(i.valueAtCost), new Decimal(0));
    return res.json({
      ...(await countOpen(pool)),
      totalValueAtCost: totalValue.toFixed(2),
      items
    });
  } catch (error) {
    console.error('List pending supplier returns error:', error);
    return sendServerError(res, error, 'Failed to retrieve pending supplier returns');
  }
});

/** GET /api/v1/supplier-returns/pending/count  (nav badge: items needing an action) */
supplierReturnRouter.get('/pending/count', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await countOpen(pool));
  } catch (error) {
    console.error('Pending supplier return count error:', error);
    return sendServerError(res, error, 'Failed to count pending supplier returns');
  }
});

// ---------------------------------------------------------------------------------------------
// Step 8d: returns a supplier credit note can cover, and near-expiry stock to return in time.
// ---------------------------------------------------------------------------------------------

/**
 * GET /api/v1/supplier-returns/creditable?supplierId=
 * Returns of one supplier still waiting for a credit: late customer returns that were sent, and returns
 * made from stock. Value at cost leaves out written-off items. Legacy 'immediate' returns never appear.
 */
supplierReturnRouter.get('/creditable', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = z.object({ supplierId: z.string().uuid() }).safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'A valid supplierId is required' });
  }
  try {
    const rows = await pool.query(
      `SELECT x.*, p.name AS product_name, b.batch_no
       FROM (SELECT sr.id, sr.return_no, sr.business_date::text AS business_date, sr.reason, sr.source, sr.created_at,
                    sri.id AS item_id, sri.batch_id, sri.quantity, sri.line_total::text AS line_total
             ${AWAITING_CREDIT_FROM} AND sr.supplier_id = $1) x
       JOIN batches b ON b.id = x.batch_id
       JOIN products p ON p.id = b.product_id
       ORDER BY x.created_at, x.id, x.item_id`,
      [parsed.data.supplierId]
    );
    const byReturn = new Map<string, any>();
    for (const r of rows.rows) {
      const ret = byReturn.get(r.id) ?? {
        supplierReturnId: r.id,
        returnNo: r.return_no,
        source: r.source,
        sentDate: r.business_date,
        reason: r.reason,
        valueAtCost: '0.00',
        items: []
      };
      const value = new Decimal(r.line_total);
      ret.valueAtCost = new Decimal(ret.valueAtCost).plus(value).toFixed(2);
      ret.items.push({
        productName: r.product_name,
        batchNo: r.batch_no,
        quantity: new Decimal(r.quantity).toFixed(2),
        valueAtCost: value.toFixed(2)
      });
      byReturn.set(r.id, ret);
    }
    const returns = [...byReturn.values()];
    return res.json({
      supplierId: parsed.data.supplierId,
      totalValueAtCost: returns.reduce((s, r) => s.plus(r.valueAtCost), new Decimal(0)).toFixed(2),
      returns
    });
  } catch (error) {
    console.error('List creditable supplier returns error:', error);
    return sendServerError(res, error, 'Failed to retrieve creditable returns');
  }
});

const expiringSchema = z.object({
  group: z.enum(EXPIRY_GROUPS).optional(),
  /** A supplier id, or 'none' for batches without a supplier (opening stock). */
  supplierId: z.union([z.literal('none'), z.string().uuid()]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0)
});

/**
 * GET /api/v1/supplier-returns/expiring?group=&supplierId=&limit=&offset=
 * Stock on hand by supplier-return group (see expiry-returns.service.ts). Read only: selling is
 * never blocked by it.
 */
supplierReturnRouter.get('/expiring', async (req: AuthenticatedRequest, res: Response) => {
  const parsed = expiringSchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid filter', details: parsed.error.format() });
  }
  const { group, supplierId, limit, offset } = parsed.data;
  try {
    return res.json(
      await getExpiringStock({
        group,
        supplierId: supplierId === 'none' ? undefined : supplierId,
        withoutSupplier: supplierId === 'none',
        limit,
        offset
      })
    );
  } catch (error) {
    console.error('List expiring stock error:', error);
    return sendServerError(res, error, 'Failed to retrieve expiring stock');
  }
});

/** GET /api/v1/supplier-returns/expiring/summary  (nav badge and dashboard banner) */
supplierReturnRouter.get('/expiring/summary', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await getExpirySummary());
  } catch (error) {
    console.error('Expiring stock summary error:', error);
    return sendServerError(res, error, 'Failed to count expiring stock');
  }
});

const sendPendingSchema = z.object({
  pendingIds: z.array(z.string().uuid()).min(1, 'Select at least one item').max(200),
  supplierId: z.string().uuid(),
  reason: z.string().trim().min(1, 'Reason for return is required').max(500),
  idempotencyKey: z.string().min(1).max(100)
});

export function computePendingSendHash(payload: { pendingIds: string[]; supplierId: string; reason: string }): string {
  const canonical = {
    source: 'pending_queue',
    supplierId: payload.supplierId,
    reason: payload.reason.trim(),
    pendingIds: [...new Set(payload.pendingIds)].sort()
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** Returns with their items, credit status and credit or write-off, in the order of `ids`. */
async function loadSupplierReturnDtos(db: { query: typeof pool.query }, ids: string[]) {
  if (ids.length === 0) return [];
  const heads = await db.query(
    `SELECT sr.*, s.name AS supplier_name, u.username AS processed_by_username, ${CREDIT_STATUS_SQL} AS credit_status,
            c.id AS credit_id, c.amount::text AS credit_amount, c.value_at_cost::text AS credit_cost, c.reference AS credit_reference,
            c.notes AS credit_notes, c.business_date::text AS credit_date, c.created_at AS credit_created_at, c.credit_note_id,
            w.reason AS write_off_reason, w.value_at_cost::text AS write_off_cost, w.business_date::text AS write_off_date,
            wu.username AS write_off_by
     FROM supplier_returns sr
     JOIN suppliers s ON s.id = sr.supplier_id
     JOIN users u ON u.id = sr.processed_by
     LEFT JOIN supplier_return_credits c ON c.supplier_return_id = sr.id
     LEFT JOIN supplier_return_write_offs w ON w.supplier_return_id = sr.id
     LEFT JOIN users wu ON wu.id = w.created_by
     WHERE sr.id = ANY($1::uuid[])
     ORDER BY array_position($1::uuid[], sr.id)`,
    [ids]
  );
  const itemsRes = await db.query(
    `SELECT sri.*, b.batch_no, p.name AS product_name, psr.status AS pending_status
     FROM supplier_return_items sri
     JOIN batches b ON sri.batch_id = b.id
     JOIN products p ON b.product_id = p.id
     LEFT JOIN pending_supplier_returns psr ON psr.id = sri.pending_supplier_return_id
     WHERE sri.supplier_return_id = ANY($1::uuid[])
     ORDER BY sri.created_at, sri.id`,
    [ids]
  );
  const itemsByReturn = new Map<string, any[]>();
  for (const it of itemsRes.rows) {
    itemsByReturn.set(it.supplier_return_id, [...(itemsByReturn.get(it.supplier_return_id) ?? []), it]);
  }
  return heads.rows.map((ret) => ({
    id: ret.id,
    returnNo: ret.return_no,
    source: ret.source,
    creditMode: ret.credit_mode as 'immediate' | 'await_credit',
    creditStatus: ret.credit_status as CreditStatus,
    supplierId: ret.supplier_id,
    supplierName: ret.supplier_name,
    /** Value at cost of what was returned. Not the credit: see `credit`. */
    totalAmount: new Decimal(ret.total_amount).toFixed(2),
    reason: ret.reason,
    processedBy: ret.processed_by_username,
    businessDate: ret.business_date,
    createdAt: ret.created_at,
    credit: ret.credit_id
      ? {
          id: ret.credit_id,
          amount: new Decimal(ret.credit_amount).toFixed(2),
          valueAtCost: new Decimal(ret.credit_cost).toFixed(2),
          difference: new Decimal(ret.credit_amount).minus(ret.credit_cost).toFixed(2),
          reference: ret.credit_reference,
          creditNoteId: ret.credit_note_id,
          notes: ret.credit_notes,
          businessDate: ret.credit_date,
          createdAt: ret.credit_created_at
        }
      : null,
    /** Returns from stock only; queue items are written off one by one (see items[].status). */
    writeOff: ret.write_off_reason
      ? {
          reason: ret.write_off_reason,
          valueAtCost: new Decimal(ret.write_off_cost).toFixed(2),
          businessDate: ret.write_off_date,
          writtenOffBy: ret.write_off_by
        }
      : null,
    items: (itemsByReturn.get(ret.id) ?? []).map((it: any) => ({
      id: it.id,
      batchId: it.batch_id,
      batchNo: it.batch_no,
      productName: it.product_name,
      pendingSupplierReturnId: it.pending_supplier_return_id,
      status: it.pending_status ?? null,
      quantity: new Decimal(it.quantity).toFixed(2),
      unitCost: new Decimal(it.unit_cost).toFixed(4),
      lineTotal: new Decimal(it.line_total).toFixed(2)
    }))
  }));
}

const loadSupplierReturnDto = async (db: { query: typeof pool.query }, id: string) => (await loadSupplierReturnDtos(db, [id]))[0];

export async function businessDayClosed(client: PoolClient, todayColombo: string): Promise<boolean> {
  await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${todayColombo}`]);
  const closed = await client.query(
    `SELECT 1 FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`,
    [todayColombo]
  );
  return closed.rows.length > 0;
}

/**
 * POST /api/v1/supplier-returns/pending/send
 * Step 1, "Sent to supplier": the items leave the shop on a supplier_returns document
 * (source 'pending_queue'). No stock movement (never restocked) and NO supplier ledger entry: what
 * the supplier will credit is not known yet. One transaction, audited, idempotent by
 * (user, idempotencyKey).
 */
supplierReturnRouter.post('/pending/send', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);
  const parsed = sendPendingSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.format() });
  }
  const payload = parsed.data;
  const pendingIds = [...new Set(payload.pendingIds)].sort();
  const hash = computePendingSendHash(payload);

  const replay = async (): Promise<Response | null> => {
    const existing = await pool.query(
      `SELECT id, idempotency_hash FROM supplier_returns WHERE processed_by = $1 AND idempotency_key = $2`,
      [userId, payload.idempotencyKey]
    );
    if (existing.rows.length === 0) return null;
    if (existing.rows[0].idempotency_hash !== hash) {
      return res.status(409).json({
        error: 'IDEMPOTENCY_CONFLICT',
        message: 'Idempotency key has already been used with different parameters.'
      });
    }
    return res.status(200).json({
      message: 'Sent to supplier (idempotent cached response)',
      supplierReturn: await loadSupplierReturnDto(pool, existing.rows[0].id)
    });
  };

  const cached = await replay();
  if (cached) return cached;

  try {
    return await withTransaction(async (client) => {
      const todayColombo = getColomboDateFormatted(new Date());
      if (await businessDayClosed(client, todayColombo)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'DAY_CLOSED',
          message: `Cannot process supplier return: Business date ${todayColombo} has already been closed.`
        });
      }

      const suppRes = await client.query(`SELECT id, name FROM suppliers WHERE id = $1`, [payload.supplierId]);
      if (suppRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
      }
      const supplier = suppRes.rows[0];

      const pendRes = await client.query(
        `SELECT psr.*, b.batch_no, p.name AS product_name
         FROM pending_supplier_returns psr
         JOIN batches b ON b.id = psr.batch_id
         JOIN products p ON p.id = psr.product_id
         WHERE psr.id = ANY($1::uuid[])
         ORDER BY psr.id
         FOR UPDATE OF psr`,
        [pendingIds]
      );
      if (pendRes.rows.length !== pendingIds.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'One or more pending items were not found' });
      }
      const notPending = pendRes.rows.filter((r) => r.status !== 'pending');
      if (notPending.length > 0) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'ALREADY_RESOLVED',
          message: `Not waiting to be sent: ${notPending.map((r) => `${r.product_name} (${r.batch_no}) is ${r.status}`).join(', ')}`
        });
      }
      // The batch's own supplier takes it back. Opening-stock batches have no supplier, so any supplier
      // may be chosen for those.
      const mismatched = pendRes.rows.filter((r) => r.supplier_id && r.supplier_id !== supplier.id);
      if (mismatched.length > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'SUPPLIER_MISMATCH',
          message: `These items were bought from a different supplier: ${mismatched
            .map((r) => `${r.product_name} (${r.batch_no})`)
            .join(', ')}`
        });
      }

      const lines = pendRes.rows.map((r) => {
        const qty = new Decimal(r.quantity);
        const unitCost = new Decimal(r.unit_cost);
        return { row: r, qty, unitCost, lineTotal: valueAtCostOf(qty, unitCost) };
      });
      const total = lines.reduce((s, l) => s.plus(l.lineTotal), new Decimal(0));

      const seqKey = `SRET:${todayColombo.replace(/-/g, '')}`;
      const seqRes = await client.query(
        `INSERT INTO bill_sequences (sequence_key, current_number) VALUES ($1, 1)
         ON CONFLICT (sequence_key) DO UPDATE SET current_number = bill_sequences.current_number + 1
         RETURNING current_number`,
        [seqKey]
      );
      const returnNo = `SRET-${todayColombo.replace(/-/g, '')}-${String(seqRes.rows[0].current_number).padStart(4, '0')}`;

      const retRes = await client.query(
        `INSERT INTO supplier_returns (
           supplier_id, original_purchase_id, return_no, total_amount, reason, processed_by,
           idempotency_key, idempotency_hash, business_date, source
         ) VALUES ($1, NULL, $2, $3, $4, $5, $6, $7, $8, 'pending_queue')
         RETURNING *`,
        [supplier.id, returnNo, total.toFixed(2), payload.reason.trim(), userId, payload.idempotencyKey, hash, todayColombo]
      );
      const created = retRes.rows[0];

      for (const l of lines) {
        await client.query(
          `INSERT INTO supplier_return_items (
             supplier_return_id, batch_id, quantity, unit_cost, line_total, pending_supplier_return_id
           ) VALUES ($1, $2, $3, $4, $5, $6)`,
          [created.id, l.row.batch_id, l.qty.toFixed(2), l.unitCost.toFixed(4), l.lineTotal.toFixed(2), l.row.id]
        );
        await client.query(
          `UPDATE pending_supplier_returns
           SET status = 'sent_to_supplier', supplier_return_id = $2, sent_at = NOW(), sent_by = $3
           WHERE id = $1`,
          [l.row.id, created.id, userId]
        );
      }

      // No stock_movements (never restocked) and no supplier_ledger entry (nothing confirmed yet).
      await logAuditWithClient(client, {
        userId,
        action: 'SUPPLIER_RETURN',
        entity: 'SUPPLIER_RETURN',
        entityId: created.id,
        beforeState: { pendingIds, status: 'pending' },
        afterState: {
          returnNo,
          source: 'pending_queue',
          status: 'sent_to_supplier',
          supplierId: supplier.id,
          valueAtCost: total.toFixed(2),
          itemsCount: lines.length,
          stockDeducted: false,
          ledgerPosted: false
        },
        ipAddress
      });

      await client.query('COMMIT');
      return res.status(201).json({
        message: 'Sent to supplier. Record the supplier credit when the supplier confirms it.',
        supplierReturn: await loadSupplierReturnDto(client, created.id)
      });
    });
  } catch (error: any) {
    if (error.code === '23505') {
      const cachedAfterRace = await replay().catch(nullUnlessUnavailable);
      if (cachedAfterRace) return cachedAfterRace;
    }
    console.error('Send pending supplier return error:', error);
    return sendServerError(res, error, 'Failed to send items to supplier');
  }
});

const creditSchema = z.object({
  supplierReturnId: z.string().uuid(),
  amount: z
    .union([z.string(), z.number()])
    .transform((v) => String(v).trim())
    .refine((v) => /^\d{1,10}(\.\d{1,2})?$/.test(v) && new Decimal(v).gt(0), {
      message: 'Credit amount must be greater than 0 with at most 2 decimals (refused items are written off instead)'
    }),
  reference: z.string().trim().min(1, 'The supplier credit note / reference is required').max(100),
  notes: z.string().trim().max(500).optional().nullable(),
  idempotencyKey: z.string().min(1).max(100)
});

export function computeCreditHash(payload: { supplierReturnId: string; amount: string; reference: string; notes?: string | null }): string {
  const canonical = {
    supplierReturnId: payload.supplierReturnId,
    amount: new Decimal(payload.amount).toFixed(2),
    reference: payload.reference.trim(),
    notes: payload.notes?.trim() || null
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * POST /api/v1/supplier-returns/pending/credit
 * Stage 2: the credit the supplier actually confirmed for ONE return, either a shipment sent from the
 * late-return queue or a return made from stock (owner or pharmacist).
 * Body { supplierReturnId, amount, reference, notes?, idempotencyKey }.
 * - amount may differ from the value at cost (the difference is stored and shown, not posted elsewhere).
 * - queue shipment: every item still 'sent_to_supplier' becomes 'supplier_credited'; items written off
 *   (refused) stay written off. A return can be credited once, and never a legacy 'immediate' one.
 * - one transaction: supplier_return_credits row, supplier_ledger return_debit of -amount, status
 *   change and SUPPLIER_RETURN_CREDITED audit. Idempotent by (user, idempotencyKey).
 */
supplierReturnRouter.post('/pending/credit', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);
  const parsed = creditSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', details: parsed.error.format() });
  }
  const payload = parsed.data;
  const amount = new Decimal(payload.amount);
  const hash = computeCreditHash(payload);

  const replay = async (): Promise<Response | null> => {
    const existing = await pool.query(
      `SELECT supplier_return_id, idempotency_hash FROM supplier_return_credits WHERE created_by = $1 AND idempotency_key = $2`,
      [userId, payload.idempotencyKey]
    );
    if (existing.rows.length === 0) return null;
    if (existing.rows[0].idempotency_hash !== hash) {
      return res.status(409).json({
        error: 'IDEMPOTENCY_CONFLICT',
        message: 'Idempotency key has already been used with different parameters.'
      });
    }
    return res.status(200).json({
      message: 'Supplier credit already recorded (idempotent cached response)',
      supplierReturn: await loadSupplierReturnDto(pool, existing.rows[0].supplier_return_id)
    });
  };

  const cached = await replay();
  if (cached) return cached;

  try {
    return await withTransaction(async (client) => {
      const todayColombo = getColomboDateFormatted(new Date());
      if (await businessDayClosed(client, todayColombo)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'DAY_CLOSED',
          message: `Cannot record supplier credit: Business date ${todayColombo} has already been closed.`
        });
      }

      const ret = (await lockReturnsForCredit(client, [payload.supplierReturnId])).values().next().value!;
      const valueAtCost = ret.valueAtCost;

      const suppRes = await client.query(`SELECT id, name, outstanding_balance FROM suppliers WHERE id = $1 FOR UPDATE`, [ret.supplierId]);
      const supplier = suppRes.rows[0];

      const creditRes = await client.query(
        `INSERT INTO supplier_return_credits (
           supplier_return_id, supplier_id, amount, value_at_cost, reference, notes, business_date,
           idempotency_key, idempotency_hash, created_by
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id`,
        [
          ret.id,
          supplier.id,
          amount.toFixed(2),
          valueAtCost.toFixed(2),
          payload.reference,
          payload.notes?.trim() || null,
          todayColombo,
          payload.idempotencyKey,
          hash,
          userId
        ]
      );
      const creditId = creditRes.rows[0].id;

      await markQueueItemsCredited(client, ret.pendingIds, creditId, userId);

      // The only ledger entry of the return: what the supplier confirmed, reduces our payable.
      const before = new Decimal(supplier.outstanding_balance);
      const after = before.minus(amount);
      await client.query(
        `INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
         VALUES ($1, 'return_debit', $2, $3, 'supplier_return_credit', $4, $5)`,
        [supplier.id, amount.negated().toFixed(2), after.toFixed(2), creditId, userId]
      );

      await logAuditWithClient(client, {
        userId,
        action: 'SUPPLIER_RETURN_CREDITED',
        entity: 'SUPPLIER_RETURN',
        entityId: ret.id,
        beforeState: { status: ret.source === 'stock' ? 'awaiting_credit' : 'sent_to_supplier', outstandingBalance: before.toFixed(2) },
        afterState: {
          status: ret.source === 'stock' ? 'credited' : 'supplier_credited',
          source: ret.source,
          returnNo: ret.returnNo,
          creditId,
          amount: amount.toFixed(2),
          valueAtCost: valueAtCost.toFixed(2),
          difference: amount.minus(valueAtCost).toFixed(2),
          reference: payload.reference,
          itemsCredited: ret.itemCount,
          newOutstandingBalance: after.toFixed(2)
        },
        ipAddress
      });

      await client.query('COMMIT');
      return res.status(201).json({
        message: 'Supplier credit recorded',
        supplierReturn: await loadSupplierReturnDto(client, ret.id)
      });
    });
  } catch (error: any) {
    if (error instanceof CreditRejected) {
      // A double submit of the same form waits for the first one's lock, then finds the return credited.
      const cachedAfterRace = error.code === 'ALREADY_CREDITED' ? await replay().catch(nullUnlessUnavailable) : null;
      return cachedAfterRace ?? res.status(error.status).json({ error: error.code, message: error.message });
    }
    if (error.code === '23505') {
      const cachedAfterRace = await replay().catch(nullUnlessUnavailable);
      if (cachedAfterRace) return cachedAfterRace;
      return res.status(409).json({ error: 'ALREADY_CREDITED', message: 'This return has already been credited.' });
    }
    console.error('Supplier return credit error:', error);
    return sendServerError(res, error, 'Failed to record supplier credit');
  }
});

const writeOffSchema = z.object({
  reason: z.string().trim().min(3, 'A reason of at least 3 characters is required').max(500)
});

/**
 * POST /api/v1/supplier-returns/pending/:id/write-off
 * Owner only. The supplier will not take the item back (still in the shop) or refused it (sent):
 * close it with a reason. The refund and the COGS of the original sale are untouched (the cost was
 * already expensed), so no money moves. Idempotent: repeating it on a written-off item returns it.
 */
supplierReturnRouter.post('/pending/:id/write-off', requireRoles('owner'), async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);
  const id = String(req.params.id);
  if (!z.string().uuid().safeParse(id).success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid id' });
  }
  const parsed = writeOffSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'REASON_REQUIRED', message: 'A write-off reason is required', details: parsed.error.format() });
  }
  const reason = parsed.data.reason;

  try {
    return await withTransaction(async (client) => {
      const todayColombo = getColomboDateFormatted(new Date());
      await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${todayColombo}`]);

      const rowRes = await client.query(`SELECT * FROM pending_supplier_returns WHERE id = $1 FOR UPDATE`, [id]);
      if (rowRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Pending supplier return not found' });
      }
      const row = rowRes.rows[0];
      if (row.status === 'written_off') {
        await client.query('ROLLBACK');
        const dto = await client.query(`${PENDING_SELECT} WHERE psr.id = $1`, [id]);
        return res.status(200).json({ message: 'Already written off (idempotent)', item: mapPendingRow(dto.rows[0]) });
      }
      if (row.status !== 'pending' && row.status !== 'sent_to_supplier') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'ALREADY_RESOLVED', message: `Item is already ${row.status}` });
      }

      const closed = await client.query(
        `SELECT 1 FROM day_end_closes WHERE business_date = $1 AND status = 'closed'`,
        [todayColombo]
      );
      if (closed.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'DAY_CLOSED',
          message: `Cannot write off: Business date ${todayColombo} has already been closed.`
        });
      }

      await client.query(
        `UPDATE pending_supplier_returns
         SET status = 'written_off', resolution_reason = $2, resolved_at = NOW(), resolved_by = $3
         WHERE id = $1`,
        [id, reason, userId]
      );
      await logAuditWithClient(client, {
        userId,
        action: 'PENDING_SUPPLIER_RETURN_WRITTEN_OFF',
        entity: 'PENDING_SUPPLIER_RETURN',
        entityId: id,
        beforeState: { status: row.status, supplierReturnId: row.supplier_return_id },
        afterState: {
          status: 'written_off',
          reason,
          refusedBySupplier: row.status === 'sent_to_supplier',
          productId: row.product_id,
          batchId: row.batch_id,
          quantity: new Decimal(row.quantity).toFixed(2),
          valueAtCost: valueAtCostOf(row.quantity, row.unit_cost).toFixed(2)
        },
        ipAddress
      });
      await client.query('COMMIT');

      const dto = await client.query(`${PENDING_SELECT} WHERE psr.id = $1`, [id]);
      return res.status(200).json({ message: 'Written off', item: mapPendingRow(dto.rows[0]) });
    });
  } catch (error) {
    console.error('Write-off pending supplier return error:', error);
    return sendServerError(res, error, 'Failed to write off item');
  }
});

/**
 * POST /api/v1/supplier-returns/:id/write-off
 * Owner only. A return made from stock that the supplier will not credit: close it with a reason.
 * No ledger entry (nothing was credited, so what we owe does not change) and no stock movement (the
 * units already left). Idempotent: repeating it on a written-off return gives that return back.
 */
supplierReturnRouter.post('/:id/write-off', requireRoles('owner'), async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const id = String(req.params.id);
  if (!z.string().uuid().safeParse(id).success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid id' });
  }
  const parsed = writeOffSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'REASON_REQUIRED', message: 'A write-off reason is required', details: parsed.error.format() });
  }

  try {
    return await withTransaction(async (client) => {
      const todayColombo = getColomboDateFormatted(new Date());
      const dayClosed = await businessDayClosed(client, todayColombo);

      const row = (await client.query(`SELECT id, source FROM supplier_returns WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (row?.source === 'pending_queue') {
        throw new CreditRejected(422, 'NOT_A_STOCK_RETURN', 'Items from the late-return queue are written off one by one.');
      }
      const done = await client.query(`SELECT 1 FROM supplier_return_write_offs WHERE supplier_return_id = $1`, [id]);
      if (done.rows.length > 0) {
        await client.query('ROLLBACK');
        return res.status(200).json({ message: 'Already written off (idempotent)', supplierReturn: await loadSupplierReturnDto(client, id) });
      }
      // Same checks as a credit: found, not a legacy return, not credited yet.
      const ret = (await lockReturnsForCredit(client, [id])).values().next().value!;
      if (dayClosed) {
        throw new CreditRejected(400, 'DAY_CLOSED', `Cannot write off: Business date ${todayColombo} has already been closed.`);
      }

      await client.query(
        `INSERT INTO supplier_return_write_offs (supplier_return_id, value_at_cost, reason, business_date, created_by)
         VALUES ($1, $2, $3, $4, $5)`,
        [id, ret.valueAtCost.toFixed(2), parsed.data.reason, todayColombo, userId]
      );
      await logAuditWithClient(client, {
        userId,
        action: 'SUPPLIER_RETURN_WRITTEN_OFF',
        entity: 'SUPPLIER_RETURN',
        entityId: id,
        beforeState: { status: 'awaiting_credit' },
        afterState: {
          status: 'written_off',
          returnNo: ret.returnNo,
          supplierId: ret.supplierId,
          reason: parsed.data.reason,
          valueAtCost: ret.valueAtCost.toFixed(2),
          ledgerPosted: false
        },
        ipAddress: getClientIp(req)
      });
      await client.query('COMMIT');
      return res.status(200).json({ message: 'Written off', supplierReturn: await loadSupplierReturnDto(client, id) });
    });
  } catch (error) {
    if (error instanceof CreditRejected) {
      return res.status(error.status).json({ error: error.code, message: error.message });
    }
    console.error('Write-off supplier return error:', error);
    return sendServerError(res, error, 'Failed to write off the supplier return');
  }
});
