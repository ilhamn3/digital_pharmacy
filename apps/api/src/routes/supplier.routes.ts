import { Router, Response } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAudit, logAuditWithClient } from '../services/audit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted } from '../utils/date.js';
import { loadReturnWindow } from '../services/expiry-returns.service.js';
import { getAwaitingCredit, NO_AWAITING_CREDIT } from '../services/supplier-return-credit.service.js';
import { getSupplierInvoicesDue, ReportParamsError } from '../services/reports/index.js';

const router = Router();

// Suppliers management is restricted to Owner and Pharmacist (Cashier has NO access)
router.use(authenticate, requireRoles('owner', 'pharmacist'));

// Step 8c supplier terms. credit_limit is money (string or number, max 2 dp); null = no limit.
const creditLimitSchema = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^\d{1,10}(\.\d{1,2})?$/.test(v), { message: 'Credit limit must be a non-negative amount with at most 2 decimals' });
const creditDaysSchema = z.number().int('Credit days must be a whole number').min(0, 'Credit days cannot be negative').max(365);

const TERMS_OWNER_ONLY = {
  error: 'FORBIDDEN',
  message: 'Only the owner can set supplier credit terms (credit days and credit limit).'
};

// Step 8d: the supplier's own return window (days before expiry); null = use the global settings.
const returnDaysSchema = (min: number) => z.number().int('Must be a whole number of days').min(min).max(730);

const RETURN_WINDOW_OWNER_ONLY = {
  error: 'FORBIDDEN',
  message: 'Only the owner can set how long before expiry a supplier accepts returns.'
};

/** The supplier's window after falling back to the global settings must still open before it closes. */
async function returnWindowError(
  db: Parameters<typeof loadReturnWindow>[0],
  deadlineDays: number | null,
  startDays: number | null
): Promise<string | null> {
  if (deadlineDays === null && startDays === null) return null;
  const global = await loadReturnWindow(db);
  const deadline = deadlineDays ?? global.deadlineDays;
  const start = startDays ?? global.startDays;
  return start > deadline
    ? null
    : `The return window must start (${start} days before expiry) earlier than the supplier's deadline (${deadline} days before expiry).`;
}

const createSupplierSchema = z.object({
  name: z.string().min(1, 'Supplier name is required'),
  phone: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  outstandingBalance: z.number().min(0, 'Outstanding balance cannot be negative').default(0),
  creditDays: creditDaysSchema.optional(),
  creditLimit: creditLimitSchema.optional().nullable(),
  returnDeadlineDays: returnDaysSchema(1).optional().nullable(),
  returnWindowStartDays: returnDaysSchema(2).optional().nullable()
});

const updateSupplierSchema = z.object({
  name: z.string().min(1).optional(),
  phone: z.string().optional().nullable(),
  address: z.string().optional().nullable(),
  isActive: z.boolean().optional(),
  creditDays: creditDaysSchema.optional(),
  creditLimit: creditLimitSchema.optional().nullable(),
  returnDeadlineDays: returnDaysSchema(1).optional().nullable(),
  returnWindowStartDays: returnDaysSchema(2).optional().nullable()
});

/**
 * Supplier credit behind a ledger entry (Step 8d note, or Step 8c single credit). Ends with the
 * ledger's FROM clause: put it last in the SELECT list.
 */
const LEDGER_REFERENCE = `
       COALESCE(scn.credit_note_number, src.reference) AS credit_reference,
       scn.credit_note_date::text AS credit_note_date
       FROM supplier_ledger sl
       LEFT JOIN supplier_credit_notes scn ON sl.ref_type = 'supplier_credit_note' AND scn.id = sl.ref_id
       LEFT JOIN supplier_return_credits src ON sl.ref_type = 'supplier_return_credit' AND src.id = sl.ref_id`;
const ledgerReference = (l: any) => ({ creditReference: l.credit_reference, creditNoteDate: l.credit_note_date });

/**
 * GET /api/v1/suppliers
 * List suppliers with search and active status filter
 */
