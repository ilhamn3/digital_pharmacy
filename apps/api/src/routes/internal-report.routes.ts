import { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { requireAgentToken, requireInternalNetwork } from '../middleware/internal-auth.js';
import { getClientIp } from '../middleware/auth.js';
import { logAudit } from '../services/audit.service.js';
import { ExpiringStockReport, ExpiryGroupTotal, getExpiringStock } from '../services/expiry-returns.service.js';
import {
  CategoryReport,
  CreditOutstandingReport,
  getCategoryBreakdown,
  getCreditOutstanding,
  getInventoryRisk,
  getMonthComparison,
  getSlowMovers,
  getSupplierDues,
  getTopProducts,
  InventoryRiskReport,
  monthSchema,
  ProductPerformance,
  Queryable,
  ReportParamsError,
  SalesSummary,
  SlowMoversReport,
  SupplierDuesReport
} from '../services/reports/index.js';
import { createRouter } from '../utils/async-router.js';
import { sendServerError } from '../utils/http-errors.js';

/**
 * GET /api/internal/reports/*  (Phase 2, for the Phase 3 agent)
 *
 * Service-to-service only: no user JWT, no cookies. Callers must come from loopback or a private
 * network (requireInternalNetwork) and send `Authorization: Bearer <AGENT_SERVICE_TOKEN>`
 * (requireAgentToken). See docs/api-reports.md, "Internal endpoint for the agent".
 *
 * Responses carry aggregated figures only. Each section is built from an explicit field list, so a
 * field added to a report service later does not reach the agent until it is added here: no
 * customer or supplier rows, names or phones, and no prescription patient or doctor names.
 * Exception (Step 8d): /expiry-alerts lists batches with the supplier NAME, because the alert tells
 * the owner which supplier to send them to. Still no customer data, ids, phones or balances.
 */
const router = createRouter();

/** Same shape as the login limiter; 30 requests a minute per address is far above a monthly job. */
const internalLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: (req) => (process.env.NODE_ENV === 'test' && !req.headers['x-enforce-rate-limit'] ? 1000 : 30),
  keyGenerator: (req) => getClientIp(req),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'RATE_LIMIT_EXCEEDED', message: 'Too many requests. Please try again later.' }
});

// Network check first (cheap, stateless), then the limiter, so brute-forcing the token is throttled.
router.use(requireInternalNetwork, internalLimiter, requireAgentToken);

/** How many products each top-products list returns. */
export const MONTHLY_TOP_PRODUCTS_LIMIT = 10;

const monthlyQuerySchema = z.object({ month: monthSchema.optional() }).strict();

/** The last full calendar month in Asia/Colombo, as YYYY-MM. */
async function lastFullColomboMonth(): Promise<string> {
  const res = await pool.query(
    `SELECT to_char(date_trunc('month', now() AT TIME ZONE 'Asia/Colombo') - interval '1 month', 'YYYY-MM') AS m`
  );
  return res.rows[0].m;
}

const pickSummary = (s: SalesSummary) => ({
  period: s.period,
  grossSales: s.grossSales,
  returns: s.returns,
  netSales: s.netSales,
  cogs: s.cogs,
  cogsBeforeReturns: s.cogsBeforeReturns,
  returnedCogs: s.returnedCogs,
  grossProfit: s.grossProfit,
  marginPercent: s.marginPercent,
  billCount: s.billCount,
  averageBill: s.averageBill,
  taxCollected: s.taxCollected,
  taxRefunded: s.taxRefunded,
  netTaxCollected: s.netTaxCollected
});

const pickProduct = (p: ProductPerformance) => ({
  productId: p.productId,
  name: p.name,
  genericName: p.genericName,
  category: p.category,
  quantitySold: p.quantitySold,
  quantityReturned: p.quantityReturned,
  netQuantity: p.netQuantity,
  grossSales: p.grossSales,
  returns: p.returns,
  netSales: p.netSales,
  cogs: p.cogs,
  grossProfit: p.grossProfit,
  marginPercent: p.marginPercent,
  billCount: p.billCount
});

