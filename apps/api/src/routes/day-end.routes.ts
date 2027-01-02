import { Response } from 'express';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAuditWithClient } from '../services/audit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted } from '../utils/date.js';
import { withTransaction } from '../db/transaction.js';
import { isDatabaseUnavailable } from '../utils/db-errors.js';
import { createRouter } from '../utils/async-router.js';
import { sendDatabaseUnavailable } from '../utils/http-errors.js';

export const dayEndRouter = createRouter();

dayEndRouter.use(authenticate, requireRoles('owner', 'pharmacist'));

const twoDecimalMoney = (val: number) =>
  new Decimal(val).toDecimalPlaces(2).equals(new Decimal(val));

const dayEndCloseSchema = z.object({
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional(),
  openingFloat: z
    .number()
    .min(0, 'Opening float cannot be negative')
    .refine(twoDecimalMoney, { message: 'Opening float must have at most 2 decimal places' })
    .optional(),
  openingFloatOverrideReason: z.string().optional().nullable(),
  countedCash: z
    .number()
    .min(0, 'Counted cash cannot be negative')
    .refine(twoDecimalMoney, { message: 'Counted cash must have at most 2 decimal places' }),
  notes: z.string().optional().nullable()
});

/**
 * Helper to compute independent day-end totals for an open Colombo business date
 */
