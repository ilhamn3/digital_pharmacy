import express, { Response } from 'express';
import { z } from 'zod';
import Decimal from 'decimal.js';
import crypto from 'crypto';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAudit, logAuditWithClient } from '../services/audit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted } from '../utils/date.js';
import { CSV_MAX_FILE_SIZE_BYTES } from '../utils/csv.js';
import {
  hashCsv,
  normalisePhone,
  OPENING_BALANCE_MAX_ROWS,
  parseOpeningBalanceCsv,
  validateOpeningBalanceRows
} from '../services/customer-opening-balance.service.js';
import { withTransaction } from '../db/transaction.js';
import { isDatabaseUnavailable } from '../utils/db-errors.js';
import { createRouter } from '../utils/async-router.js';
import { sendDatabaseUnavailable, sendServerError } from '../utils/http-errors.js';

const router = createRouter();

// Validation Schemas
const createCustomerSchema = z.object({
  name: z.string().min(1, 'Customer name is required'),
  phone: z.string().optional().nullable(),
  creditLimit: z.number().min(0, 'Credit limit must be non-negative').default(0)
});

const updateCustomerSchema = z.object({
  name: z.string().min(1).optional(),
  phone: z.string().optional().nullable(),
  creditLimit: z.number().min(0).optional(),
  isActive: z.boolean().optional()
});

/**
 * GET /api/v1/customers
 * List/search customers (Cashier, Pharmacist, Owner)
 */
router.get('/', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const { search, isActive } = req.query;
  const limit = Math.min(parseInt(req.query.limit as string, 10) || 50, 200);
  const offset = parseInt(req.query.offset as string, 10) || 0;

  const conditions: string[] = [];
  const values: any[] = [];
  let idx = 1;

  if (search && typeof search === 'string') {
    conditions.push(`(name ILIKE $${idx} OR phone ILIKE $${idx})`);
    values.push(`%${search.trim()}%`);
    idx++;
  }

  if (isActive !== undefined) {
    conditions.push(`is_active = $${idx++}`);
    values.push(isActive === 'true');
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    const countRes = await pool.query(
      `SELECT COUNT(*) FROM customers ${whereClause}`,
      values.slice(0, idx - 1)
    );
    const total = parseInt(countRes.rows[0].count, 10);

    const query = `
      SELECT 
        id,
        name,
        phone,
        credit_balance,
        credit_limit,
        is_active,
        created_at,
        updated_at
      FROM customers
      ${whereClause}
      ORDER BY name ASC
      LIMIT $${idx++} OFFSET $${idx++}
    `;

    values.push(limit, offset);
    const result = await pool.query(query, values);

    return res.json({
      total,
      limit,
      offset,
      customers: result.rows.map((c) => ({
        id: c.id,
        name: c.name,
        phone: c.phone,
        creditBalance: c.credit_balance,
        creditLimit: c.credit_limit,
        isActive: c.is_active,
        createdAt: c.created_at,
        updatedAt: c.updated_at
      }))
    });
  } catch (error) {
    console.error('List customers error:', error);
    return sendServerError(res, error, 'Failed to fetch customers');
  }
});

/**
 * POST /api/v1/customers/import-opening-balances   (Owner only)
 *
 * Body: JSON { csvContent, filename?, dryRun?, fileHash? } or text/csv with ?dry_run=true&fileHash=...
 * 1. Dry run (dryRun: true): validates, returns preview, errors (with line numbers), warnings and
 *    the file hash. Nothing is written.
 * 2. Commit: the same file plus the fileHash from the dry run. A different file => 409 FILE_CHANGED.
 * All-or-nothing; idempotent by file hash (re-sending an imported file returns the earlier import).
 * One opening_balance ledger entry per customer (dated as_of_date via effective_date), one audit
 * entry per customer and one for the import, all in one transaction.
 */