const pickCategories = (r: CategoryReport) => ({
  categories: r.categories.map((c) => ({
    category: c.category,
    productCount: c.productCount,
    grossSales: c.grossSales,
    returns: c.returns,
    netSales: c.netSales,
    cogs: c.cogs,
    grossProfit: c.grossProfit,
    marginPercent: c.marginPercent,
    sharePercent: c.sharePercent
  })),
  totals: {
    grossSales: r.totals.grossSales,
    returns: r.totals.returns,
    netSales: r.totals.netSales,
    cogs: r.totals.cogs,
    grossProfit: r.totals.grossProfit,
    marginPercent: r.totals.marginPercent
  }
});

const pickInventoryRisk = (r: InventoryRiskReport) => ({
  asOf: r.asOf,
  expiring: r.expiring,
  cumulative: r.cumulative,
  expired: r.expired,
  lowStock: { productCount: r.lowStock.productCount, outOfStockCount: r.lowStock.outOfStockCount, valueAtCost: r.lowStock.valueAtCost }
});

const pickSlowMovers = (r: SlowMoversReport) => ({
  asOf: r.asOf,
  days: r.days,
  slowCoverDays: r.slowCoverDays,
  deadCount: r.deadCount,
  slowCount: r.slowCount,
  deadValueAtCost: r.deadValueAtCost,
  slowValueAtCost: r.slowValueAtCost
});

const pickCredit = (r: CreditOutstandingReport) => ({
  asOf: r.asOf,
  customerCount: r.totals.customerCount,
  overLimitCount: r.totals.overLimitCount,
  balance: r.totals.balance,
  ageing: r.totals.ageing,
  unappliedCredit: r.totals.unappliedCredit
});

const pickSupplierDues = (r: SupplierDuesReport) => ({
  asOf: r.asOf,
  supplierCount: r.totals.supplierCount,
  outstandingBalance: r.totals.outstandingBalance,
  ageing: r.totals.ageing,
  unappliedCredit: r.totals.unappliedCredit,
  overdueAmount: r.totals.overdueAmount,
  dueIn7DaysAmount: r.totals.dueIn7DaysAmount
});

/**
 * Builds the monthly report from the Phase 2 services. Exported so tests can run it inside a
 * rolled-back transaction and compare it with direct service calls.
 *
 * Sequential, not Promise.all: `db` may be a single transaction client (as in compare.ts).
 * Inventory risk, slow movers, credit and supplier dues are as of today (their `asOf`), not as of
 * the month end, because stock and balances are only held as current values.
 */
export async function buildMonthlyReport(month: string, db: Queryable = pool) {
  const comparison = await getMonthComparison(month, db);
  const period = comparison.period;
  const byQuantity = await getTopProducts(period, { by: 'quantity', limit: MONTHLY_TOP_PRODUCTS_LIMIT }, db);
  const byProfit = await getTopProducts(period, { by: 'profit', limit: MONTHLY_TOP_PRODUCTS_LIMIT }, db);
  const categories = await getCategoryBreakdown(period, db);
  const inventoryRisk = await getInventoryRisk({}, db);
  const slowMovers = await getSlowMovers({}, db);
  const credit = await getCreditOutstanding({}, db);
  const supplierDues = await getSupplierDues({}, db);

  const { current, previous, ...changes } = comparison;
  return {
    month: comparison.month,
    previousMonth: comparison.previousMonth,
    period: comparison.period,
    previousPeriod: comparison.previousPeriod,
    isCurrentMonth: comparison.isCurrentMonth,
    currency: 'LKR',
    timezone: 'Asia/Colombo',
    sales: {
      current: pickSummary(current),
      previous: pickSummary(previous),
      change: {
        grossSales: changes.grossSales,
        returns: changes.returns,
        netSales: changes.netSales,
        cogs: changes.cogs,
        grossProfit: changes.grossProfit,
        taxCollected: changes.taxCollected,
        billCount: changes.billCount,
        averageBill: changes.averageBill,
        marginPercent: changes.marginPercent
      }
    },
    topProducts: {
      limit: MONTHLY_TOP_PRODUCTS_LIMIT,
      byQuantity: byQuantity.products.map(pickProduct),
      byProfit: byProfit.products.map(pickProduct)
    },
    categories: pickCategories(categories),
    inventoryRisk: pickInventoryRisk(inventoryRisk),
    slowMovers: pickSlowMovers(slowMovers),
    creditOutstanding: pickCredit(credit),
    supplierDues: pickSupplierDues(supplierDues)
  };
}