async function computeDayEndTotals(dbClient: any, businessDate: string, openingFloatInput: Decimal | number = 0) {
  // 1. Sales payments breakdown for non-voided sales
  const paymentsRes = await dbClient.query(
    `SELECT 
       p.payment_type,
       COALESCE(SUM(p.amount), 0) as total_amount,
       COUNT(p.id) as count
     FROM payments p
     JOIN sales s ON p.sale_id = s.id
     WHERE s.status <> 'voided' 
       AND (s.created_at AT TIME ZONE 'Asia/Colombo')::date = $1
     GROUP BY p.payment_type`,
    [businessDate]
  );

  let cashSalesDec = new Decimal(0);
  let cardSalesDec = new Decimal(0);
  let transferSalesDec = new Decimal(0);

  for (const row of paymentsRes.rows) {
    if (row.payment_type === 'cash') cashSalesDec = new Decimal(row.total_amount);
    else if (row.payment_type === 'card') cardSalesDec = new Decimal(row.total_amount);
    else if (row.payment_type === 'bank_transfer') transferSalesDec = new Decimal(row.total_amount);
  }

  // 2. Sales totals & credit given (balance_due)
  const salesSummaryRes = await dbClient.query(
    `SELECT 
       COALESCE(SUM(total_amount), 0) as total_sales,
       COALESCE(SUM(balance_due), 0) as credit_sales,
       COALESCE(SUM(discount_amount), 0) as bill_discounts,
       COUNT(id) as total_count
     FROM sales
     WHERE status <> 'voided' 
       AND (created_at AT TIME ZONE 'Asia/Colombo')::date = $1`,
    [businessDate]
  );

  const totalSalesDec = new Decimal(salesSummaryRes.rows[0].total_sales);
  const creditSalesDec = new Decimal(salesSummaryRes.rows[0].credit_sales);
  const billDiscountsDec = new Decimal(salesSummaryRes.rows[0].bill_discounts);
  const salesCount = parseInt(salesSummaryRes.rows[0].total_count, 10);

  // Line item discounts
  const itemDiscountsRes = await dbClient.query(
    `SELECT COALESCE(SUM(si.discount_amount), 0) as line_discounts
     FROM sale_items si
     JOIN sales s ON si.sale_id = s.id
     WHERE s.status <> 'voided' 
       AND (s.created_at AT TIME ZONE 'Asia/Colombo')::date = $1`,
    [businessDate]
  );
  const lineDiscountsDec = new Decimal(itemDiscountsRes.rows[0].line_discounts);
  const totalDiscountsDec = billDiscountsDec.plus(lineDiscountsDec);

  // 3. Sales Returns summary
  const returnsSummaryRes = await dbClient.query(
    `SELECT 
       refund_payment_type,
       COALESCE(SUM(refund_amount), 0) as total_amount,
       COUNT(id) as count
     FROM sales_returns
     WHERE business_date = $1
     GROUP BY refund_payment_type`,
    [businessDate]
  );

  let cashRefundsDec = new Decimal(0);
  let cardRefundsDec = new Decimal(0);
  let creditRefundsDec = new Decimal(0);
  let returnsCount = 0;

  for (const row of returnsSummaryRes.rows) {
    returnsCount += parseInt(row.count, 10);
    if (row.refund_payment_type === 'cash') cashRefundsDec = new Decimal(row.total_amount);
    else if (row.refund_payment_type === 'card') cardRefundsDec = new Decimal(row.total_amount);
    else if (row.refund_payment_type === 'credit') creditRefundsDec = new Decimal(row.total_amount);
  }
  const totalRefundsDec = cashRefundsDec.plus(cardRefundsDec).plus(creditRefundsDec);

  // 4. Customer repayments
  const custPaymentsRes = await dbClient.query(
    `SELECT 
       payment_method,
       COALESCE(SUM(amount), 0) as total_amount,
       COUNT(id) as count
     FROM customer_payments
     WHERE business_date = $1
     GROUP BY payment_method`,
    [businessDate]
  );

  let customerCashRepaymentsDec = new Decimal(0);
  let customerOtherRepaymentsDec = new Decimal(0);
  let repaymentsCount = 0;

  for (const row of custPaymentsRes.rows) {
    repaymentsCount += parseInt(row.count, 10);
    if (row.payment_method === 'cash') {
      customerCashRepaymentsDec = customerCashRepaymentsDec.plus(new Decimal(row.total_amount));
    } else {
      customerOtherRepaymentsDec = customerOtherRepaymentsDec.plus(new Decimal(row.total_amount));
    }
  }
  const totalCustomerRepaymentsDec = customerCashRepaymentsDec.plus(customerOtherRepaymentsDec);

  // 5. Supplier cash payouts (if any)
  const suppPaymentsRes = await dbClient.query(
    `SELECT COALESCE(SUM(amount), 0) as cash_payouts
     FROM supplier_payments
     WHERE payment_method = 'cash' 
       AND business_date = $1`,
    [businessDate]
  );
  const supplierPayoutsDec = new Decimal(suppPaymentsRes.rows[0]?.cash_payouts || 0);

  // 6. Voided sales on this date (using voided_at!)
  const voidsRes = await dbClient.query(
    `SELECT 
       COALESCE(SUM(total_amount), 0) as voids_total,
       COUNT(id) as voids_count
     FROM sales
     WHERE status = 'voided' 
       AND (voided_at AT TIME ZONE 'Asia/Colombo')::date = $1`,
    [businessDate]
  );
  const voidsTotalDec = new Decimal(voidsRes.rows[0].voids_total);
  const voidsCount = parseInt(voidsRes.rows[0].voids_count, 10);

  // 7. Expected cash formula:
  // expected cash = opening float + cash sales - cash refunds + customer cash repayments - cash paid to suppliers
  const openingFloatDec = new Decimal(openingFloatInput);
  const expectedCashDec = openingFloatDec
    .plus(cashSalesDec)
    .minus(cashRefundsDec)
    .plus(customerCashRepaymentsDec)
    .minus(supplierPayoutsDec);

  return {
    businessDate,
    openingFloat: openingFloatDec,
    cashSales: cashSalesDec,
    cardSales: cardSalesDec,
    transferSales: transferSalesDec,
    creditSales: creditSalesDec,
    totalSales: totalSalesDec,
    salesCount,
    cashRefunds: cashRefundsDec,
    cardRefunds: cardRefundsDec,
    creditRefunds: creditRefundsDec,
    totalRefunds: totalRefundsDec,
    returnsCount,
    customerCashRepayments: customerCashRepaymentsDec,
    totalCustomerRepayments: totalCustomerRepaymentsDec,
    repaymentsCount,
    supplierPayouts: supplierPayoutsDec,
    totalDiscounts: totalDiscountsDec,
    voidsTotal: voidsTotalDec,
    voidsCount,
    expectedCash: expectedCashDec
  };
}