router.post(
  '/import-opening-balances',
  authenticate,
  requireRoles('owner'),
  express.text({ type: ['text/csv'], limit: '2mb' }),
  async (req: AuthenticatedRequest, res: Response) => {
    const ipAddress = getClientIp(req);
    const userId = req.user!.id;
    const body: any = req.body;
    const isText = typeof body === 'string';
    const csvText: unknown = isText ? body : body?.csvContent;
    const isDryRun =
      req.query.dry_run === 'true' || req.query.dryRun === 'true' || (!isText && (body?.dryRun === true || body?.dry_run === true));
    const expectedHash = (isText ? req.query.fileHash : body?.fileHash) as unknown;
    const filename = !isText && typeof body?.filename === 'string' ? body.filename.slice(0, 255) : null;

    if (typeof csvText !== 'string' || csvText.trim() === '') {
      return res.status(400).json({ error: 'INVALID_PAYLOAD', message: 'Send the CSV as text/csv or as { csvContent: string }' });
    }
    if (Buffer.byteLength(csvText, 'utf8') > CSV_MAX_FILE_SIZE_BYTES) {
      return res.status(413).json({ error: 'PAYLOAD_TOO_LARGE', message: 'CSV file size exceeds 5MB limit' });
    }

    const fileHash = hashCsv(csvText);
    const parsed = parseOpeningBalanceCsv(csvText);
    if (parsed.rows.length === 0) {
      return res.status(400).json({ error: 'EMPTY_IMPORT', message: 'No data rows found in the file', errors: parsed.errors });
    }
    if (parsed.rows.length > OPENING_BALANCE_MAX_ROWS) {
      return res.status(400).json({
        error: 'ROW_LIMIT_EXCEEDED',
        message: `The file has ${parsed.rows.length} rows; the maximum is ${OPENING_BALANCE_MAX_ROWS}. Split it into smaller files.`
      });
    }

    const previous = await pool.query(
      `SELECT id, file_hash, filename, row_count, customers_created, total_amount::text AS total_amount, created_at
       FROM customer_opening_balance_imports WHERE file_hash = $1`,
      [fileHash]
    );
    const previousImport = previous.rows[0]
      ? {
          id: previous.rows[0].id,
          fileHash: previous.rows[0].file_hash,
          filename: previous.rows[0].filename,
          rowCount: previous.rows[0].row_count,
          customersCreated: previous.rows[0].customers_created,
          totalAmount: previous.rows[0].total_amount,
          createdAt: previous.rows[0].created_at
        }
      : null;

    if (!isDryRun) {
      if (typeof expectedHash !== 'string' || !expectedHash) {
        return res.status(400).json({
          error: 'FILE_HASH_REQUIRED',
          message: 'Run a dry run first and send its fileHash with the commit.'
        });
      }
      if (expectedHash !== fileHash) {
        return res.status(409).json({
          error: 'FILE_CHANGED',
          message: 'The file is not the one that was checked in the dry run. Run the dry run again.'
        });
      }
      if (previousImport) {
        return res.status(200).json({ message: 'This file was already imported (idempotent).', alreadyImported: true, import: previousImport });
      }
    }

    const today = getColomboDateFormatted(new Date());
    const loadContext = async (db: { query: typeof pool.query }) => {
      const closed = await db.query(`SELECT business_date::text AS d FROM day_end_closes WHERE status = 'closed'`);
      const customers = await db.query(
        `SELECT c.id, c.name, c.phone, c.credit_limit::text AS credit_limit,
                EXISTS (SELECT 1 FROM customer_ledger l WHERE l.customer_id = c.id AND l.entry_type = 'opening_balance') AS has_opening
         FROM customers c WHERE c.phone IS NOT NULL`
      );
      const byPhone = new Map<string, any>();
      for (const c of customers.rows) {
        byPhone.set(normalisePhone(c.phone), {
          id: c.id,
          name: c.name,
          phone: c.phone,
          creditLimit: c.credit_limit,
          hasOpeningBalance: c.has_opening
        });
      }
      return { today, closedDates: new Set<string>(closed.rows.map((r: any) => r.d)), customersByPhone: byPhone };
    };

    const ctx = await loadContext(pool);
    const result = validateOpeningBalanceRows(parsed.rows, parsed.lineNumbers, ctx);
    const errors = [...parsed.errors, ...result.errors].sort((a, b) => a.lineNumber - b.lineNumber);
    const totalAmount = result.valid.reduce((s, r) => s.plus(r.openingBalance), new Decimal(0));
    const todayClosed = ctx.closedDates.has(today);

    if (isDryRun) {
      return res.status(200).json({
        dryRun: true,
        fileHash,
        alreadyImported: previousImport !== null,
        previousImport,
        totalRows: parsed.rows.length,
        validCount: result.valid.length,
        errorCount: errors.length,
        warningCount: result.warnings.length,
        customersToCreate: result.valid.filter((r) => r.action === 'create_customer').length,
        totalAmount: totalAmount.toFixed(2),
        canCommit: errors.length === 0 && !todayClosed && previousImport === null,
        todayClosed,
        rows: result.valid,
        errors,
        warnings: result.warnings
      });
    }

    if (todayClosed) {
      return res.status(400).json({ error: 'DAY_CLOSED', message: `Business date ${today} has already been closed.` });
    }
    if (errors.length > 0) {
      return res.status(422).json({
        error: 'IMPORT_VALIDATION_FAILED',
        message: `${errors.length} error(s). Nothing was imported.`,
        errors,
        warnings: result.warnings
      });
    }

    try {
      return await withTransaction(async (client) => {
        await client.query(`SELECT pg_advisory_xact_lock_shared(hashtext($1))`, [`day_end:${today}`]);
        // Serialise opening-balance imports so two owners cannot race on the same customers.
        await client.query(`SELECT pg_advisory_xact_lock(hashtext('customer_opening_balance_import'))`);

        // Re-validate inside the transaction (customers or closed days may have changed since).
        const txCtx = await loadContext(client);
        if (txCtx.closedDates.has(today)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: 'DAY_CLOSED', message: `Business date ${today} has already been closed.` });
        }
        const recheck = validateOpeningBalanceRows(parsed.rows, parsed.lineNumbers, txCtx);
        if (recheck.errors.length > 0) {
          await client.query('ROLLBACK');
          return res.status(422).json({
            error: 'IMPORT_VALIDATION_FAILED',
            message: `${recheck.errors.length} error(s). Nothing was imported.`,
            errors: recheck.errors,
            warnings: recheck.warnings
          });
        }

        const customersCreated = recheck.valid.filter((r) => r.action === 'create_customer').length;
        const importRes = await client.query(
          `INSERT INTO customer_opening_balance_imports (file_hash, filename, row_count, customers_created, total_amount, imported_by)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id, file_hash, filename, row_count, customers_created, total_amount::text AS total_amount, created_at`,
          [fileHash, filename, recheck.valid.length, customersCreated, totalAmount.toFixed(2), userId]
        );
        const imp = importRes.rows[0];

        const entries: Array<{ customerId: string; ledgerId: string; created: boolean; amount: string; asOfDate: string }> = [];
        for (const row of recheck.valid) {
          let customerId = row.existingCustomerId;
          let created = false;
          if (!customerId) {
            const c = await client.query(
              `INSERT INTO customers (name, phone, credit_balance, credit_limit, is_active)
               VALUES ($1, $2, 0.00, $3, true) RETURNING *`,
              [row.customerName, row.phone, row.creditLimit]
            );
            customerId = c.rows[0].id as string;
            created = true;
            await logAuditWithClient(client, {
              userId,
              action: 'CUSTOMER_CREATE',
              entity: 'CUSTOMER',
              entityId: customerId,
              afterState: { ...c.rows[0], source: 'opening_balance_import', importId: imp.id },
              ipAddress
            });
          }
          const bal = await client.query(`SELECT credit_balance FROM customers WHERE id = $1 FOR UPDATE`, [customerId]);
          const before = new Decimal(bal.rows[0].credit_balance);
          const after = before.plus(row.openingBalance);
          const ledger = await client.query(
            `INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by, effective_date)
             VALUES ($1, 'opening_balance', $2, $3, 'opening_balance_import', $4, $5, $6)
             RETURNING id`,
            [customerId, row.openingBalance, after.toFixed(2), imp.id, userId, row.asOfDate]
          );
          await logAuditWithClient(client, {
            userId,
            action: 'CUSTOMER_OPENING_BALANCE_CREATED',
            entity: 'CUSTOMER',
            entityId: customerId,
            beforeState: { creditBalance: before.toFixed(2) },
            afterState: {
              creditBalance: after.toFixed(2),
              openingBalance: row.openingBalance,
              asOfDate: row.asOfDate,
              importId: imp.id,
              lineNumber: row.lineNumber,
              customerCreated: created
            },
            ipAddress
          });
          entries.push({ customerId, ledgerId: ledger.rows[0].id, created, amount: row.openingBalance, asOfDate: row.asOfDate });
        }

        await logAuditWithClient(client, {
          userId,
          action: 'CUSTOMER_OPENING_BALANCES_IMPORTED',
          entity: 'CUSTOMER_OPENING_BALANCE_IMPORT',
          entityId: imp.id,
          afterState: {
            fileHash,
            filename,
            rowCount: recheck.valid.length,
            customersCreated,
            totalAmount: totalAmount.toFixed(2),
            warningCount: recheck.warnings.length
          },
          ipAddress
        });

        await client.query('COMMIT');
        return res.status(201).json({
          message: `Imported ${entries.length} opening balance(s); ${customersCreated} new customer(s).`,
          alreadyImported: false,
          import: {
            id: imp.id,
            fileHash: imp.file_hash,
            filename: imp.filename,
            rowCount: imp.row_count,
            customersCreated: imp.customers_created,
            totalAmount: imp.total_amount,
            createdAt: imp.created_at
          },
          entries,
          warnings: recheck.warnings
        });
      });
    } catch (error: any) {
      if (error.code === '23505') {
        const again = await pool.query(`SELECT id FROM customer_opening_balance_imports WHERE file_hash = $1`, [fileHash]);
        if (again.rows.length > 0) {
          return res.status(200).json({ message: 'This file was already imported (idempotent).', alreadyImported: true, import: { id: again.rows[0].id, fileHash } });
        }
        return res.status(409).json({ error: 'CONFLICT', message: 'A customer in this file was changed by someone else. Run the dry run again.' });
      }
      console.error('Customer opening balance import error:', error instanceof Error ? error.message : error);
      return sendServerError(res, error, 'Failed to import opening balances');
    }
  }
);

