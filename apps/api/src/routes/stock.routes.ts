import express, { Router, Response } from 'express';
import { z } from 'zod';
import crypto from 'crypto';
import Decimal from 'decimal.js';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { logAuditWithClient } from '../services/audit.service.js';
import { parseCsv, sanitizeCsvFormula, CSV_MAX_FILE_SIZE_BYTES, CSV_MAX_ROW_COUNT } from '../utils/csv.js';
import { getColomboDateFormatted } from '../utils/date.js';

const router = Router();

// Stock management and inventory inspection is strictly restricted to Owner and Pharmacist
// Cashier gets 403 Forbidden on all routes in this module
router.use(authenticate, requireRoles('owner', 'pharmacist'));

const stockAdjustmentSchema = z.object({
  batchId: z.string().uuid('Valid batch ID is required'),
  adjustmentType: z.enum(['damage', 'expired_write_off', 'correction']),
  quantityChange: z.number().refine((val) => val !== 0, {
    message: 'Quantity change must not be zero'
  }),
  reason: z.string().min(3, 'Adjustment reason is mandatory and must be at least 3 characters long').trim()
});

/**
 * POST /api/v1/stock/adjustments
 * Execute a stock adjustment in ONE atomic DB transaction:
 * - Writes stock_movements (type 'adjustment')
 * - Links stock_adjustments.movement_id
 * - Disallows taking batch stock below zero
 * - Enforces owner approval if cost value exceeds settings threshold
 * - Writes audit log
 */