router.get('/', async (req: AuthenticatedRequest, res: Response) => {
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
      `SELECT COUNT(*) FROM suppliers ${whereClause}`,
      values.slice(0, idx - 1)
    );
    const total = parseInt(countRes.rows[0].count, 10);

    const query = `
      SELECT 
        id,
        name,
        phone,
        address,
        outstanding_balance,
        credit_days,
        credit_limit,
        return_deadline_days,
        return_window_start_days,
        is_active,
        created_at,
        updated_at
      FROM suppliers
      ${whereClause}
      ORDER BY name ASC
      LIMIT $${idx++} OFFSET $${idx++}
    `;

    values.push(limit, offset);
    const result = await pool.query(query, values);
    const awaiting = await getAwaitingCredit(result.rows.map((s) => s.id));

    return res.json({
      total,
      limit,
      offset,
      suppliers: result.rows.map((s) => ({
        id: s.id,
        name: s.name,
        phone: s.phone,
        address: s.address,
        outstandingBalance: s.outstanding_balance,
        // Returns the supplier has not credited yet, at cost. Not taken off outstandingBalance.
        awaitingCredit: awaiting.get(s.id) ?? NO_AWAITING_CREDIT,
        creditDays: s.credit_days,
        creditLimit: s.credit_limit,
        returnDeadlineDays: s.return_deadline_days,
        returnWindowStartDays: s.return_window_start_days,
        isActive: s.is_active,
        createdAt: s.created_at,
        updatedAt: s.updated_at
      }))
    });
  } catch (error) {
    console.error('List suppliers error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to fetch suppliers' });
  }
});

/**
 * GET /api/v1/suppliers/:id
 * Get single supplier with purchase history summary and ledger
 */
router.get('/:id', async (req: AuthenticatedRequest, res: Response) => {
  const supplierId = String(req.params.id);

  try {
    const supRes = await pool.query('SELECT * FROM suppliers WHERE id = $1', [supplierId]);
    if (supRes.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
    }
    const supplier = supRes.rows[0];

    // Fetch recent ledger entries
    const ledgerRes = await pool.query(
      `SELECT sl.id, sl.entry_type, sl.amount, sl.balance_after, sl.ref_type, sl.ref_id, sl.created_at, ${LEDGER_REFERENCE}
       WHERE sl.supplier_id = $1
       ORDER BY sl.created_at DESC
       LIMIT 20`,
      [supplierId]
    );

    return res.json({
      supplier: {
        id: supplier.id,
        name: supplier.name,
        phone: supplier.phone,
        address: supplier.address,
        outstandingBalance: supplier.outstanding_balance,
        awaitingCredit: (await getAwaitingCredit([supplier.id])).get(supplier.id) ?? NO_AWAITING_CREDIT,
        creditDays: supplier.credit_days,
        creditLimit: supplier.credit_limit,
        returnDeadlineDays: supplier.return_deadline_days,
        returnWindowStartDays: supplier.return_window_start_days,
        isActive: supplier.is_active,
        createdAt: supplier.created_at,
        updatedAt: supplier.updated_at,
        recentLedger: ledgerRes.rows.map((l) => ({
          id: l.id,
          entryType: l.entry_type,
          amount: l.amount,
          balanceAfter: l.balance_after,
          refType: l.ref_type,
          refId: l.ref_id,
          ...ledgerReference(l),
          createdAt: l.created_at
        }))
      }
    });
  } catch (error) {
    console.error('Get supplier error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to fetch supplier details' });
  }
});

/**
 * GET /api/v1/suppliers/:id/dues
 * Open invoices for one supplier with due dates and status (FIFO allocation). Owner + pharmacist.
 */
router.get('/:id/dues', async (req: AuthenticatedRequest, res: Response) => {
  const supplierId = String(req.params.id);
  if (!z.string().uuid().safeParse(supplierId).success) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid supplier id' });
  }
  try {
    const exists = await pool.query('SELECT 1 FROM suppliers WHERE id = $1', [supplierId]);
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
    }
    const report = await getSupplierInvoicesDue({ supplierId });
    return res.json({
      asOf: report.asOf,
      dueSoonDays: report.dueSoonDays,
      supplier: report.suppliers[0],
      invoices: report.invoices
    });
  } catch (error) {
    if (error instanceof ReportParamsError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: error.message });
    }
    console.error('Supplier dues error:', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to compute supplier dues' });
  }
});

/**
 * GET /api/v1/suppliers/:id/ledger
 * Paginated supplier ledger (Owner / Pharmacist only)
 */