/**
 * GET /api/v1/customers/opening-balance-imports   (Owner only) - import history.
 */
router.get('/opening-balance-imports', authenticate, requireRoles('owner'), async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const r = await pool.query(
      `SELECT i.id, i.file_hash, i.filename, i.row_count, i.customers_created, i.total_amount::text AS total_amount,
              i.created_at, u.username AS imported_by
       FROM customer_opening_balance_imports i JOIN users u ON u.id = i.imported_by
       ORDER BY i.created_at DESC LIMIT 100`
    );
    return res.json({
      imports: r.rows.map((i) => ({
        id: i.id,
        fileHash: i.file_hash,
        filename: i.filename,
        rowCount: i.row_count,
        customersCreated: i.customers_created,
        totalAmount: i.total_amount,
        importedBy: i.imported_by,
        createdAt: i.created_at
      }))
    });
  } catch (error) {
    console.error('List opening balance imports error:', error);
    return sendServerError(res, error, 'Failed to list imports');
  }
});

/**
 * GET /api/v1/customers/:id
 * Get single customer with credit balance and ledger history
 */
router.get('/:id', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const customerId = String(req.params.id);

  try {
    const custRes = await pool.query('SELECT * FROM customers WHERE id = $1', [customerId]);
    if (custRes.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Customer not found' });
    }

    const customer = custRes.rows[0];

    // Recent ledger entries
    const ledgerRes = await pool.query(
      `SELECT 
         id, entry_type, amount, balance_after, ref_type, ref_id, created_at
       FROM customer_ledger
       WHERE customer_id = $1
       ORDER BY created_at DESC
       LIMIT 20`,
      [customerId]
    );

    return res.json({
      customer: {
        id: customer.id,
        name: customer.name,
        phone: customer.phone,
        creditBalance: customer.credit_balance,
        creditLimit: customer.credit_limit,
        isActive: customer.is_active,
        createdAt: customer.created_at,
        updatedAt: customer.updated_at,
        recentLedger: ledgerRes.rows.map((l) => ({
          id: l.id,
          entryType: l.entry_type,
          amount: l.amount,
          balanceAfter: l.balance_after,
          refType: l.ref_type,
          refId: l.ref_id,
          createdAt: l.created_at
        }))
      }
    });
  } catch (error) {
    console.error('Get customer error:', error);
    return sendServerError(res, error, 'Failed to fetch customer');
  }
});