router.post('/adjustments', async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const parseResult = stockAdjustmentSchema.safeParse(req.body);

  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const { batchId, adjustmentType, quantityChange, reason } = parseResult.data;
  const userId = req.user!.id;
  const userRole = req.user!.role;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Lock the target batch
    const batchRes = await client.query(
      `SELECT b.*, p.name as product_name
       FROM batches b
       JOIN products p ON b.product_id = p.id
       WHERE b.id = $1
       FOR UPDATE`,
      [batchId]
    );

    if (batchRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Batch not found' });
    }

    const batch = batchRes.rows[0];
    const currentQty = Number(batch.current_quantity);
    const newQty = Math.round((currentQty + quantityChange) * 100) / 100;

    // 2. Prevent negative stock
    if (newQty < 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'NEGATIVE_STOCK_DISALLOWED',
        message: `Adjustment would result in negative stock. Current: ${currentQty}, change: ${quantityChange}, resulting: ${newQty}`
      });
    }

    // 3. Expiry verification for expired_write_off: batch must actually be expired
    const todayStr = new Date().toISOString().split('T')[0];
    const expiryDateStr = new Date(batch.expiry_date).toISOString().split('T')[0];
    const isExpired = expiryDateStr < todayStr;
    if (adjustmentType === 'expired_write_off' && !isExpired) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'BATCH_NOT_EXPIRED',
        message: `Cannot perform expired write-off: batch '${batch.batch_no}' has not expired yet (expiry date: ${expiryDateStr}).`
      });
    }

    // 4. Check owner approval thresholds & cumulative limits from settings
    const costPrice = Number(batch.cost_price);
    const adjustmentValue = Math.round(Math.abs(quantityChange) * costPrice * 100) / 100;

    const settingsRes = await client.query(
      `SELECT value FROM settings WHERE key = 'inventory_settings'`
    );
    const invSettings = settingsRes.rows[0]?.value || {};
    const maxThreshold = typeof invSettings.max_unapproved_adjustment_cost === 'number'
      ? invSettings.max_unapproved_adjustment_cost
      : 5000.00;

    if (adjustmentValue > maxThreshold && userRole !== 'owner') {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'OWNER_APPROVAL_REQUIRED',
        message: `Adjustment value of Rs. ${adjustmentValue.toFixed(2)} exceeds the threshold of Rs. ${maxThreshold.toFixed(2)}. Owner approval is required.`
      });
    }

    // Positive stock correction above threshold requires owner role
    const positiveCorrectionOwnerThreshold = typeof invSettings.positive_correction_owner_threshold === 'number'
      ? invSettings.positive_correction_owner_threshold
      : 1000.00;

    if (adjustmentType === 'correction' && quantityChange > 0 && adjustmentValue > positiveCorrectionOwnerThreshold && userRole !== 'owner') {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'OWNER_APPROVAL_REQUIRED',
        message: `Positive stock correction value of Rs. ${adjustmentValue.toFixed(2)} exceeds threshold of Rs. ${positiveCorrectionOwnerThreshold.toFixed(2)}. Owner role required.`
      });
    }

    // Cumulative daily limit check per user
    const maxDailyLimit = typeof invSettings.max_daily_adjustment_cost_per_user === 'number'
      ? invSettings.max_daily_adjustment_cost_per_user
      : 10000.00;

    const dailyRes = await client.query(
      `SELECT COALESCE(SUM(ROUND(ABS(sa.quantity_change) * b.cost_price, 2)), 0.00)::NUMERIC(12,2) AS daily_total
       FROM stock_adjustments sa
       JOIN batches b ON sa.batch_id = b.id
       WHERE sa.adjusted_by = $1 AND sa.created_at >= CURRENT_DATE`,
      [userId]
    );
    const userDailyTotal = Number(dailyRes.rows[0]?.daily_total || 0);

    if (userDailyTotal + adjustmentValue > maxDailyLimit && userRole !== 'owner') {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'DAILY_LIMIT_EXCEEDED',
        message: `Cumulative daily stock adjustment limit of Rs. ${maxDailyLimit.toFixed(2)} exceeded (today: Rs. ${userDailyTotal.toFixed(2)}, requested: Rs. ${adjustmentValue.toFixed(2)}). Owner override required.`
      });
    }

    // 5. Insert into stock_movements (triggers apply_stock_movement_to_batch which updates batches.current_quantity)
    const movRes = await client.query(
      `INSERT INTO stock_movements (
         batch_id, movement_type, qty_change, ref_type, ref_id, created_by
       ) VALUES ($1, 'adjustment', $2, 'stock_adjustment', gen_random_uuid(), $3)
       RETURNING id, created_at`,
      [batchId, quantityChange, userId]
    );
    const movement = movRes.rows[0];

    // 5. Insert into stock_adjustments, linking movement_id
    const adjRes = await client.query(
      `INSERT INTO stock_adjustments (
         batch_id, adjustment_type, quantity_change, reason, adjusted_by, movement_id
       ) VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, adjustment_type, quantity_change, reason, created_at`,
      [batchId, adjustmentType, quantityChange, reason, userId, movement.id]
    );
    const adjustment = adjRes.rows[0];

    // 6. Write audit log in same transaction
    await logAuditWithClient(client, {
      userId,
      action: 'STOCK_ADJUSTMENT',
      entity: 'BATCH',
      entityId: batchId,
      beforeState: {
        batchNo: batch.batch_no,
        productName: batch.product_name,
        currentQuantity: currentQty
      },
      afterState: {
        adjustmentId: adjustment.id,
        movementId: movement.id,
        adjustmentType,
        quantityChange,
        adjustmentCostValue: adjustmentValue,
        newQuantity: newQty,
        reason
      },
      ipAddress
    });

    await client.query('COMMIT');

    return res.status(201).json({
      message: 'Stock adjustment applied successfully',
      adjustment: {
        id: adjustment.id,
        batchId,
        batchNo: batch.batch_no,
        productName: batch.product_name,
        adjustmentType: adjustment.adjustment_type,
        quantityChange: adjustment.quantity_change,
        previousQuantity: currentQty,
        newQuantity: newQty,
        costValue: adjustmentValue,
        reason: adjustment.reason,
        movementId: movement.id,
        createdAt: adjustment.created_at
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Stock adjustment error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to record stock adjustment' });
  } finally {
    client.release();
  }
});

/**
 * GET /api/v1/stock/adjustments
 * List stock adjustments with filters
 */