router.get('/:id/ledger', async (req: AuthenticatedRequest, res: Response) => {
  const supplierId = String(req.params.id);
  const limit = Math.min(parseInt(String(req.query.limit || '50'), 10) || 50, 200);
  const offset = parseInt(String(req.query.offset || '0'), 10) || 0;
  const startDate = typeof req.query.startDate === 'string' && req.query.startDate ? req.query.startDate : null;
  const endDate = typeof req.query.endDate === 'string' && req.query.endDate ? req.query.endDate : null;

  try {
    const supRes = await pool.query('SELECT id FROM suppliers WHERE id = $1', [supplierId]);
    if (supRes.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
    }

    const conditions: string[] = ['sl.supplier_id = $1'];
    const values: any[] = [supplierId];
    let idx = 2;

    if (startDate) {
      conditions.push(`(sl.created_at AT TIME ZONE 'Asia/Colombo')::date >= $${idx++}::date`);
      values.push(startDate);
    }
    if (endDate) {
      conditions.push(`(sl.created_at AT TIME ZONE 'Asia/Colombo')::date <= $${idx++}::date`);
      values.push(endDate);
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRes = await pool.query(
      `SELECT COUNT(*)::INT as total FROM supplier_ledger sl ${whereClause}`,
      values
    );
    const total = countRes.rows[0].total;

    const ledgerRes = await pool.query(
      `SELECT sl.id, sl.entry_type, sl.amount, sl.balance_after, sl.ref_type, sl.ref_id, sl.created_at,
              u.username as created_by_username, ${LEDGER_REFERENCE}
       LEFT JOIN users u ON sl.created_by = u.id
       ${whereClause}
       ORDER BY sl.created_at DESC
       LIMIT $${idx++} OFFSET $${idx++}`,
      [...values, limit, offset]
    );

    return res.json({
      total,
      limit,
      offset,
      awaitingCredit: (await getAwaitingCredit([supRes.rows[0].id])).get(supRes.rows[0].id) ?? NO_AWAITING_CREDIT,
      ledger: ledgerRes.rows.map((l) => ({
        id: l.id,
        entryType: l.entry_type,
        amount: String(l.amount),
        balanceAfter: String(l.balance_after),
        refType: l.ref_type,
        refId: l.ref_id,
        ...ledgerReference(l),
        createdBy: l.created_by_username,
        createdAt: l.created_at
      }))
    });
  } catch (error) {
    console.error('Get supplier ledger error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to retrieve supplier ledger' });
  }
});

/**
 * POST /api/v1/suppliers
 * Create new supplier
 */
router.post('/', async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const parseResult = createSupplierSchema.safeParse(req.body);

  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const { name, phone, address, outstandingBalance, creditDays, creditLimit } = parseResult.data;
  const returnDeadlineDays = parseResult.data.returnDeadlineDays ?? null;
  const returnWindowStartDays = parseResult.data.returnWindowStartDays ?? null;

  if ((creditDays !== undefined && creditDays !== 0) || (creditLimit !== undefined && creditLimit !== null)) {
    if (req.user!.role !== 'owner') return res.status(403).json(TERMS_OWNER_ONLY);
  }
  if ((returnDeadlineDays !== null || returnWindowStartDays !== null) && req.user!.role !== 'owner') {
    return res.status(403).json(RETURN_WINDOW_OWNER_ONLY);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const windowError = await returnWindowError(client, returnDeadlineDays, returnWindowStartDays);
    if (windowError) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'INVALID_RETURN_WINDOW', message: windowError });
    }
    const insertRes = await client.query(
      `INSERT INTO suppliers (name, phone, address, outstanding_balance, is_active, credit_days, credit_limit,
                              return_deadline_days, return_window_start_days)
       VALUES ($1, $2, $3, $4, true, $5, $6, $7, $8)
       RETURNING *`,
      [name, phone || null, address || null, outstandingBalance, creditDays ?? 0, creditLimit ?? null,
       returnDeadlineDays, returnWindowStartDays]
    );

    const newSupplier = insertRes.rows[0];

    await logAudit({
      userId: req.user!.id,
      action: 'SUPPLIER_CREATE',
      entity: 'SUPPLIER',
      entityId: newSupplier.id,
      afterState: newSupplier,
      ipAddress,
      client
    });
    await client.query('COMMIT');

    return res.status(201).json({
      message: 'Supplier created successfully',
      supplier: newSupplier
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Create supplier error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to create supplier' });
  } finally {
    client.release();
  }
});