/**
 * POST /api/v1/customers
 * Create customer (Cashier can create with creditLimit = 0; Owner/Pharmacist can set creditLimit)
 */
router.post('/', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const parseResult = createCustomerSchema.safeParse(req.body);

  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const data = parseResult.data;

  // Cashiers can never grant a non-zero credit limit
  if (req.user?.role === 'cashier' && data.creditLimit > 0) {
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Cashiers are not authorized to assign credit limits. Only Owners or Pharmacists may set credit limits.'
    });
  }

  try {
    const insertRes = await pool.query(
      `INSERT INTO customers (name, phone, credit_balance, credit_limit, is_active)
       VALUES ($1, $2, 0.00, $3, true)
       RETURNING *`,
      [data.name.trim(), data.phone?.trim() || null, data.creditLimit]
    );

    const newCustomer = insertRes.rows[0];

    await logAudit({
      userId: req.user!.id,
      action: 'CUSTOMER_CREATE',
      entity: 'CUSTOMER',
      entityId: newCustomer.id,
      afterState: newCustomer,
      ipAddress
    });

    return res.status(201).json({
      message: 'Customer created successfully',
      customer: {
        id: newCustomer.id,
        name: newCustomer.name,
        phone: newCustomer.phone,
        creditBalance: newCustomer.credit_balance,
        creditLimit: newCustomer.credit_limit,
        isActive: newCustomer.is_active,
        createdAt: newCustomer.created_at
      }
    });
  } catch (error: any) {
    if (error.code === '23505') {
      return res.status(409).json({
        error: 'PHONE_EXISTS',
        message: 'A customer with this phone number already exists'
      });
    }
    console.error('Create customer error:', error);
    return sendServerError(res, error, 'Failed to create customer');
  }
});