router.get('/adjustments', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const limit = Math.min(parseInt(String(req.query.limit || '50'), 10), 100);
    const offset = parseInt(String(req.query.offset || '0'), 10);
    const batchId = req.query.batchId ? String(req.query.batchId) : null;
    const adjustmentType = req.query.adjustmentType ? String(req.query.adjustmentType) : null;

    const whereClauses: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (batchId) {
      whereClauses.push(`sa.batch_id = $${idx++}`);
      values.push(batchId);
    }
    if (adjustmentType) {
      whereClauses.push(`sa.adjustment_type = $${idx++}`);
      values.push(adjustmentType);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRes = await pool.query(`SELECT COUNT(*)::INT as total FROM stock_adjustments sa ${whereSql}`, values);
    const total = countRes.rows[0].total;

    const query = `
      SELECT 
        sa.id,
        sa.batch_id,
        b.batch_no,
        b.cost_price,
        p.id as product_id,
        p.name as product_name,
        sa.adjustment_type,
        sa.quantity_change,
        ROUND(ABS(sa.quantity_change) * b.cost_price, 2) as cost_value,
        sa.reason,
        sa.movement_id,
        u.full_name as adjusted_by_name,
        sa.created_at
      FROM stock_adjustments sa
      JOIN batches b ON sa.batch_id = b.id
      JOIN products p ON b.product_id = p.id
      JOIN users u ON sa.adjusted_by = u.id
      ${whereSql}
      ORDER BY sa.created_at DESC
      LIMIT $${idx++} OFFSET $${idx++}
    `;
    values.push(limit, offset);

    const listRes = await pool.query(query, values);

    return res.json({
      total,
      limit,
      offset,
      adjustments: listRes.rows.map((row) => ({
        id: row.id,
        batchId: row.batch_id,
        batchNo: row.batch_no,
        productId: row.product_id,
        productName: row.product_name,
        adjustmentType: row.adjustment_type,
        quantityChange: row.quantity_change,
        costPrice: row.cost_price,
        costValue: row.cost_value,
        reason: row.reason,
        movementId: row.movement_id,
        adjustedBy: row.adjusted_by_name,
        createdAt: row.created_at
      }))
    });
  } catch (error) {
    console.error('List adjustments error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to list stock adjustments' });
  }
});

/**
 * GET /api/v1/stock/low-stock
 * List products where non-expired active stock <= reorder_level, with value-at-cost
 */
router.get('/low-stock', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const query = `
      SELECT 
        p.id,
        p.name,
        p.generic_name,
        p.barcode,
        p.category,
        p.unit,
        p.pack_size,
        p.reorder_level,
        COALESCE(SUM(b.current_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE AND b.is_active = true), 0)::NUMERIC(12,2) AS current_stock,
        COALESCE(ROUND(SUM(b.current_quantity * b.cost_price) FILTER (WHERE b.expiry_date >= CURRENT_DATE AND b.is_active = true), 2), 0.00)::NUMERIC(12,2) AS value_at_cost,
        COUNT(b.id) FILTER (WHERE b.current_quantity > 0 AND b.expiry_date >= CURRENT_DATE AND b.is_active = true)::INT AS active_batch_count
      FROM products p
      LEFT JOIN batches b ON p.id = b.product_id
      WHERE p.is_active = true
      GROUP BY p.id
      HAVING COALESCE(SUM(b.current_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE AND b.is_active = true), 0) <= p.reorder_level
      ORDER BY (COALESCE(SUM(b.current_quantity) FILTER (WHERE b.expiry_date >= CURRENT_DATE AND b.is_active = true), 0) - p.reorder_level) ASC, p.name ASC
    `;

    const result = await pool.query(query);

    return res.json({
      count: result.rows.length,
      products: result.rows.map((row) => ({
        id: row.id,
        name: row.name,
        genericName: row.generic_name,
        barcode: row.barcode,
        category: row.category,
        unit: row.unit,
        packSize: row.pack_size,
        reorderLevel: row.reorder_level,
        currentStock: row.current_stock,
        valueAtCost: row.value_at_cost,
        activeBatchCount: row.active_batch_count
      }))
    });
  } catch (error) {
    console.error('Low stock error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to retrieve low stock list' });
  }
});