/**
 * Shared handler for GET /report and GET /current
 */
async function handleGetDayEndReport(targetDate: string, res: Response) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(targetDate)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Invalid date format (expected YYYY-MM-DD)' });
  }

  try {
    const closeRes = await pool.query(
      `SELECT dec.*, u.username as closed_by_username
       FROM day_end_closes dec
       LEFT JOIN users u ON dec.closed_by = u.id
       WHERE dec.business_date = $1`,
      [targetDate]
    );

    const closeRow = closeRes.rows[0] || null;
    const isClosed = Boolean(closeRow && closeRow.status === 'closed');

    // Closed days return the immutable stored snapshot directly
    if (isClosed && closeRow) {
      return res.json({
        businessDate: targetDate,
        isClosed: true,
        closedAt: closeRow.closed_at || null,
        closedBy: closeRow.closed_by_username || null,
        notes: closeRow.notes || null,
        openingFloat: new Decimal(closeRow.opening_float).toFixed(2),
        defaultOpeningFloat: new Decimal(closeRow.opening_float).toFixed(2),
        openingFloatOverrideReason: closeRow.opening_float_override_reason || null,
        expectedCash: new Decimal(closeRow.expected_cash).toFixed(2),
        countedCash: new Decimal(closeRow.counted_cash).toFixed(2),
        cashVariance: new Decimal(closeRow.cash_variance).toFixed(2),
        salesSummary: {
          cash: new Decimal(closeRow.cash_sales).toFixed(2),
          card: new Decimal(closeRow.card_sales).toFixed(2),
          bankTransfer: new Decimal(closeRow.transfer_sales).toFixed(2),
          storeCredit: new Decimal(closeRow.credit_sales).toFixed(2),
          total: new Decimal(closeRow.total_sales).toFixed(2),
          count: Number(closeRow.sales_count || 0)
        },
        refundsSummary: {
          cash: new Decimal(closeRow.cash_refunds).toFixed(2),
          card: new Decimal(closeRow.card_refunds).toFixed(2),
          storeCredit: new Decimal(closeRow.credit_refunds || 0).toFixed(2),
          total: new Decimal(closeRow.total_refunds).toFixed(2),
          count: Number(closeRow.returns_count || 0)
        },
        customerRepayments: {
          cash: new Decimal(closeRow.customer_repayments).toFixed(2),
          total: new Decimal(closeRow.customer_repayments).toFixed(2),
          count: Number(closeRow.repayments_count || 0)
        },
        supplierPayouts: {
          cash: new Decimal(closeRow.supplier_payouts).toFixed(2)
        },
        discountsTotal: new Decimal(closeRow.total_discounts).toFixed(2),
        voidsSummary: {
          count: Number(closeRow.voids_count || 0),
          total: new Decimal(closeRow.voids_total).toFixed(2)
        }
      });
    }

    // Open day: default opening float to previous closed day's counted_cash
    const prevCloseRes = await pool.query(
      `SELECT counted_cash FROM day_end_closes
       WHERE business_date < $1 AND status = 'closed'
       ORDER BY business_date DESC LIMIT 1`,
      [targetDate]
    );
    const defaultOpeningFloat = prevCloseRes.rows.length > 0
      ? new Decimal(prevCloseRes.rows[0].counted_cash)
      : new Decimal(0);

    const computed = await computeDayEndTotals(pool, targetDate, defaultOpeningFloat);

    return res.json({
      businessDate: targetDate,
      isClosed: false,
      closedAt: null,
      closedBy: null,
      notes: null,
      openingFloat: computed.openingFloat.toFixed(2),
      defaultOpeningFloat: defaultOpeningFloat.toFixed(2),
      openingFloatOverrideReason: null,
      expectedCash: computed.expectedCash.toFixed(2),
      countedCash: computed.expectedCash.toFixed(2),
      cashVariance: '0.00',
      salesSummary: {
        cash: computed.cashSales.toFixed(2),
        card: computed.cardSales.toFixed(2),
        bankTransfer: computed.transferSales.toFixed(2),
        storeCredit: computed.creditSales.toFixed(2),
        total: computed.totalSales.toFixed(2),
        count: computed.salesCount
      },
      refundsSummary: {
        cash: computed.cashRefunds.toFixed(2),
        card: computed.cardRefunds.toFixed(2),
        storeCredit: computed.creditRefunds.toFixed(2),
        total: computed.totalRefunds.toFixed(2),
        count: computed.returnsCount
      },
      customerRepayments: {
        cash: computed.customerCashRepayments.toFixed(2),
        total: computed.totalCustomerRepayments.toFixed(2),
        count: computed.repaymentsCount
      },
      supplierPayouts: {
        cash: computed.supplierPayouts.toFixed(2)
      },
      discountsTotal: computed.totalDiscounts.toFixed(2),
      voidsSummary: {
        count: computed.voidsCount,
        total: computed.voidsTotal.toFixed(2)
      }
    });
  } catch (error: any) {
    console.error('Day-end report error:', error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to generate day-end report',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  }
}

/**
 * GET /api/v1/day-end/report
 * Retrieve day-end financial report for a specific business date or today
 */
dayEndRouter.get('/report', async (req: AuthenticatedRequest, res: Response) => {
  const targetDate = (req.query.date as string) || getColomboDateFormatted(new Date());
  return handleGetDayEndReport(targetDate, res);
});

/**
 * GET /api/v1/day-end/current
 * Shortcut to fetch today's current live day-end summary
 */
dayEndRouter.get('/current', async (_req: AuthenticatedRequest, res: Response) => {
  const today = getColomboDateFormatted(new Date());
  return handleGetDayEndReport(today, res);
});

/**
 * POST /api/v1/day-end/close
 * Finalize and close the business day (Owner / Pharmacist only)
 * Day close record is immutable and prevents further transactions on that date.
 */
dayEndRouter.post('/close', async (req: AuthenticatedRequest, res: Response) => {
  const userId = req.user!.id;
  const ipAddress = getClientIp(req);

  const parseResult = dayEndCloseSchema.safeParse(req.body);
  if (!parseResult.success) {
    return res.status(400).json({
      error: 'VALIDATION_ERROR',
      details: parseResult.error.format()
    });
  }

  const payload = parseResult.data;
  const todayColombo = getColomboDateFormatted(new Date());
  const targetDate = payload.businessDate || todayColombo;

  // Reject future business dates
  if (targetDate > todayColombo) {
    return res.status(400).json({
      error: 'FUTURE_BUSINESS_DATE',
      message: `Cannot close future business date ${targetDate}. Current Colombo date is ${todayColombo}.`
    });
  }

  try {
    return await withTransaction(async (client) => {
      // Exclusive advisory lock on targetDate so close cannot race an in-flight sale/return/payment
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`day_end:${targetDate}`]);

      // 1. Verify not already closed FOR UPDATE
      const existingCloseRes = await client.query(
        `SELECT * FROM day_end_closes WHERE business_date = $1 FOR UPDATE`,
        [targetDate]
      );

      if (existingCloseRes.rows.length > 0 && existingCloseRes.rows[0].status === 'closed') {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'DAY_ALREADY_CLOSED',
          message: `Business date ${targetDate} has already been closed and finalized. Closed days are immutable.`
        });
      }

      // 2. Determine default opening float from previous closed day's counted_cash
      const prevCloseRes = await client.query(
        `SELECT counted_cash FROM day_end_closes
         WHERE business_date < $1 AND status = 'closed'
         ORDER BY business_date DESC LIMIT 1`,
        [targetDate]
      );
      const defaultOpeningFloat = prevCloseRes.rows.length > 0
        ? new Decimal(prevCloseRes.rows[0].counted_cash)
        : new Decimal(0);

      let effectiveOpeningFloat = defaultOpeningFloat;
      let openingFloatOverrideReason: string | null = null;

      if (payload.openingFloat !== undefined) {
        const requestedFloat = new Decimal(payload.openingFloat);
        if (!requestedFloat.equals(defaultOpeningFloat)) {
          if (!payload.openingFloatOverrideReason || !payload.openingFloatOverrideReason.trim()) {
            await client.query('ROLLBACK');
            return res.status(400).json({
              error: 'OPENING_FLOAT_OVERRIDE_REASON_REQUIRED',
              message: `Opening float (${requestedFloat.toFixed(2)}) differs from default (${defaultOpeningFloat.toFixed(2)}). An override reason is required.`
            });
          }
          openingFloatOverrideReason = payload.openingFloatOverrideReason.trim();
        }
        effectiveOpeningFloat = requestedFloat;
      }

      // 3. Compute exact independent financial totals
      const computed = await computeDayEndTotals(client, targetDate, effectiveOpeningFloat);
      const countedCashDec = new Decimal(payload.countedCash);
      const varianceDec = countedCashDec.minus(computed.expectedCash);

      // 4. Insert or finalize record in day_end_closes
      const insertCloseRes = await client.query(
        `INSERT INTO day_end_closes (
           business_date, opening_float, opening_float_override_reason, closing_cash, counted_cash, expected_cash,
           cash_variance, cash_sales, card_sales, transfer_sales, credit_sales,
           total_sales, sales_count, cash_refunds, card_refunds, credit_refunds, total_refunds, returns_count,
           customer_repayments, repayments_count, supplier_payouts, total_discounts,
           voids_total, voids_count, status, notes, closed_by, closed_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, 'closed', $25, $26, NOW()
         )
         ON CONFLICT (business_date) DO UPDATE SET
           opening_float = EXCLUDED.opening_float,
           opening_float_override_reason = EXCLUDED.opening_float_override_reason,
           closing_cash = EXCLUDED.closing_cash,
           counted_cash = EXCLUDED.counted_cash,
           expected_cash = EXCLUDED.expected_cash,
           cash_variance = EXCLUDED.cash_variance,
           cash_sales = EXCLUDED.cash_sales,
           card_sales = EXCLUDED.card_sales,
           transfer_sales = EXCLUDED.transfer_sales,
           credit_sales = EXCLUDED.credit_sales,
           total_sales = EXCLUDED.total_sales,
           sales_count = EXCLUDED.sales_count,
           cash_refunds = EXCLUDED.cash_refunds,
           card_refunds = EXCLUDED.card_refunds,
           credit_refunds = EXCLUDED.credit_refunds,
           total_refunds = EXCLUDED.total_refunds,
           returns_count = EXCLUDED.returns_count,
           customer_repayments = EXCLUDED.customer_repayments,
           repayments_count = EXCLUDED.repayments_count,
           supplier_payouts = EXCLUDED.supplier_payouts,
           total_discounts = EXCLUDED.total_discounts,
           voids_total = EXCLUDED.voids_total,
           voids_count = EXCLUDED.voids_count,
           status = 'closed',
           notes = EXCLUDED.notes,
           closed_by = EXCLUDED.closed_by,
           closed_at = NOW(),
           updated_at = NOW()
         RETURNING *`,
        [
          targetDate,
          computed.openingFloat.toFixed(2),
          openingFloatOverrideReason,
          countedCashDec.toFixed(2),
          countedCashDec.toFixed(2),
          computed.expectedCash.toFixed(2),
          varianceDec.toFixed(2),
          computed.cashSales.toFixed(2),
          computed.cardSales.toFixed(2),
          computed.transferSales.toFixed(2),
          computed.creditSales.toFixed(2),
          computed.totalSales.toFixed(2),
          computed.salesCount,
          computed.cashRefunds.toFixed(2),
          computed.cardRefunds.toFixed(2),
          computed.creditRefunds.toFixed(2),
          computed.totalRefunds.toFixed(2),
          computed.returnsCount,
          computed.customerCashRepayments.toFixed(2),
          computed.repaymentsCount,
          computed.supplierPayouts.toFixed(2),
          computed.totalDiscounts.toFixed(2),
          computed.voidsTotal.toFixed(2),
          computed.voidsCount,
          payload.notes?.trim() || null,
          userId
        ]
      );

      const closedRecord = insertCloseRes.rows[0];

      // 5. Audit logging
      await logAuditWithClient(client, {
        userId,
        action: 'DAY_END_CLOSE',
        entity: 'DAY_END_CLOSE',
        entityId: closedRecord.id,
        beforeState: { businessDate: targetDate, status: 'open' },
        afterState: {
          businessDate: targetDate,
          status: 'closed',
          openingFloat: computed.openingFloat.toFixed(2),
          ...(openingFloatOverrideReason ? { openingFloatOverrideReason } : {}),
          expectedCash: computed.expectedCash.toFixed(2),
          countedCash: countedCashDec.toFixed(2),
          variance: varianceDec.toFixed(2),
          totalSales: computed.totalSales.toFixed(2)
        },
        ipAddress
      });

      await client.query('COMMIT');

      return res.status(200).json({
        message: `Day-end close for date ${targetDate} completed successfully. The business date is now finalized and immutable.`,
        dayEndClose: {
          id: closedRecord.id,
          businessDate: typeof closedRecord.business_date === 'string'
            ? closedRecord.business_date
            : closedRecord.business_date.toISOString().split('T')[0],
          status: closedRecord.status,
          openingFloat: new Decimal(closedRecord.opening_float).toFixed(2),
          openingFloatOverrideReason: closedRecord.opening_float_override_reason || null,
          expectedCash: new Decimal(closedRecord.expected_cash).toFixed(2),
          countedCash: new Decimal(closedRecord.counted_cash).toFixed(2),
          cashVariance: new Decimal(closedRecord.cash_variance).toFixed(2),
          salesSummary: {
            cash: new Decimal(closedRecord.cash_sales).toFixed(2),
            card: new Decimal(closedRecord.card_sales).toFixed(2),
            bankTransfer: new Decimal(closedRecord.transfer_sales).toFixed(2),
            storeCredit: new Decimal(closedRecord.credit_sales).toFixed(2),
            total: new Decimal(closedRecord.total_sales).toFixed(2),
            count: Number(closedRecord.sales_count || 0)
          },
          refundsSummary: {
            cash: new Decimal(closedRecord.cash_refunds).toFixed(2),
            card: new Decimal(closedRecord.card_refunds).toFixed(2),
            storeCredit: new Decimal(closedRecord.credit_refunds || 0).toFixed(2),
            total: new Decimal(closedRecord.total_refunds).toFixed(2),
            count: Number(closedRecord.returns_count || 0)
          },
          customerRepayments: {
            cash: new Decimal(closedRecord.customer_repayments).toFixed(2),
            count: Number(closedRecord.repayments_count || 0)
          },
          supplierPayouts: {
            cash: new Decimal(closedRecord.supplier_payouts).toFixed(2)
          },
          discountsTotal: new Decimal(closedRecord.total_discounts).toFixed(2),
          voidsSummary: {
            count: Number(closedRecord.voids_count || 0),
            total: new Decimal(closedRecord.voids_total).toFixed(2)
          },
          notes: closedRecord.notes,
          closedAt: closedRecord.closed_at
        }
      });
    });
  } catch (error: any) {
    console.error('Day-end close error:', error);
    if (isDatabaseUnavailable(error)) return sendDatabaseUnavailable(res);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to close day-end',
      ...(process.env.NODE_ENV === 'development' ? { details: error.message } : {})
    });
  }
});