/**
 * PUT /api/v1/customers/:id
 * Update customer (Cashiers cannot modify creditLimit)
 */
router.put('/:id', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const customerId = String(req.params.id);
  const parseResult = updateCustomerSchema.safeParse(req.body);

  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const data = parseResult.data;

  if (req.user?.role === 'cashier' && data.creditLimit !== undefined) {
    return res.status(403).json({
      error: 'FORBIDDEN',
      message: 'Cashiers are not permitted to change customer credit limits'
    });
  }

  try {
    const existingRes = await pool.query('SELECT * FROM customers WHERE id = $1', [customerId]);
    if (existingRes.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Customer not found' });
    }

    const beforeCustomer = existingRes.rows[0];

    const updates: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (data.name !== undefined) {
      updates.push(`name = $${idx++}`);
      values.push(data.name.trim());
    }
    if (data.phone !== undefined) {
      updates.push(`phone = $${idx++}`);
      values.push(data.phone?.trim() || null);
    }
    if (data.creditLimit !== undefined) {
      updates.push(`credit_limit = $${idx++}`);
      values.push(data.creditLimit);
    }
    if (data.isActive !== undefined) {
      if (req.user?.role === 'cashier') {
        return res.status(403).json({ error: 'FORBIDDEN', message: 'Cashiers cannot modify customer active status' });
      }
      updates.push(`is_active = $${idx++}`);
      values.push(data.isActive);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'NO_CHANGES', message: 'No fields provided to update' });
    }

    updates.push(`updated_at = NOW()`);
    values.push(customerId);

    const updateQuery = `
      UPDATE customers
      SET ${updates.join(', ')}
      WHERE id = $${idx}
      RETURNING *
    `;

    const updateRes = await pool.query(updateQuery, values);
    const updatedCustomer = updateRes.rows[0];

    await logAudit({
      userId: req.user!.id,
      action: 'CUSTOMER_UPDATE',
      entity: 'CUSTOMER',
      entityId: customerId,
      beforeState: beforeCustomer,
      afterState: updatedCustomer,
      ipAddress
    });

    return res.json({
      message: 'Customer updated successfully',
      customer: {
        id: updatedCustomer.id,
        name: updatedCustomer.name,
        phone: updatedCustomer.phone,
        creditBalance: updatedCustomer.credit_balance,
        creditLimit: updatedCustomer.credit_limit,
        isActive: updatedCustomer.is_active,
        updatedAt: updatedCustomer.updated_at
      }
    });
  } catch (error) {
    console.error('Update customer error:', error);
    return sendServerError(res, error, 'Failed to update customer');
  }
});

/**
 * PATCH /api/v1/customers/:id/status
 * Toggle customer active status (Owner / Pharmacist only)
 */