/**
 * PUT /api/v1/suppliers/:id
 * Update supplier details
 */
router.put('/:id', async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const supplierId = String(req.params.id);
  const parseResult = updateSupplierSchema.safeParse(req.body);

  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const data = parseResult.data;

  if ((data.creditDays !== undefined || data.creditLimit !== undefined) && req.user!.role !== 'owner') {
    return res.status(403).json(TERMS_OWNER_ONLY);
  }
  if ((data.returnDeadlineDays !== undefined || data.returnWindowStartDays !== undefined) && req.user!.role !== 'owner') {
    return res.status(403).json(RETURN_WINDOW_OWNER_ONLY);
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT * FROM suppliers WHERE id = $1 FOR UPDATE', [supplierId]);
    if (existing.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
    }
    const beforeSupplier = existing.rows[0];

    if (data.returnDeadlineDays !== undefined || data.returnWindowStartDays !== undefined) {
      const windowError = await returnWindowError(
        client,
        data.returnDeadlineDays !== undefined ? data.returnDeadlineDays : beforeSupplier.return_deadline_days,
        data.returnWindowStartDays !== undefined ? data.returnWindowStartDays : beforeSupplier.return_window_start_days
      );
      if (windowError) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'INVALID_RETURN_WINDOW', message: windowError });
      }
    }

    const updates: string[] = [];
    const values: any[] = [];
    let idx = 1;

    if (data.name !== undefined) { updates.push(`name = $${idx++}`); values.push(data.name); }
    if (data.phone !== undefined) { updates.push(`phone = $${idx++}`); values.push(data.phone); }
    if (data.address !== undefined) { updates.push(`address = $${idx++}`); values.push(data.address); }
    if (data.isActive !== undefined) { updates.push(`is_active = $${idx++}`); values.push(data.isActive); }
    if (data.creditDays !== undefined) { updates.push(`credit_days = $${idx++}`); values.push(data.creditDays); }
    if (data.creditLimit !== undefined) { updates.push(`credit_limit = $${idx++}`); values.push(data.creditLimit); }
    if (data.returnDeadlineDays !== undefined) { updates.push(`return_deadline_days = $${idx++}`); values.push(data.returnDeadlineDays); }
    if (data.returnWindowStartDays !== undefined) { updates.push(`return_window_start_days = $${idx++}`); values.push(data.returnWindowStartDays); }

    if (updates.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'NO_CHANGES', message: 'No fields provided to update' });
    }

    values.push(supplierId);

    const updateQuery = `
      UPDATE suppliers
      SET ${updates.join(', ')}
      WHERE id = $${idx}
      RETURNING *
    `;

    const updateRes = await client.query(updateQuery, values);
    const updatedSupplier = updateRes.rows[0];

    const termsChanged =
      String(beforeSupplier.credit_days) !== String(updatedSupplier.credit_days) ||
      String(beforeSupplier.credit_limit) !== String(updatedSupplier.credit_limit);
    await logAudit({
      userId: req.user!.id,
      action: termsChanged ? 'SUPPLIER_TERMS_UPDATED' : 'SUPPLIER_UPDATE',
      entity: 'SUPPLIER',
      entityId: supplierId,
      beforeState: beforeSupplier,
      afterState: updatedSupplier,
      ipAddress,
      client
    });
    await client.query('COMMIT');

    return res.json({
      message: 'Supplier updated successfully',
      supplier: updatedSupplier
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Update supplier error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to update supplier' });
  } finally {
    client.release();
  }
});

/**
 * PATCH /api/v1/suppliers/:id/status
 * Toggle supplier active status
 */