/**
 * GET /api/v1/stock/expiring
 * List batches expiring in 30, 60, or 90 days with remaining quantity and value-at-cost
 */
router.get('/expiring', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const days = parseInt(String(req.query.days || '90'), 10);
    const validDays = [30, 60, 90].includes(days) ? days : 90;

    const query = `
      SELECT 
        b.id as batch_id,
        b.batch_no,
        b.expiry_date,
        (b.expiry_date - CURRENT_DATE)::INT as days_until_expiry,
        b.current_quantity,
        b.cost_price,
        b.mrp,
        ROUND(b.current_quantity * b.cost_price, 2) as value_at_cost,
        p.id as product_id,
        p.name as product_name,
        p.generic_name,
        p.unit,
        s.name as supplier_name
      FROM batches b
      JOIN products p ON b.product_id = p.id
      LEFT JOIN suppliers s ON b.supplier_id = s.id
      WHERE b.is_active = true
        AND b.current_quantity > 0
        AND b.expiry_date >= CURRENT_DATE
        AND b.expiry_date <= CURRENT_DATE + ($1 * INTERVAL '1 day')
      ORDER BY b.expiry_date ASC, b.current_quantity DESC
    `;

    const result = await pool.query(query, [validDays]);

    const totalExpiringStock = result.rows.reduce((sum, r) => sum + Number(r.current_quantity), 0);
    const totalExpiringValue = result.rows.reduce((sum, r) => sum + Number(r.value_at_cost), 0);

    return res.json({
      daysWindow: validDays,
      batchCount: result.rows.length,
      totalExpiringStock: Math.round(totalExpiringStock * 100) / 100,
      totalExpiringValueAtCost: Math.round(totalExpiringValue * 100) / 100,
      batches: result.rows.map((r) => ({
        batchId: r.batch_id,
        batchNo: r.batch_no,
        expiryDate: r.expiry_date,
        daysUntilExpiry: r.days_until_expiry,
        currentQuantity: r.current_quantity,
        costPrice: r.cost_price,
        mrp: r.mrp,
        valueAtCost: r.value_at_cost,
        productId: r.product_id,
        productName: r.product_name,
        genericName: r.generic_name,
        unit: r.unit,
        supplierName: r.supplier_name
      }))
    });
  } catch (error) {
    console.error('Expiring stock error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to retrieve expiring stock list' });
  }
});

/**
 * GET /api/v1/stock/expired
 * List already expired batches that still have positive stock (candidates for write-off), with value-at-cost
 */
router.get('/expired', async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const query = `
      SELECT 
        b.id as batch_id,
        b.batch_no,
        b.expiry_date,
        (CURRENT_DATE - b.expiry_date)::INT as days_expired,
        b.current_quantity,
        b.cost_price,
        b.mrp,
        ROUND(b.current_quantity * b.cost_price, 2) as value_at_cost,
        p.id as product_id,
        p.name as product_name,
        p.generic_name,
        p.unit,
        s.name as supplier_name
      FROM batches b
      JOIN products p ON b.product_id = p.id
      LEFT JOIN suppliers s ON b.supplier_id = s.id
      WHERE b.is_active = true
        AND b.current_quantity > 0
        AND b.expiry_date < CURRENT_DATE
      ORDER BY b.expiry_date ASC, b.current_quantity DESC
    `;

    const result = await pool.query(query);

    const totalExpiredStock = result.rows.reduce((sum, r) => sum + Number(r.current_quantity), 0);
    const totalExpiredValue = result.rows.reduce((sum, r) => sum + Number(r.value_at_cost), 0);

    return res.json({
      batchCount: result.rows.length,
      totalExpiredStock: Math.round(totalExpiredStock * 100) / 100,
      totalExpiredValueAtCost: Math.round(totalExpiredValue * 100) / 100,
      batches: result.rows.map((r) => ({
        batchId: r.batch_id,
        batchNo: r.batch_no,
        expiryDate: r.expiry_date,
        daysExpired: r.days_expired,
        currentQuantity: r.current_quantity,
        costPrice: r.cost_price,
        mrp: r.mrp,
        valueAtCost: r.value_at_cost,
        productId: r.product_id,
        productName: r.product_name,
        genericName: r.generic_name,
        unit: r.unit,
        supplierName: r.supplier_name
      }))
    });
  } catch (error) {
    console.error('Expired stock error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to retrieve expired stock list' });
  }
});