router.patch('/:id/status', authenticate, requireRoles('owner', 'pharmacist'), async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const customerId = String(req.params.id);

  try {
    const existing = await pool.query('SELECT id, is_active FROM customers WHERE id = $1', [customerId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Customer not found' });
    }

    const currentStatus = existing.rows[0].is_active;
    const newStatus = req.body.isActive !== undefined ? Boolean(req.body.isActive) : !currentStatus;

    const resUpdate = await pool.query(
      `UPDATE customers SET is_active = $1, updated_at = NOW() WHERE id = $2 RETURNING id, name, is_active`,
      [newStatus, customerId]
    );

    await logAudit({
      userId: req.user!.id,
      action: 'CUSTOMER_STATUS_CHANGE',
      entity: 'CUSTOMER',
      entityId: customerId,
      beforeState: { isActive: currentStatus },
      afterState: { isActive: newStatus },
      ipAddress
    });

    return res.json({
      message: `Customer ${newStatus ? 'activated' : 'deactivated'} successfully`,
      customer: resUpdate.rows[0]
    });
  } catch (error) {
    console.error('Customer status error:', error);
    return sendServerError(res, error, 'Failed to toggle customer status');
  }
});

// ============================================================================
// Customer Repayments & Ledger Endpoints (Step 7)
// ============================================================================

const customerPaymentSchema = z.object({
  amount: z
    .number()
    .positive('Payment amount must be greater than zero')
    .refine((n) => new Decimal(n).toDecimalPlaces(2).equals(new Decimal(n)), {
      message: 'Payment amount must have at most 2 decimal places'
    }),
  paymentMethod: z.enum(['cash', 'card', 'bank_transfer', 'cheque']).default('cash'),
  referenceNo: z.string().max(100).optional().nullable(),
  notes: z.string().optional().nullable(),
  allowOverpayment: z.boolean().default(false),
  idempotencyKey: z.string().optional().nullable()
});

