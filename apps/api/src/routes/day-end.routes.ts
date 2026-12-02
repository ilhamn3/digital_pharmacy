import { Router, Response } from 'express';
import { z } from 'zod';
import Decimal from 'decimal.js';
import { pool } from '../db/pool.js';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { logAuditWithClient } from '../services/audit.service.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { getColomboDateFormatted, getColomboTimestamp } from '../utils/date.js';

export const dayEndRouter = Router();

dayEndRouter.use(authenticate);

const dayEndCloseSchema = z.object({
  businessDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional(),
  openingFloat: z.number().min(0).default(0),
  countedCash: z.number().min(0, 'Counted cash cannot be negative'),
  notes: z.string().optional().nullable()
});

/**
 * Helper to compute independent day-end totals for a given Colombo business date
 */
async function computeDayEndTotals(dbClient: any, businessDate: string, openingFloatInput: number = 0) {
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
       AND (created_at AT TIME ZONE 'Asia/Colombo')::date = $1`,
    [businessDate]
  );
  const supplierPayoutsDec = new Decimal(suppPaymentsRes.rows[0]?.cash_payouts || 0);

  // 6. Voided sales on this date
  const voidsRes = await dbClient.query(
    `SELECT 
       COALESCE(SUM(total_amount), 0) as voids_total,
       COUNT(id) as voids_count
     FROM sales
     WHERE status = 'voided' 
       AND (updated_at AT TIME ZONE 'Asia/Colombo')::date = $1`,
    [businessDate]
  );
  const voidsTotalDec = new Decimal(voidsRes.rows[0].voids_total);
  const voidsCount = parseInt(voidsRes.rows[0].voids_count, 10);

  // 7. Expected cash formula per requirements:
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
 * GET /api/v1/day-end/report
 * Retrieve day-end financial report for a specific business date or today
 */
dayEndRouter.get('/report', async (req: AuthenticatedRequest, res: Response) => {
  const targetDate = (req.query.date as string) || getColomboDateFormatted(new Date());

  try {
    // Check if this date has already been closed
    const closeRes = await pool.query(
      `SELECT dec.*, u.username as closed_by_username
       FROM day_end_closes dec
       LEFT JOIN users u ON dec.closed_by = u.id
       WHERE dec.business_date = $1`,
      [targetDate]
    );

    const isClosed = closeRes.rows.length > 0 && closeRes.rows[0].status === 'closed';
    const closeRow = closeRes.rows[0] || null;

    const openingFloat = closeRow ? Number(closeRow.opening_float) : 0;
    const computed = await computeDayEndTotals(pool, targetDate, openingFloat);

    const countedCash = closeRow ? new Decimal(closeRow.counted_cash) : computed.expectedCash;
    const variance = closeRow ? new Decimal(closeRow.cash_variance) : new Decimal(0);

    return res.json({
      businessDate: targetDate,
      isClosed,
      closedAt: closeRow?.closed_at || null,
      closedBy: closeRow?.closed_by_username || null,
      notes: closeRow?.notes || null,
      openingFloat: computed.openingFloat.toNumber(),
      expectedCash: computed.expectedCash.toNumber(),
      countedCash: countedCash.toNumber(),
      cashVariance: variance.toNumber(),
      salesSummary: {
        cash: computed.cashSales.toNumber(),
        card: computed.cardSales.toNumber(),
        bankTransfer: computed.transferSales.toNumber(),
        storeCredit: computed.creditSales.toNumber(),
        total: computed.totalSales.toNumber(),
        count: computed.salesCount
      },
      refundsSummary: {
        cash: computed.cashRefunds.toNumber(),
        card: computed.cardRefunds.toNumber(),
        storeCredit: computed.creditRefunds.toNumber(),
        total: computed.totalRefunds.toNumber(),
        count: computed.returnsCount
      },
      customerRepayments: {
        cash: computed.customerCashRepayments.toNumber(),
        total: computed.totalCustomerRepayments.toNumber(),
        count: computed.repaymentsCount
      },
      supplierPayouts: {
        cash: computed.supplierPayouts.toNumber()
      },
      discountsTotal: computed.totalDiscounts.toNumber(),
      voidsSummary: {
        count: computed.voidsCount,
        total: computed.voidsTotal.toNumber()
      }
    });
  } catch (error: any) {
    console.error('Day-end report error:', error);
    return res.status(500).json({ error: 'INTERNAL_ERROR', message: 'Failed to generate day-end report' });
  }
});

/**
 * GET /api/v1/day-end/current
 * Shortcut to fetch today's current live day-end summary
 */
dayEndRouter.get('/current', async (req: AuthenticatedRequest, res: Response) => {
  const today = getColomboDateFormatted(new Date());
  req.query.date = today;
  return (dayEndRouter as any).handle(req, res);
});

/**
 * POST /api/v1/day-end/close
 * Finalize and close the business day (Owner / Pharmacist only)
 * Day close record is immutable and prevents further transactions on that date.
 */
dayEndRouter.post('/close', requireRoles('owner', 'pharmacist'), async (req: AuthenticatedRequest, res: Response) => {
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
  const targetDate = payload.businessDate || getColomboDateFormatted(new Date());
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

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

    // 2. Compute exact independent financial totals
    const computed = await computeDayEndTotals(client, targetDate, payload.openingFloat);
    const countedCashDec = new Decimal(payload.countedCash);
    const varianceDec = countedCashDec.minus(computed.expectedCash);

    // 3. Insert or finalize record in day_end_closes
    const insertCloseRes = await client.query(
      `INSERT INTO day_end_closes (
         business_date, opening_float, closing_cash, counted_cash, expected_cash,
         cash_variance, cash_sales, card_sales, transfer_sales, credit_sales,
         total_sales, cash_refunds, card_refunds, total_refunds,
         customer_repayments, supplier_payouts, total_discounts,
         voids_total, voids_count, status, notes, closed_by, closed_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, 'closed', $20, $21, NOW()
       )
       ON CONFLICT (business_date) DO UPDATE SET
         opening_float = EXCLUDED.opening_float,
         closing_cash = EXCLUDED.closing_cash,
         counted_cash = EXCLUDED.counted_cash,
         expected_cash = EXCLUDED.expected_cash,
         cash_variance = EXCLUDED.cash_variance,
         cash_sales = EXCLUDED.cash_sales,
         card_sales = EXCLUDED.card_sales,
         transfer_sales = EXCLUDED.transfer_sales,
         credit_sales = EXCLUDED.credit_sales,
         total_sales = EXCLUDED.total_sales,
         cash_refunds = EXCLUDED.cash_refunds,
         card_refunds = EXCLUDED.card_refunds,
         total_refunds = EXCLUDED.total_refunds,
         customer_repayments = EXCLUDED.customer_repayments,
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
        countedCashDec.toFixed(2),
        countedCashDec.toFixed(2),
        computed.expectedCash.toFixed(2),
        varianceDec.toFixed(2),
        computed.cashSales.toFixed(2),
        computed.cardSales.toFixed(2),
        computed.transferSales.toFixed(2),
        computed.creditSales.toFixed(2),
        computed.totalSales.toFixed(2),
        computed.cashRefunds.toFixed(2),
        computed.cardRefunds.toFixed(2),
        computed.totalRefunds.toFixed(2),
        computed.customerCashRepayments.toFixed(2),
        computed.supplierPayouts.toFixed(2),
        computed.totalDiscounts.toFixed(2),
        computed.voidsTotal.toFixed(2),
        computed.voidsCount,
        payload.notes?.trim() || null,
        userId
      ]
    );

    const closedRecord = insertCloseRes.rows[0];

    // 4. Audit logging
    await logAuditWithClient(client, {
      userId,
      action: 'DAY_END_CLOSE',
      entity: 'DAY_END_CLOSE',
      entityId: closedRecord.id,
      beforeState: { businessDate: targetDate, status: 'open' },
      afterState: {
        businessDate: targetDate,
        status: 'closed',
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
        businessDate: closedRecord.business_date,
        status: closedRecord.status,
        openingFloat: new Decimal(closedRecord.opening_float).toNumber(),
        expectedCash: new Decimal(closedRecord.expected_cash).toNumber(),
        countedCash: new Decimal(closedRecord.counted_cash).toNumber(),
        cashVariance: new Decimal(closedRecord.cash_variance).toNumber(),
        salesSummary: {
          cash: new Decimal(closedRecord.cash_sales).toNumber(),
          card: new Decimal(closedRecord.card_sales).toNumber(),
          bankTransfer: new Decimal(closedRecord.transfer_sales).toNumber(),
          storeCredit: new Decimal(closedRecord.credit_sales).toNumber(),
          total: new Decimal(closedRecord.total_sales).toNumber()
        },
        refundsSummary: {
          cash: new Decimal(closedRecord.cash_refunds).toNumber(),
          card: new Decimal(closedRecord.card_refunds).toNumber(),
          total: new Decimal(closedRecord.total_refunds).toNumber()
        },
        customerRepayments: {
          cash: new Decimal(closedRecord.customer_repayments).toNumber()
        },
        supplierPayouts: {
          cash: new Decimal(closedRecord.supplier_payouts).toNumber()
        },
        discountsTotal: new Decimal(closedRecord.total_discounts).toNumber(),
        voidsSummary: {
          count: closedRecord.voids_count,
          total: new Decimal(closedRecord.voids_total).toNumber()
        },
        notes: closedRecord.notes,
        closedAt: closedRecord.closed_at
      }
    });
  } catch (error: any) {
    await client.query('ROLLBACK');
    console.error('Day-end close error:', error);
    return res.status(500).json({
      error: 'INTERNAL_ERROR',
      message: 'Failed to close day-end',
      details: error.message
    });
  } finally {
    client.release();
  }
});