router.get('/monthly', async (req: Request, res: Response) => {
  try {
    const parsed = monthlyQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw new ReportParamsError(parsed.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)));
    }
    const month = parsed.data.month ?? (await lastFullColomboMonth());
    const report = await buildMonthlyReport(month);

    // Fail closed like the CSV exports: no audit row, no data.
    await logAudit({
      userId: null,
      action: 'INTERNAL_REPORT_ACCESSED',
      entity: 'report',
      entityId: 'monthly',
      afterState: { report: 'monthly', month, caller: 'agent-service' },
      ipAddress: getClientIp(req)
    });

    res.setHeader('Cache-Control', 'no-store');
    return res.json(report);
  } catch (error) {
    if (error instanceof ReportParamsError) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: error.message, issues: error.issues });
    }
    // Never log the token, query values or row data.
    console.error('Internal monthly report failed:', error instanceof Error ? error.message : error);
    return sendServerError(res, error, 'Failed to build the monthly report');
  }
});

/** How many batches the expiry alert lists; `groups` always counts all of them. */
export const EXPIRY_ALERT_ITEM_LIMIT = 50;

const pickGroup = (g: ExpiryGroupTotal) => ({ batchCount: g.batchCount, quantity: g.quantity, valueAtCost: g.valueAtCost });

const pickExpiryAlerts = (r: ExpiringStockReport) => ({
  asOf: r.asOf,
  currency: 'LKR',
  timezone: 'Asia/Colombo',
  settings: { startDays: r.settings.startDays, urgentDays: r.settings.urgentDays, deadlineDays: r.settings.deadlineDays },
  groups: {
    returnWindow: pickGroup(r.groups.return_window),
    urgent: pickGroup(r.groups.urgent),
    pastDeadline: pickGroup(r.groups.past_deadline),
    expired: pickGroup(r.groups.expired)
  },
  itemLimit: r.limit,
  totalItems: r.total,
  items: r.items.map((i) => ({
    group: i.group,
    productName: i.productName,
    batchNo: i.batchNo,
    expiryDate: i.expiryDate,
    daysToExpiry: i.daysToExpiry,
    daysToReturnDeadline: i.daysToReturnDeadline,
    quantity: i.quantity,
    valueAtCost: i.valueAtCost,
    supplierName: i.supplierName,
    supplierReturnOpen: i.supplierReturnOpen
  }))
});

/**
 * GET /api/internal/reports/expiry-alerts  (Step 8d, for the future weekly alert email)
 * Takes no parameters. Contract: docs/phase-3-expiry-alerts-contract.md.
 */
router.get('/expiry-alerts', async (req: Request, res: Response) => {
  if (Object.keys(req.query).length > 0) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'This report takes no parameters' });
  }
  try {
    const report = pickExpiryAlerts(await getExpiringStock({ order: 'urgency', limit: EXPIRY_ALERT_ITEM_LIMIT }));
    // Fail closed: no audit row, no data.
    await logAudit({
      userId: null,
      action: 'INTERNAL_REPORT_ACCESSED',
      entity: 'report',
      entityId: 'expiry-alerts',
      afterState: { report: 'expiry-alerts', asOf: report.asOf, caller: 'agent-service' },
      ipAddress: getClientIp(req)
    });
    res.setHeader('Cache-Control', 'no-store');
    return res.json(report);
  } catch (error) {
    console.error('Internal expiry alerts report failed:', error instanceof Error ? error.message : error);
    return sendServerError(res, error, 'Failed to build the expiry alerts report');
  }
});

export { router as internalReportRouter };
