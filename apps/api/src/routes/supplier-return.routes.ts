import { Router, Response } from 'express';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import Decimal from 'decimal.js';
import crypto from 'crypto';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAuditWithClient } from '../services/audit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted } from '../utils/date.js';

export const supplierReturnRouter = Router();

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
 * Return batches to supplier: reduces stock via stock_movements (supplier_return), writes supplier_ledger (return_debit)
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

  // Idempotency check
  if (payload.idempotencyKey) {
    try {
      const existingRes = await pool.query(
        `SELECT sr.*, s.name as supplier_name
         FROM supplier_returns sr
         JOIN suppliers s ON sr.supplier_id = s.id
         WHERE sr.processed_by = $1 AND sr.idempotency_key = $2`,
        [userId, payload.idempotencyKey]
      );

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];
        if (existing.idempotency_hash !== idempotencyHash) {
          return res.status(409).json({
            error: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key has already been used with different supplier return parameters.'
          });
        }

        const itemsRes = await pool.query(
          `SELECT sri.*, b.batch_no, p.name as product_name
           FROM supplier_return_items sri
           JOIN batches b ON sri.batch_id = b.id
           JOIN products p ON b.product_id = p.id
           WHERE sri.supplier_return_id = $1`,
          [existing.id]
        );

        return res.status(200).json({
          message: 'Supplier return completed (idempotent cached response)',
          supplierReturn: {
            id: existing.id,
            returnNo: existing.return_no,
            supplierId: existing.supplier_id,
            supplierName: existing.supplier_name,
            totalAmount: new Decimal(existing.total_amount).toFixed(2),
            reason: existing.reason,
            businessDate: existing.business_date,
            createdAt: existing.created_at,
            items: itemsRes.rows.map((it) => ({
              id: it.id,
              batchId: it.batch_id,
              batchNo: it.batch_no,
              productName: it.product_name,
              quantity: new Decimal(it.quantity).toFixed(2),
              unitCost: new Decimal(it.unit_cost).toFixed(4),
              lineTotal: new Decimal(it.line_total).toFixed(2)
            }))
          }
        });
      }
    } catch (err: any) {
      console.error('Supplier return idempotency check error:', err);
    }
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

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
         reason, processed_by, idempotency_key, idempotency_hash, business_date
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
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
    const createdItems: any[] = [];

    // 6. Insert supplier_return_items and write stock_movements (supplier_return with negative qty_change)
    for (const it of processedItems) {
      const itRes = await client.query(
        `INSERT INTO supplier_return_items (
           supplier_return_id, batch_id, quantity, unit_cost, line_total
         ) VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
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

      createdItems.push({
        ...itRes.rows[0],
        batch_no: it.batchNo,
        product_name: it.productName
      });
    }

    // 7. Update supplier_ledger: return_debit reduces outstanding payable
    const currentPayable = new Decimal(supplier.outstanding_balance);
    const newPayable = currentPayable.minus(totalReturnAmountDec);

    await client.query(
      `INSERT INTO supplier_ledger (
         supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by
       ) VALUES ($1, 'return_debit', $2, $3, 'supplier_return', $4, $5)`,
      [
        supplier.id,
        totalReturnAmountDec.negated().toFixed(2), // Negative decreases payable
        newPayable.toFixed(2),
        createdReturn.id,
        userId
      ]
    );

    // 8. Audit logging
    await logAuditWithClient(client, {
      userId,
      action: 'SUPPLIER_RETURN',
      entity: 'SUPPLIER_RETURN',
      entityId: createdReturn.id,
      beforeState: { supplierId: supplier.id, outstandingBalance: currentPayable.toFixed(2) },
      afterState: {
        returnNo,
        totalAmount: totalReturnAmountDec.toFixed(2),
        itemsCount: createdItems.length,
        newOutstandingBalance: newPayable.toFixed(2)
      },
      ipAddress
    });

    await client.query('COMMIT');

    return res.status(201).json({
      message: 'Supplier return processed successfully',
      supplierReturn: {
        id: createdReturn.id,
        returnNo: createdReturn.return_no,
        supplierId: createdReturn.supplier_id,
        supplierName: supplier.name,
        totalAmount: totalReturnAmountDec.toFixed(2),
        reason: createdReturn.reason,
        businessDate: createdReturn.business_date,
        createdAt: createdReturn.created_at,
        items: createdItems.map((it) => ({
          id: it.id,
          batchId: it.batch_id,
          batchNo: it.batch_no,
          productName: it.product_name,
          quantity: new Decimal(it.quantity).toFixed(2),
          unitCost: new Decimal(it.unit_cost).toFixed(4),
          lineTotal: new Decimal(it.line_total).toFixed(2)
        }))
      }
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    if (error.code === '23505' && payload.idempotencyKey) {
      try {
        const existingRes = await pool.query(
          `SELECT sr.*, s.name as supplier_name
           FROM supplier_returns sr
           JOIN suppliers s ON sr.supplier_id = s.id
           WHERE sr.processed_by = $1 AND sr.idempotency_key = $2`,
          [userId, payload.idempotencyKey]
        );
        if (existingRes.rows.length > 0) {
          const existing = existingRes.rows[0];
          if (existing.idempotency_hash !== idempotencyHash) {
            return res.status(409).json({
              error: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency key has already been used with different supplier return parameters.'
            });
          }
          const itemsRes = await pool.query(
            `SELECT sri.*, b.batch_no, p.name as product_name
             FROM supplier_return_items sri
             JOIN batches b ON sri.batch_id = b.id
             JOIN products p ON b.product_id = p.id
             WHERE sri.supplier_return_id = $1`,
            [existing.id]
          );
          return res.status(200).json({
            message: 'Supplier return completed (idempotent cached response)',
            supplierReturn: {
              id: existing.id,
              returnNo: existing.return_no,
              supplierId: existing.supplier_id,
              supplierName: existing.supplier_name,
              totalAmount: new Decimal(existing.total_amount).toFixed(2),
              reason: existing.reason,
              businessDate: existing.business_date,
              createdAt: existing.created_at,
              items: itemsRes.rows.map((it) => ({
                id: it.id,
                batchId: it.batch_id,
                batchNo: it.batch_no,
                productName: it.product_name,
                quantity: new Decimal(it.quantity).toFixed(2),
                unitCost: new Decimal(it.unit_cost).toFixed(4),
                lineTotal: new Decimal(it.line_total).toFixed(2)
              }))
            }
          });
        }
      } catch (cacheErr) {
        console.error('Supplier return 23505 cache fetch error:', cacheErr);
      }
    }
    console.error('Supplier return error:', error);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to process supplier return',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  } finally {
    client.release();
  }
});

/**
 * GET /api/v1/supplier-returns
 * List supplier returns
 */
supplierReturnRouter.get('/', async (req: AuthenticatedRequest, res: Response) => {
  const { supplierId } = req.query;

  try {
    const params: any[] = [];
    let whereClause = '';
    if (supplierId && typeof supplierId === 'string') {
      whereClause = 'WHERE sr.supplier_id = $1';
      params.push(supplierId);
    }

    const returnsRes = await pool.query(
      `SELECT sr.*, s.name as supplier_name, u.username as processed_by_username
       FROM supplier_returns sr
       JOIN suppliers s ON sr.supplier_id = s.id
       JOIN users u ON sr.processed_by = u.id
       ${whereClause}
       ORDER BY sr.created_at DESC`,
      params
    );

    const returnsWithItems = [];
    for (const ret of returnsRes.rows) {
      const itemsRes = await pool.query(
        `SELECT sri.*, b.batch_no, p.name as product_name
         FROM supplier_return_items sri
         JOIN batches b ON sri.batch_id = b.id
         JOIN products p ON b.product_id = p.id
         WHERE sri.supplier_return_id = $1`,
        [ret.id]
      );

      returnsWithItems.push({
        id: ret.id,
        returnNo: ret.return_no,
        supplierId: ret.supplier_id,
        supplierName: ret.supplier_name,
        totalAmount: new Decimal(ret.total_amount).toFixed(2),
        reason: ret.reason,
        processedBy: ret.processed_by_username,
        businessDate: ret.business_date,
        createdAt: ret.created_at,
        items: itemsRes.rows.map((it) => ({
          id: it.id,
          batchId: it.batch_id,
          batchNo: it.batch_no,
          productName: it.product_name,
          quantity: new Decimal(it.quantity).toFixed(2),
          unitCost: new Decimal(it.unit_cost).toFixed(4),
          lineTotal: new Decimal(it.line_total).toFixed(2)
        }))
      });
    }

    return res.json({ supplierReturns: returnsWithItems });
  } catch (error: any) {
    console.error('List supplier returns error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to retrieve supplier returns' });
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
  return { pendingCount: r.rows[0].pending as number, awaitingCreditCount: r.rows[0].sent as number };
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
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to retrieve pending supplier returns' });
  }
});

/** GET /api/v1/supplier-returns/pending/count  (nav badge: items needing an action) */
supplierReturnRouter.get('/pending/count', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    return res.json(await countOpen(pool));
  } catch (error) {
    console.error('Pending supplier return count error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to count pending supplier returns' });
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

async function loadSupplierReturnDto(db: { query: typeof pool.query }, supplierReturnId: string) {
  const head = await db.query(
    `SELECT sr.*, s.name AS supplier_name FROM supplier_returns sr JOIN suppliers s ON s.id = sr.supplier_id WHERE sr.id = $1`,
    [supplierReturnId]
  );
  const ret = head.rows[0];
  const itemsRes = await db.query(
    `SELECT sri.*, b.batch_no, p.name AS product_name, psr.status AS pending_status
     FROM supplier_return_items sri
     JOIN batches b ON sri.batch_id = b.id
     JOIN products p ON b.product_id = p.id
     LEFT JOIN pending_supplier_returns psr ON psr.id = sri.pending_supplier_return_id
     WHERE sri.supplier_return_id = $1
     ORDER BY sri.created_at, sri.id`,
    [supplierReturnId]
  );
  const creditRes = await db.query(
    `SELECT id, amount::text, value_at_cost::text, reference, notes, business_date::text, created_at
     FROM supplier_return_credits WHERE supplier_return_id = $1`,
    [supplierReturnId]
  );
  const credit = creditRes.rows[0];
  return {
    id: ret.id,
    returnNo: ret.return_no,
    source: ret.source,
    supplierId: ret.supplier_id,
    supplierName: ret.supplier_name,
    /** Value at cost of what was sent (no ledger entry until the supplier confirms a credit). */
    totalAmount: new Decimal(ret.total_amount).toFixed(2),
    reason: ret.reason,
    businessDate: ret.business_date,
    createdAt: ret.created_at,
    credit: credit
      ? {
          id: credit.id,
          amount: new Decimal(credit.amount).toFixed(2),
          valueAtCost: new Decimal(credit.value_at_cost).toFixed(2),
          difference: new Decimal(credit.amount).minus(credit.value_at_cost).toFixed(2),
          reference: credit.reference,
          notes: credit.notes,
          businessDate: credit.business_date,
          createdAt: credit.created_at
        }
      : null,
    items: itemsRes.rows.map((it: any) => ({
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
  };
}

async function businessDayClosed(client: PoolClient, todayColombo: string): Promise<boolean> {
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

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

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
      supplierReturn: await loadSupplierReturnDto(pool, created.id)
    });
  } catch (error: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error.code === '23505') {
      const cachedAfterRace = await replay().catch(() => null);
      if (cachedAfterRace) return cachedAfterRace;
    }
    console.error('Send pending supplier return error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to send items to supplier' });
  } finally {
    client.release();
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
 * Step 2, "Supplier credited": the credit the supplier actually confirmed for a shipment sent from
 * the queue (owner or pharmacist). Body { supplierReturnId, amount, reference, notes?, idempotencyKey }.
 * - amount may differ from the value at cost (the difference is shown, not posted elsewhere).
 * - every item of the shipment still 'sent_to_supplier' becomes 'supplier_credited'; items written
 *   off (refused) stay written off. A shipment can be credited once.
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

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const todayColombo = getColomboDateFormatted(new Date());
    if (await businessDayClosed(client, todayColombo)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'DAY_CLOSED',
        message: `Cannot record supplier credit: Business date ${todayColombo} has already been closed.`
      });
    }

    const retRes = await client.query(
      `SELECT id, supplier_id, return_no, source FROM supplier_returns WHERE id = $1 FOR UPDATE`,
      [payload.supplierReturnId]
    );
    if (retRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier return not found' });
    }
    const ret = retRes.rows[0];
    if (ret.source !== 'pending_queue') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'NOT_A_QUEUE_RETURN',
        message: 'Only returns sent from the late-return queue take a supplier credit here.'
      });
    }
    const already = await client.query(`SELECT id FROM supplier_return_credits WHERE supplier_return_id = $1`, [ret.id]);
    if (already.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'ALREADY_CREDITED', message: `Return ${ret.return_no} has already been credited.` });
    }

    const itemsRes = await client.query(
      `SELECT * FROM pending_supplier_returns WHERE supplier_return_id = $1 ORDER BY id FOR UPDATE`,
      [ret.id]
    );
    const toCredit = itemsRes.rows.filter((r) => r.status === 'sent_to_supplier');
    if (toCredit.length === 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: 'NOTHING_TO_CREDIT',
        message: `No item of ${ret.return_no} is waiting for a supplier credit (all written off?).`
      });
    }
    const valueAtCost = toCredit.reduce((s, r) => s.plus(valueAtCostOf(r.quantity, r.unit_cost)), new Decimal(0));

    const suppRes = await client.query(`SELECT id, name, outstanding_balance FROM suppliers WHERE id = $1 FOR UPDATE`, [ret.supplier_id]);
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

    for (const r of toCredit) {
      await client.query(
        `UPDATE pending_supplier_returns
         SET status = 'supplier_credited', supplier_credit_id = $2, resolved_at = NOW(), resolved_by = $3
         WHERE id = $1`,
        [r.id, creditId, userId]
      );
    }

    // The only ledger entry of the late-return flow: what the supplier confirmed, reduces our payable.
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
      beforeState: { status: 'sent_to_supplier', outstandingBalance: before.toFixed(2) },
      afterState: {
        status: 'supplier_credited',
        returnNo: ret.return_no,
        creditId,
        amount: amount.toFixed(2),
        valueAtCost: valueAtCost.toFixed(2),
        difference: amount.minus(valueAtCost).toFixed(2),
        reference: payload.reference,
        itemsCredited: toCredit.length,
        newOutstandingBalance: after.toFixed(2)
      },
      ipAddress
    });

    await client.query('COMMIT');
    return res.status(201).json({
      message: 'Supplier credit recorded',
      supplierReturn: await loadSupplierReturnDto(pool, ret.id)
    });
  } catch (error: any) {
    await client.query('ROLLBACK').catch(() => undefined);
    if (error.code === '23505') {
      const cachedAfterRace = await replay().catch(() => null);
      if (cachedAfterRace) return cachedAfterRace;
      return res.status(409).json({ error: 'ALREADY_CREDITED', message: 'This return has already been credited.' });
    }
    console.error('Supplier return credit error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to record supplier credit' });
  } finally {
    client.release();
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

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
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
      const dto = await pool.query(`${PENDING_SELECT} WHERE psr.id = $1`, [id]);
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

    const dto = await pool.query(`${PENDING_SELECT} WHERE psr.id = $1`, [id]);
    return res.status(200).json({ message: 'Written off', item: mapPendingRow(dto.rows[0]) });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Write-off pending supplier return error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to write off item' });
  } finally {
    client.release();
  }
});