export function computeCustomerPaymentHash(payload: any): string {
  const canonical = {
    amount: new Decimal(payload.amount).toFixed(2),
    paymentMethod: payload.paymentMethod || 'cash',
    referenceNo: payload.referenceNo || null,
    allowOverpayment: Boolean(payload.allowOverpayment)
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/**
 * POST /api/v1/customers/:id/payments
 * Repayment of credit, writes customer_payments + customer_ledger atomically
 */
router.post('/:id/payments', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const customerId = String(req.params.id);
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);

  const parseResult = customerPaymentSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const payload = parseResult.data;
  const idempotencyHash = payload.idempotencyKey ? computeCustomerPaymentHash(payload) : null;

  // Check idempotency cache if key supplied
  if (payload.idempotencyKey) {
    try {
      const existingPayRes = await pool.query(
        `SELECT cp.*, u.username as received_by_username
         FROM customer_payments cp
         JOIN users u ON cp.received_by = u.id
         WHERE cp.received_by = $1 AND cp.idempotency_key = $2`,
        [userId, payload.idempotencyKey]
      );

      if (existingPayRes.rows.length > 0) {
        const existing = existingPayRes.rows[0];
        if (existing.idempotency_hash !== idempotencyHash) {
          return res.status(409).json({
            error: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency key has already been used with different payment details.'
          });
        }

        const cust = await pool.query('SELECT id, name, credit_balance FROM customers WHERE id = $1', [customerId]);
        return res.status(200).json({
          message: 'Customer payment recorded (idempotent cached response)',
          payment: {
            id: existing.id,
            paymentNo: existing.payment_no,
            customerId: existing.customer_id,
            amount: new Decimal(existing.amount).toFixed(2),
            paymentMethod: existing.payment_method,
            referenceNo: existing.reference_no,
            notes: existing.notes,
            businessDate: existing.business_date,
            createdAt: existing.created_at
          },
          customer: {
            id: cust.rows[0]?.id,
            name: cust.rows[0]?.name,
            creditBalance: new Decimal(cust.rows[0]?.credit_balance || 0).toFixed(2)
          }
        });
      }
    } catch (err: any) {
      console.error('Customer payment idempotency check error:', err);
    }
  }

  try {
    return await withTransaction(async (client) => {
      // 1. Shared advisory lock & check if business day is closed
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
          message: `Cannot record payment: Business date ${todayColombo} has already been closed.`
        });
      }

      // 2. Lock customer FOR UPDATE
      const custRes = await client.query(
        `SELECT * FROM customers WHERE id = $1 FOR UPDATE`,
        [customerId]
      );

      if (custRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Customer not found' });
      }

      const customer = custRes.rows[0];
      const currentDebt = new Decimal(customer.credit_balance);
      const paymentAmount = new Decimal(payload.amount);

      // Overpayment check
      if (paymentAmount.gt(currentDebt) && !payload.allowOverpayment) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'OVERPAYMENT_NOT_ALLOWED',
          message: `Payment amount (${paymentAmount.toFixed(2)}) exceeds customer outstanding balance (${currentDebt.toFixed(2)}). Set allowOverpayment=true to permit credit balance overpayment.`
        });
      }

      // 3. Generate atomic payment receipt number via bill_sequences (REC:YYYYMMDD)
      const seqKey = `REC:${todayColombo.replace(/-/g, '')}`;
      const seqRes = await client.query(
        `INSERT INTO bill_sequences (sequence_key, current_number)
         VALUES ($1, 1)
         ON CONFLICT (sequence_key) DO UPDATE
         SET current_number = bill_sequences.current_number + 1
         RETURNING current_number`,
        [seqKey]
      );
      const paymentSeqNumber = seqRes.rows[0].current_number;
      const paymentNo = `REC-${todayColombo.replace(/-/g, '')}-${String(paymentSeqNumber).padStart(4, '0')}`;

      // 4. Insert into customer_payments
      const insertPaymentRes = await client.query(
        `INSERT INTO customer_payments (
           customer_id, payment_no, amount, payment_method, reference_no, notes,
           allow_overpayment, received_by, idempotency_key, idempotency_hash, business_date
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING *`,
        [
          customerId,
          paymentNo,
          paymentAmount.toFixed(2),
          payload.paymentMethod,
          payload.referenceNo || null,
          payload.notes?.trim() || null,
          Boolean(payload.allowOverpayment),
          userId,
          payload.idempotencyKey || null,
          idempotencyHash,
          todayColombo
        ]
      );

      const payment = insertPaymentRes.rows[0];
      const newDebt = currentDebt.minus(paymentAmount);

      // 5. Insert into customer_ledger (atomic trigger updates customers.credit_balance)
      await client.query(
        `INSERT INTO customer_ledger (
           customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by
         ) VALUES ($1, 'payment', $2, $3, 'customer_payment', $4, $5)`,
        [
          customerId,
          paymentAmount.negated().toFixed(2), // Negative reduces debt
          newDebt.toFixed(2),
          payment.id,
          userId
        ]
      );

      // 6. Log audit trail
      await logAuditWithClient(client, {
        userId,
        action: 'CUSTOMER_REPAYMENT',
        entity: 'CUSTOMER_PAYMENT',
        entityId: payment.id,
        beforeState: { customerId, creditBalance: currentDebt.toFixed(2) },
        afterState: {
          paymentNo,
          amount: paymentAmount.toFixed(2),
          paymentMethod: payload.paymentMethod,
          newCreditBalance: newDebt.toFixed(2)
        },
        ipAddress
      });

      await client.query('COMMIT');

      return res.status(201).json({
        message: 'Customer payment recorded successfully',
        payment: {
          id: payment.id,
          paymentNo: payment.payment_no,
          customerId: payment.customer_id,
          amount: new Decimal(payment.amount).toFixed(2),
          paymentMethod: payment.payment_method,
          referenceNo: payment.reference_no,
          notes: payment.notes,
          businessDate: payment.business_date,
          createdAt: payment.created_at
        },
        customer: {
          id: customer.id,
          name: customer.name,
          creditBalance: newDebt.toFixed(2)
        }
      });
    });
  } catch (error: any) {
    if (error.code === '23505' && payload.idempotencyKey) {
      try {
        const existingPayRes = await pool.query(
          `SELECT cp.* FROM customer_payments cp WHERE cp.received_by = $1 AND cp.idempotency_key = $2`,
          [userId, payload.idempotencyKey]
        );
        if (existingPayRes.rows.length > 0) {
          const existing = existingPayRes.rows[0];
          if (existing.idempotency_hash !== idempotencyHash) {
            return res.status(409).json({
              error: 'IDEMPOTENCY_CONFLICT',
              message: 'Idempotency key has already been used with different payment details.'
            });
          }
          const cust = await pool.query('SELECT id, name, credit_balance FROM customers WHERE id = $1', [customerId]);
          return res.status(200).json({
            message: 'Customer payment recorded (idempotent cached response)',
            payment: {
              id: existing.id,
              paymentNo: existing.payment_no,
              customerId: existing.customer_id,
              amount: new Decimal(existing.amount).toFixed(2),
              paymentMethod: existing.payment_method,
              referenceNo: existing.reference_no,
              notes: existing.notes,
              businessDate: existing.business_date,
              createdAt: existing.created_at
            },
            customer: {
              id: cust.rows[0]?.id,
              name: cust.rows[0]?.name,
              creditBalance: new Decimal(cust.rows[0]?.credit_balance || 0).toFixed(2)
            }
          });
        }
      } catch (cacheErr) {
        console.error('Customer payment 23505 cache fetch error:', cacheErr);
        if (isDatabaseUnavailable(cacheErr)) return sendDatabaseUnavailable(res);
      }
    }
    console.error('Customer payment error:', error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to process customer payment',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  }
});