import { reconcileBatchStock } from '../services/fefo.service.js';

/**
 * GET /api/v1/stock/reconcile/:batchId
 * Reconcile batches.current_quantity with SUM(stock_movements.qty_change) strictly in SQL
 */
router.get('/reconcile/:batchId', async (req: AuthenticatedRequest, res: Response) => {
  const batchId = String(req.params.batchId);

  try {
    const recon = await reconcileBatchStock(pool, batchId);

    const movCountRes = await pool.query(
      `SELECT COUNT(id)::int as movement_count FROM stock_movements WHERE batch_id = $1`,
      [batchId]
    );

    return res.json({
      batchId: recon.batchId,
      batchNo: recon.batchNo,
      currentQuantity: recon.currentQuantity,
      movementsSum: recon.movementSum,
      movementCount: movCountRes.rows[0]?.movement_count || 0,
      isReconciled: recon.reconciled,
      discrepancy: recon.reconciled ? 0 : 'mismatch'
    });
  } catch (error: any) {
    if (error.message?.includes('not found')) {
      return res.status(404).json({ error: 'NOT_FOUND', message: error.message });
    }
    console.error('Reconcile batch error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to reconcile batch' });
  }
});

function extractMultipartCsv(rawBody: string, contentType: string): { csvText: string; filename?: string } {
  const boundaryMatch = contentType.match(/boundary=([^;]+)/i);
  if (!boundaryMatch) return { csvText: rawBody };
  const boundary = boundaryMatch[1].replace(/^"|"$/g, '');
  const parts = rawBody.split(`--${boundary}`);
  for (const part of parts) {
    if (part.includes('Content-Disposition') && (part.includes('filename=') || part.includes('name="file"') || part.includes('name="csv"'))) {
      const fnMatch = part.match(/filename="([^"]+)"/i);
      const headerEnd = part.indexOf('\r\n\r\n') !== -1 ? part.indexOf('\r\n\r\n') + 4 : part.indexOf('\n\n') + 2;
      if (headerEnd > 1) {
        const body = part.slice(headerEnd).replace(/\r?\n--$/, '').trimEnd();
        return { csvText: body, filename: fnMatch?.[1] };
      }
    }
  }
  return { csvText: rawBody };
}

function isValidIsoCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * POST /api/v1/stock/opening-import
 * Opening stock batch import (Owner ONLY)
 */