router.patch('/:id/status', async (req: AuthenticatedRequest, res: Response) => {
  const ipAddress = getClientIp(req);
  const supplierId = String(req.params.id);

  try {
    const existing = await pool.query('SELECT id, name, is_active FROM suppliers WHERE id = $1', [supplierId]);
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
    }

    const currentStatus = existing.rows[0].is_active;
    const newStatus = req.body.isActive !== undefined ? Boolean(req.body.isActive) : !currentStatus;

    const resUpdate = await pool.query(
      `UPDATE suppliers SET is_active = $1 WHERE id = $2 RETURNING id, name, is_active`,
      [newStatus, supplierId]
    );

    await logAudit({
      userId: req.user!.id,
      action: 'SUPPLIER_STATUS_CHANGE',
      entity: 'SUPPLIER',
      entityId: supplierId,
      beforeState: { isActive: currentStatus },
      afterState: { isActive: newStatus },
      ipAddress
    });

    return res.json({
      message: `Supplier ${newStatus ? 'activated' : 'deactivated'} successfully`,
      supplier: resUpdate.rows[0]
    });
  } catch (error) {
    console.error('Supplier status error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to toggle supplier status' });
  }
});

const supplierPaymentSchema = z.object({
  amount: z.number().positive('Payment amount must be greater than 0'),
  paymentMethod: z.enum(['cash', 'bank_transfer', 'cheque']),
  referenceNo: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  allowOverpayment: z.boolean().optional().default(false)
});

/**
 * POST /api/v1/suppliers/:id/payments
 * Settle supplier balance in ONE atomic DB transaction
 */
router.post('/:id/payments', async (req: AuthenticatedRequest, res: Response) => {
  const supplierId = String(req.params.id);
  const ipAddress = getClientIp(req);
  const parseResult = supplierPaymentSchema.safeParse(req.body);

  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const { amount, paymentMethod, referenceNo, notes, allowOverpayment } = parseResult.data;
  const userId = req.user!.id;

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Shared advisory lock & check if Colombo business date is closed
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
        message: `Cannot record supplier payment: Business date ${todayColombo} has already been closed.`
      });
    }

    // 1. Lock supplier
    const supRes = await client.query(
      `SELECT id, name, outstanding_balance FROM suppliers WHERE id = $1 FOR UPDATE`,
      [supplierId]
    );

    if (supRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Supplier not found' });
    }

    const supplier = supRes.rows[0];
    const prevBalance = Number(supplier.outstanding_balance);
    const balanceAfter = Math.round((prevBalance - amount) * 100) / 100;

    // Check negative balance
    if (balanceAfter < 0 && !allowOverpayment) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'OVERPAYMENT_NOT_ALLOWED',
        message: `Payment of Rs. ${amount.toFixed(2)} exceeds outstanding balance of Rs. ${prevBalance.toFixed(2)}. Set allowOverpayment to true to record an advance or overpayment.`
      });
    }

    // 2. Insert into supplier_payments
    const payRes = await client.query(
      `INSERT INTO supplier_payments (
         supplier_id, amount, payment_method, reference_no, notes, paid_by, business_date
       ) VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, amount, payment_method, reference_no, notes, business_date, created_at`,
      [supplierId, amount, paymentMethod, referenceNo || null, notes || null, userId, todayColombo]
    );
    const payment = payRes.rows[0];

    // 3. Insert into supplier_ledger (payment reduces payable: negative amount)
    await client.query(
      `INSERT INTO supplier_ledger (
         supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by
       ) VALUES ($1, 'payment', $2, $3, 'supplier_payment', $4, $5)`,
      [supplierId, -amount, balanceAfter, payment.id, userId]
    );

    // 4. Audit log in same transaction
    await logAuditWithClient(client, {
      userId,
      action: 'SUPPLIER_PAYMENT_CREATED',
      entity: 'SUPPLIER_PAYMENT',
      entityId: payment.id,
      beforeState: { outstandingBalance: prevBalance },
      afterState: {
        paymentId: payment.id,
        amount,
        paymentMethod,
        referenceNo,
        balanceAfter
      },
      ipAddress
    });

    await client.query('COMMIT');

    return res.status(201).json({
      message: 'Supplier payment recorded successfully',
      payment: {
        id: payment.id,
        supplierId,
        supplierName: supplier.name,
        amount: payment.amount,
        paymentMethod: payment.payment_method,
        referenceNo: payment.reference_no,
        notes: payment.notes,
        previousBalance: prevBalance,
        newBalance: balanceAfter,
        createdAt: payment.created_at
      }
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Supplier payment error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to record supplier payment' });
  } finally {
    client.release();
  }
});

export { router as supplierRouter };

