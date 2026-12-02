import { Router, Response } from 'express';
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