router.post(
  '/opening-import',
  requireRoles('owner'),
  express.text({ type: ['text/csv', 'multipart/form-data'], limit: '5mb' }),
  async (req: AuthenticatedRequest, res: Response) => {
    const ipAddress = getClientIp(req);
    const userId = req.user!.id;
    const isDryRun =
      req.query.dry_run === 'true' ||
      req.query.dryRun === 'true' ||
      req.body?.dry_run === true ||
      req.body?.dryRun === true;

    let rawRows: Record<string, any>[] = [];
    let filename: string | null = typeof req.body?.filename === 'string' ? req.body.filename : null;
    let hashSource = '';

    const contentType = String(req.headers['content-type'] || '');
    if (typeof req.body === 'string') {
      if (Buffer.byteLength(req.body, 'utf8') > CSV_MAX_FILE_SIZE_BYTES) {
        return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'CSV file size exceeds 5MB limit' });
      }
      const extracted = contentType.includes('multipart/form-data')
        ? extractMultipartCsv(req.body, contentType)
        : { csvText: req.body };
      if (extracted.filename) filename = extracted.filename;
      hashSource = extracted.csvText;
      const parsed = parseCsv(extracted.csvText);
      if (parsed.errors.length > 0 && parsed.rows.length === 0) {
        return res.status(400).json({ error: 'CSV_PARSE_FAILED', errors: parsed.errors });
      }
      rawRows = parsed.rows;
    } else if (typeof req.body?.csvContent === 'string') {
      if (Buffer.byteLength(req.body.csvContent, 'utf8') > CSV_MAX_FILE_SIZE_BYTES) {
        return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'CSV file size exceeds 5MB limit' });
      }
      hashSource = req.body.csvContent;
      const parsed = parseCsv(req.body.csvContent);
      if (parsed.errors.length > 0 && parsed.rows.length === 0) {
        return res.status(400).json({ error: 'CSV_PARSE_FAILED', errors: parsed.errors });
      }
      rawRows = parsed.rows;
    } else if (Array.isArray(req.body?.rows)) {
      rawRows = req.body.rows;
      hashSource = JSON.stringify(rawRows);
    } else {
      return res.status(400).json({
        error: 'INVALID_PAYLOAD',
        message: 'Expected multipart/CSV, { csvContent: string }, or { rows: Array }'
      });
    }

    if (rawRows.length === 0) {
      return res.status(400).json({ error: 'EMPTY_IMPORT', message: 'No data rows found in import' });
    }
    if (rawRows.length > CSV_MAX_ROW_COUNT) {
      return res.status(400).json({
        error: 'ROW_LIMIT_EXCEEDED',
        message: `Import exceeds maximum limit of ${CSV_MAX_ROW_COUNT} rows`
      });
    }

    const fileHash = crypto.createHash('sha256').update(hashSource).digest('hex');

    // Check if file hash was already imported
    const dupHashRes = await pool.query(
      `SELECT id, created_at FROM opening_stock_imports WHERE file_hash = $1`,
      [fileHash]
    );
    const alreadyImported = dupHashRes.rows.length > 0;
    if (alreadyImported && !isDryRun) {
      return res.status(409).json({
        error: 'DUPLICATE_IMPORT_FILE',
        message: 'This exact file has already been imported. Duplicate opening stock imports are blocked.'
      });
    }

    // Load all products referenced by product_id or barcode
    const prodRes = await pool.query(
      `SELECT id, name, barcode, pack_size, allow_fractional_qty, is_active FROM products`
    );
    const byId = new Map<string, any>();
    const byBarcode = new Map<string, any>();
    for (const p of prodRes.rows) {
      byId.set(p.id, p);
      if (p.barcode) byBarcode.set(String(p.barcode).trim(), p);
    }

    const todayColombo = getColomboDateFormatted(new Date());
    const validRows: Array<{
      rowNumber: number;
      productId: string;
      productName: string;
      batchNo: string;
      expiryDate: string;
      quantity: string;
      costPrice: string;
      mrp: string;
      /** Step 8c: pack price when the file gave pack_mrp (else derived by the DB from mrp). */
      packPrice: string | null;
      packSize: number;
      warnings: string[];
    }> = [];
    const errors: Array<{ rowNumber: number; identifier: string; errors: string[] }> = [];
    const warnings: Array<{ rowNumber: number; batchNo: string; message: string }> = [];

    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      const rowNumber = i + 2;
      const rowErrors: string[] = [];
      const rowWarnings: string[] = [];

      const rawProdId = r.product_id ?? r.productId ?? '';
      const rawBarcode = r.barcode ?? '';
      const rawBatchNo = String(r.batch_no ?? r.batchNo ?? '').trim();
      const rawExpiry = String(r.expiry_date ?? r.expiryDate ?? '').trim();
      const rawQty = r.quantity ?? r.qty ?? '';
      const rawCost = r.cost_price ?? r.costPrice;
      const rawPackCost = r.pack_cost ?? r.packCost;
      const rawPackSize = r.pack_size ?? r.packSize;
      const rawMrp = r.mrp ?? '';
      // Step 8c: MRP of one pack as printed (the pack-price source of truth). Optional; when given,
      // the per-unit mrp is derived from it and a separate mrp column is ignored.
      const rawPackMrp = String(r.pack_mrp ?? r.packMrp ?? '').trim();

      let product: any = null;
      if (rawProdId) {
        product = byId.get(String(rawProdId).trim());
      } else if (rawBarcode) {
        product = byBarcode.get(String(rawBarcode).trim());
      }

      if (!product || !product.is_active) {
        rowErrors.push(sanitizeCsvFormula(`Unknown or inactive product (${rawProdId || rawBarcode || 'missing'})`));
      }

      if (!rawBatchNo) {
        rowErrors.push('batch_no is required');
      }

      if (!isValidIsoCalendarDate(rawExpiry)) {
        rowErrors.push(sanitizeCsvFormula(`Invalid expiry_date '${rawExpiry}' (expected YYYY-MM-DD)`));
      } else if (rawExpiry <= todayColombo) {
        const msg = sanitizeCsvFormula(`Batch '${rawBatchNo}' is already expired (${rawExpiry})`);
        rowWarnings.push(msg);
        warnings.push({ rowNumber, batchNo: sanitizeCsvFormula(rawBatchNo), message: msg });
      }

      let qtyDec: Decimal | null = null;
      try {
        qtyDec = new Decimal(String(rawQty).trim());
        if (qtyDec.lte(0)) {
          rowErrors.push('quantity must be greater than zero');
        } else if (product && !product.allow_fractional_qty && !qtyDec.isInteger()) {
          rowErrors.push(`Fractional quantity '${qtyDec.toString()}' is not allowed for integer-unit product '${product.name}'`);
        }
      } catch {
        rowErrors.push(sanitizeCsvFormula(`Malformed quantity '${rawQty}'`));
      }

      let unitCostDec: Decimal | null = null;
      try {
        if (rawCost !== undefined && rawCost !== null && String(rawCost).trim() !== '') {
          unitCostDec = new Decimal(String(rawCost).trim()).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
          if (unitCostDec.isNegative()) rowErrors.push('cost_price cannot be negative');
        } else if (rawPackCost !== undefined && rawPackCost !== null && String(rawPackCost).trim() !== '') {
          const packCostDec = new Decimal(String(rawPackCost).trim());
          const packSizeDec = new Decimal(String(rawPackSize ?? product?.pack_size ?? 1).trim());
          if (packCostDec.isNegative()) rowErrors.push('pack_cost cannot be negative');
          if (!packSizeDec.isInteger() || packSizeDec.lte(0)) rowErrors.push('pack_size must be a positive integer');
          if (packSizeDec.gt(0)) {
            unitCostDec = packCostDec.dividedBy(packSizeDec).toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
          }
        } else {
          rowErrors.push('cost_price or pack_cost is required');
        }
      } catch {
        rowErrors.push('Malformed cost_price / pack_cost');
      }

      let mrpDec: Decimal | null = null;
      let packPriceDec: Decimal | null = null;
      const batchPackSize = Number(product?.pack_size) || 1;
      try {
        if (rawPackMrp !== '') {
          packPriceDec = new Decimal(rawPackMrp).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
          if (packPriceDec.isNegative()) rowErrors.push('pack_mrp cannot be negative');
          mrpDec = packPriceDec.dividedBy(batchPackSize).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        } else {
          mrpDec = new Decimal(String(rawMrp).trim()).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        }
        if (mrpDec.isNegative()) rowErrors.push('mrp cannot be negative');
        if (unitCostDec && mrpDec.lt(unitCostDec)) {
          const msg = sanitizeCsvFormula(`Batch '${rawBatchNo}': MRP (${mrpDec.toFixed(2)}) is below unit cost (${unitCostDec.toFixed(4)})`);
          rowWarnings.push(msg);
          warnings.push({ rowNumber, batchNo: sanitizeCsvFormula(rawBatchNo), message: msg });
        }
      } catch {
        rowErrors.push(sanitizeCsvFormula(`Malformed mrp '${rawMrp}'`));
      }

      if (rowErrors.length > 0) {
        errors.push({
          rowNumber,
          identifier: sanitizeCsvFormula(rawBarcode || rawProdId || rawBatchNo || `row-${rowNumber}`),
          errors: rowErrors
        });
      } else if (product && qtyDec && unitCostDec && mrpDec) {
        validRows.push({
          rowNumber,
          productId: product.id,
          productName: product.name,
          batchNo: rawBatchNo,
          expiryDate: rawExpiry,
          quantity: qtyDec.toFixed(2),
          costPrice: unitCostDec.toFixed(4),
          mrp: mrpDec.toFixed(2),
          packPrice: packPriceDec ? packPriceDec.toFixed(2) : null,
          packSize: batchPackSize,
          warnings: rowWarnings
        });
      }
    }

    if (isDryRun) {
      return res.status(errors.length > 0 ? 422 : 200).json({
        dryRun: true,
        fileHash,
        alreadyImported,
        totalRows: rawRows.length,
        validCount: validRows.length,
        errorCount: errors.length,
        warningCount: warnings.length,
        previewRows: validRows.slice(0, 20),
        errors,
        warnings
      });
    }

    if (errors.length > 0) {
      return res.status(422).json({
        error: 'IMPORT_VALIDATION_FAILED',
        message: `${errors.length} row(s) failed validation. No stock was imported.`,
        errors,
        warnings
      });
    }

    const totalUnitsDec = validRows.reduce((s, r) => s.plus(new Decimal(r.quantity)), new Decimal(0));
    const totalCostValueDec = validRows.reduce(
      (s, r) => s.plus(new Decimal(r.quantity).times(new Decimal(r.costPrice))),
      new Decimal(0)
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const importRes = await client.query(
        `INSERT INTO opening_stock_imports (file_hash, filename, row_count, total_units, total_cost_value, imported_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, file_hash, filename, row_count, total_units, total_cost_value, created_at`,
        [fileHash, filename, validRows.length, totalUnitsDec.toFixed(2), totalCostValueDec.toFixed(2), userId]
      );
      const importBatch = importRes.rows[0];
      const createdBatchIds: string[] = [];

      for (const row of validRows) {
        const batchRes = await client.query(
          `INSERT INTO batches (
             product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active,
             pack_size, pack_price
           ) VALUES ($1, $2, $3, $4, $5, $6, 0.00, true, $7, $8)
           RETURNING id`,
          [row.productId, row.batchNo, row.expiryDate, row.costPrice, row.mrp, row.quantity, row.packSize, row.packPrice]
        );
        const batchId = batchRes.rows[0].id;
        createdBatchIds.push(batchId);

        await client.query(
          `INSERT INTO stock_movements (
             batch_id, movement_type, qty_change, ref_type, ref_id, created_by
           ) VALUES ($1, 'opening_stock', $2, 'opening_stock_import', $3, $4)`,
          [batchId, row.quantity, importBatch.id, userId]
        );
      }

      await logAuditWithClient(client, {
        userId,
        action: 'OPENING_STOCK_IMPORT',
        entity: 'OPENING_STOCK_IMPORT',
        entityId: importBatch.id,
        afterState: {
          fileHash,
          filename,
          rowCount: validRows.length,
          totalUnits: totalUnitsDec.toFixed(2),
          totalCostValue: totalCostValueDec.toFixed(2),
          batchIds: createdBatchIds
        },
        ipAddress
      });

      await client.query('COMMIT');

      return res.status(201).json({
        message: `Opening stock import completed: ${validRows.length} batches created.`,
        importBatch: {
          id: importBatch.id,
          fileHash: importBatch.file_hash,
          filename: importBatch.filename,
          rowCount: importBatch.row_count,
          totalUnits: String(importBatch.total_units),
          totalCostValue: String(importBatch.total_cost_value),
          createdAt: importBatch.created_at
        },
        batchIds: createdBatchIds,
        warnings
      });
    } catch (error: any) {
      await client.query('ROLLBACK');
      if (error.code === '23505') {
        return res.status(409).json({
          error: 'DUPLICATE_IMPORT_FILE',
          message: 'This exact file has already been imported.'
        });
      }
      console.error('Opening stock import error:', error);
      return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to import opening stock' });
    } finally {
      client.release();
    }
  }
);

export { router as stockRouter };