/**
 * GET /api/v1/customers/:id/payments
 * List payment history for a customer
 */
router.get('/:id/payments', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const customerId = String(req.params.id);

  try {
    const paymentsRes = await pool.query(
      `SELECT cp.*, u.username as received_by_username
       FROM customer_payments cp
       JOIN users u ON cp.received_by = u.id
       WHERE cp.customer_id = $1
       ORDER BY cp.created_at DESC`,
      [customerId]
    );

    const formatted = paymentsRes.rows.map((p) => ({
      id: p.id,
      paymentNo: p.payment_no,
      amount: new Decimal(p.amount).toFixed(2),
      paymentMethod: p.payment_method,
      referenceNo: p.reference_no,
      notes: p.notes,
      businessDate: p.business_date,
      receivedBy: p.received_by_username,
      createdAt: p.created_at
    }));

    return res.json({ payments: formatted });
  } catch (error: any) {
    console.error('List customer payments error:', error);
    return sendServerError(res, error, 'Failed to retrieve customer payments');
  }
});

/**
 * GET /api/v1/customers/:id/ledger
 * Paginated ledger history for a customer with optional Colombo date filtering
 */
router.get('/:id/ledger', authenticate, async (req: AuthenticatedRequest, res: Response) => {
  const customerId = String(req.params.id);
  const limit = Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 200);
  const offset = parseInt(String(req.query.offset || '0'), 10) || 0;
  const startDate = typeof req.query.startDate === 'string' && req.query.startDate ? req.query.startDate : null;
  const endDate = typeof req.query.endDate === 'string' && req.query.endDate ? req.query.endDate : null;

  const conditions: string[] = ['cl.customer_id = $1'];
  const values: any[] = [customerId];
  let idx = 2;

  if (startDate) {
    conditions.push(`(cl.created_at AT TIME ZONE 'Asia/Colombo')::date >= $${idx++}::date`);
    values.push(startDate);
  }
  if (endDate) {
    conditions.push(`(cl.created_at AT TIME ZONE 'Asia/Colombo')::date <= $${idx++}::date`);
    values.push(endDate);
  }

  const whereClause = `WHERE ${conditions.join(' AND ')}`;

  try {
    const countRes = await pool.query(
      `SELECT COUNT(*)::INT as total FROM customer_ledger cl ${whereClause}`,
      values
    );
    const total = countRes.rows[0].total;

    const ledgerRes = await pool.query(
      `SELECT cl.*, cl.effective_date::text AS effective_date_text, u.username as created_by_username
       FROM customer_ledger cl
       LEFT JOIN users u ON cl.created_by = u.id
       ${whereClause}
       ORDER BY cl.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...values, limit, offset]
    );

    const formatted = ledgerRes.rows.map((l) => ({
      id: l.id,
      entryType: l.entry_type,
      amount: new Decimal(l.amount).toFixed(2),
      balanceAfter: new Decimal(l.balance_after).toFixed(2),
      refType: l.ref_type,
      refId: l.ref_id,
      createdBy: l.created_by_username,
      effectiveDate: l.effective_date_text,
      createdAt: l.created_at
    }));

    return res.json({ total, limit, offset, ledger: formatted });
  } catch (error: any) {
    console.error('List customer ledger error:', error);
    return sendServerError(res, error, 'Failed to retrieve customer ledger');
  }
});

export { router as customerRouter };
