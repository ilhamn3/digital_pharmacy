import { Response } from 'express';
import { authenticate, getClientIp } from '../middleware/auth.js';
import { requireRoles } from '../middleware/rbac.js';
import { AuthenticatedRequest } from '../types/auth.js';
import { logAudit } from '../services/audit.service.js';
import { generateCsv } from '../utils/csv.js';
import {
  AGEING_BUCKETS,
  getCategoryBreakdown,
  getCreditOutstanding,
  getInventoryRisk,
  getMonthComparison,
  getSalesSummary,
  getSalesTrend,
  getSlowMovers,
  getStockValuation,
  getSupplierDues,
  getSupplierInvoicesDue,
  getTopProducts,
  parseGranularity,
  parseReportPeriod,
  ReportParamsError
} from '../services/reports/index.js';
import { createRouter } from '../utils/async-router.js';
import { sendServerError } from '../utils/http-errors.js';

/**
 * GET /api/v1/reports/*  (Phase 2)
 *
 * Owner and pharmacist only; cashier gets 403 on every report and export.
 * Handlers are thin: the services in ../services/reports validate parameters (Zod) and do the work.
 *
 * Period reports take `from` and `to` (YYYY-MM-DD Colombo dates, inclusive, under 24 months).
 * As-of-now reports (slow-movers, inventory-risk, stock-valuation, credit-outstanding,
 * supplier-dues, supplier-invoices-due) use current stock and balances and ignore `from`/`to` if sent.
 *
 * Every report also has `/<name>/export.csv` (UTF-8 with BOM, formula cells escaped). Each export
 * writes a REPORT_EXPORTED audit entry with the report name, parameters and user before the file
 * is sent; if the audit write fails, the export fails.
 */
const router = createRouter();

router.use(authenticate, requireRoles('owner', 'pharmacist'));

type Query = Record<string, unknown>;
type Csv = { headers: { key: string; label: string }[]; rows: Record<string, unknown>[] };

interface ReportDefinition<T> {
  /** Runs the service with the request's query parameters. */
  run: (q: Query) => Promise<T>;
  /** Parameters recorded in the export audit entry and used in the file name. */
  params: (data: T) => Record<string, unknown>;
  csv: (data: T) => Csv;
}

const h = (key: string, label: string) => ({ key, label });

const periodOf = (q: Query) => parseReportPeriod({ from: q.from, to: q.to });

const reports: Record<string, ReportDefinition<any>> = {
  summary: {
    run: (q) => getSalesSummary(periodOf(q)),
    params: (d) => ({ ...d.period }),
    csv: (d) => ({
      headers: [
        h('from', 'From'), h('to', 'To'), h('grossSales', 'Gross Sales'), h('returns', 'Returns'), h('netSales', 'Net Sales'),
        h('cogs', 'COGS'), h('grossProfit', 'Gross Profit'), h('marginPercent', 'Margin %'), h('billCount', 'Bills'),
        h('averageBill', 'Average Bill'), h('taxCollected', 'Tax Collected')
      ],
      rows: [{ ...d, ...d.period }]
    })
  },

  'sales-trend': {
    run: (q) => getSalesTrend(periodOf(q), parseGranularity(q.granularity ?? 'day')),
    params: (d) => ({ ...d.period, granularity: d.granularity }),
    csv: (d) => ({
      headers: [
        h('periodStart', 'Period Start'), h('periodEnd', 'Period End'), h('grossSales', 'Gross Sales'), h('returns', 'Returns'),
        h('netSales', 'Net Sales'), h('cogs', 'COGS'), h('grossProfit', 'Gross Profit'), h('marginPercent', 'Margin %'),
        h('billCount', 'Bills'), h('taxCollected', 'Tax Collected')
      ],
      rows: d.points
    })
  },

  'top-products': {
    run: (q) => getTopProducts(periodOf(q), { by: q.by as any, limit: q.limit as any }),
    params: (d) => ({ ...d.period, by: d.by, limit: d.limit }),
    csv: (d) => ({
      headers: [
        h('rank', 'Rank'), h('name', 'Product'), h('genericName', 'Generic Name'), h('category', 'Category'),
        h('quantitySold', 'Qty Sold'), h('quantityReturned', 'Qty Returned'), h('netQuantity', 'Net Qty'),
        h('grossSales', 'Gross Sales'), h('returns', 'Returns'), h('netSales', 'Net Sales'), h('cogs', 'COGS'),
        h('grossProfit', 'Gross Profit'), h('marginPercent', 'Margin %'), h('billCount', 'Bills')
      ],
      rows: d.products.map((p: any, i: number) => ({ rank: i + 1, ...p }))
    })
  },

  categories: {
    run: (q) => getCategoryBreakdown(periodOf(q)),
    params: (d) => ({ ...d.period }),
    csv: (d) => ({
      headers: [
        h('category', 'Category'), h('productCount', 'Products'), h('grossSales', 'Gross Sales'), h('returns', 'Returns'),
        h('netSales', 'Net Sales'), h('cogs', 'COGS'), h('grossProfit', 'Gross Profit'), h('marginPercent', 'Margin %'),
        h('sharePercent', 'Share %')
      ],
      rows: [...d.categories, { category: 'Total', ...d.totals, productCount: '', sharePercent: '' }]
    })
  },

  'slow-movers': {
    run: (q) => getSlowMovers({ days: q.days as any }),
    params: (d) => ({ asOf: d.asOf, days: d.days }),
    csv: (d) => ({
      headers: [
        h('status', 'Status'), h('name', 'Product'), h('genericName', 'Generic Name'), h('category', 'Category'),
        h('stockOnHand', 'Stock On Hand'), h('stockValueAtCost', 'Stock Value at Cost'),
        h('quantitySoldInWindow', `Sold in Last ${d.days} Days`), h('stockCoverDays', 'Stock Cover (Days)'),
        h('lastSaleDate', 'Last Sale Date'), h('daysSinceLastSale', 'Days Since Last Sale')
      ],
      rows: d.products
    })
  },

  'inventory-risk': {
    run: () => getInventoryRisk(),
    params: (d) => ({ asOf: d.asOf }),
    csv: (d) => {
      const risk = (days: number) => (days <= 0 ? 'Expired' : days <= 30 ? 'Expiring 1-30 days' : days <= 60 ? 'Expiring 31-60 days' : 'Expiring 61-90 days');
      const batchRow = (b: any) => ({
        risk: risk(b.daysToExpiry), productName: b.productName, category: b.category, batchNo: b.batchNo,
        expiryDate: b.expiryDate, daysToExpiry: b.daysToExpiry, quantity: b.quantity, reorderLevel: '', valueAtCost: b.valueAtCost
      });
      return {
        headers: [
          h('risk', 'Risk'), h('productName', 'Product'), h('category', 'Category'), h('batchNo', 'Batch No'),
          h('expiryDate', 'Expiry Date'), h('daysToExpiry', 'Days to Expiry'), h('quantity', 'Quantity'),
          h('reorderLevel', 'Reorder Level'), h('valueAtCost', 'Value at Cost')
        ],
        rows: [
          ...d.expiredBatches.map(batchRow),
          ...d.expiringBatches.map(batchRow),
          ...d.lowStock.products.map((p: any) => ({
            risk: Number(p.stockOnHand) === 0 ? 'Out of stock' : 'Low stock', productName: p.name, category: p.category,
            quantity: p.stockOnHand, reorderLevel: p.reorderLevel, valueAtCost: p.valueAtCost
          }))
        ]
      };
    }
  },

  'stock-valuation': {
    run: () => getStockValuation(),
    params: (d) => ({ asOf: d.asOf }),
    csv: (d) => ({
      headers: [
        h('category', 'Category'), h('productCount', 'Products'), h('batchCount', 'Batches'), h('quantity', 'Quantity'),
        h('valueAtCost', 'Value at Cost'), h('valueAtMrp', 'Value at MRP'), h('expiredValueAtCost', 'Expired Value at Cost')
      ],
      rows: [
        ...d.categories,
        { category: 'Total', ...d.totals },
        {
          category: 'Awaiting supplier return (not in stock)',
          batchCount: d.awaitingSupplierReturn.itemCount,
          quantity: d.awaitingSupplierReturn.quantity,
          valueAtCost: d.awaitingSupplierReturn.valueAtCost
        },
        {
          category: 'Sent to supplier - credit not confirmed (not in stock)',
          batchCount: d.awaitingSupplierCredit.itemCount,
          quantity: d.awaitingSupplierCredit.quantity,
          valueAtCost: d.awaitingSupplierCredit.valueAtCost
        }
      ]
    })
  },

  'credit-outstanding': {
    run: () => getCreditOutstanding(),
    params: (d) => ({ asOf: d.asOf }),
    csv: (d) => ({
      headers: [
        h('name', 'Customer'), h('creditLimit', 'Credit Limit'), h('balance', 'Balance'), h('overLimit', 'Over Limit'),
        ...AGEING_BUCKETS.map((b) => h(`age_${b}`, ageLabel(b))), h('unappliedCredit', 'Store Credit'),
        h('oldestUnpaidDate', 'Oldest Unpaid'), h('daysOutstanding', 'Days Outstanding'),
        h('lastPaymentDate', 'Last Payment Date'), h('lastPaymentAmount', 'Last Payment Amount')
      ],
      rows: [
        ...d.customers.map((c: any) => ({ ...c, overLimit: c.overLimit ? 'Yes' : 'No', ...flatAgeing(c.ageing) })),
        { name: 'Total', balance: d.totals.balance, unappliedCredit: d.totals.unappliedCredit, ...flatAgeing(d.totals.ageing) }
      ]
    })
  },

  'supplier-dues': {
    run: () => getSupplierDues(),
    params: (d) => ({ asOf: d.asOf }),
    csv: (d) => ({
      headers: [
        h('name', 'Supplier'), h('outstandingBalance', 'Outstanding Balance'),
        ...AGEING_BUCKETS.map((b) => h(`age_${b}`, ageLabel(b))), h('unappliedCredit', 'Advance Paid'),
        h('oldestUnpaidDate', 'Oldest Unpaid'), h('daysOutstanding', 'Days Outstanding'),
        h('lastPaymentDate', 'Last Payment Date'), h('lastPaymentAmount', 'Last Payment Amount'),
        h('daysSinceLastPayment', 'Days Since Last Payment'), h('lastPurchaseDate', 'Last Purchase Date'),
        h('overdueAmount', 'Overdue'), h('dueIn7DaysAmount', 'Due in 7 Days')
      ],
      rows: [
        ...d.suppliers.map((s: any) => ({ ...s, ...flatAgeing(s.ageing) })),
        {
          name: 'Total', outstandingBalance: d.totals.outstandingBalance, unappliedCredit: d.totals.unappliedCredit,
          ...flatAgeing(d.totals.ageing), overdueAmount: d.totals.overdueAmount, dueIn7DaysAmount: d.totals.dueIn7DaysAmount
        }
      ]
    })
  },

  'supplier-invoices-due': {
    run: (q) => getSupplierInvoicesDue(typeof q.supplierId === 'string' && q.supplierId ? { supplierId: q.supplierId } : {}),
    params: (d) => ({ asOf: d.asOf }),
    csv: (d) => ({
      headers: [
        h('supplierName', 'Supplier'), h('invoiceNo', 'Invoice No'), h('invoiceDate', 'Invoice Date'), h('dueDate', 'Due Date'),
        h('invoiceAmount', 'Invoice Amount'), h('allocated', 'Paid / Credited'), h('outstanding', 'Outstanding'),
        h('daysToDue', 'Days to Due'), h('daysOverdue', 'Days Overdue'), h('status', 'Status')
      ],
      rows: [
        ...d.invoices,
        ...d.suppliers.map((s: any) => ({
          supplierName: `${s.supplierName} (total)`, outstanding: s.outstandingBalance,
          status: `overdue ${s.overdueAmount}; due in 7 days ${s.dueIn7DaysAmount}; not due ${s.notDueAmount}`
        })),
        { supplierName: 'Total', outstanding: d.totals.outstanding, status: `overdue ${d.totals.overdueAmount}; due in 7 days ${d.totals.dueIn7DaysAmount}` }
      ]
    })
  },

  compare: {
    run: (q) => getMonthComparison(q.month as string),
    params: (d) => ({ month: d.month, previousMonth: d.previousMonth }),
    csv: (d) => {
      const metrics: [string, string][] = [
        ['grossSales', 'Gross Sales'], ['returns', 'Returns'], ['netSales', 'Net Sales'], ['cogs', 'COGS'],
        ['grossProfit', 'Gross Profit'], ['marginPercent', 'Margin % (change in points)'], ['billCount', 'Bills'],
        ['averageBill', 'Average Bill'], ['taxCollected', 'Tax Collected']
      ];
      return {
        headers: [h('metric', 'Metric'), h('current', d.month), h('previous', d.previousMonth), h('change', 'Change'), h('changePercent', 'Change %')],
        rows: metrics.map(([key, label]) => ({ metric: label, ...d[key] }))
      };
    }
  }
};

function ageLabel(b: string): string {
  return b === 'over_90' ? 'Over 90 Days' : `${b.replace('_', '-')} Days`;
}

function flatAgeing(ageing: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(ageing).map(([k, v]) => [`age_${k}`, v]));
}

function fileName(name: string, params: Record<string, unknown>): string {
  const suffix =
    params.from && params.to ? `${params.from}_to_${params.to}` : params.month ? String(params.month) : `as-of-${params.asOf}`;
  return `report-${name}-${suffix}.csv`.replace(/[^A-Za-z0-9_.-]/g, '');
}

function sendError(res: Response, name: string, error: unknown) {
  if (error instanceof ReportParamsError) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: error.message, issues: error.issues });
  }
  // Log only the report name and error; never query values or row data.
  console.error(`Report ${name} failed:`, error instanceof Error ? error.message : error);
  return sendServerError(res, error, `Failed to build the ${name} report`);
}

router.get('/', (_req: AuthenticatedRequest, res: Response) => {
  return res.json({ status: 'ok', reports: Object.keys(reports), exports:Object.keys(reports).map((n) => `${n}/export.csv`) });
});

for (const [name, def] of Object.entries(reports)) {
  router.get(`/${name}`, async (req: AuthenticatedRequest, res: Response) => {
    try {
      return res.json(await def.run(req.query as Query));
    } catch (error) {
      return sendError(res, name, error);
    }
  });

  router.get(`/${name}/export.csv`, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const data = await def.run(req.query as Query);
      const { headers, rows } = def.csv(data);
      const csv = generateCsv(headers, rows, { keepPlainNumbers: true });
      const params = def.params(data);
      await logAudit({
        userId: req.user!.id,
        action: 'REPORT_EXPORTED',
        entity: 'report',
        entityId: name,
        afterState: { report: name, params, rowCount: rows.length, format: 'csv' },
        ipAddress: getClientIp(req)
      });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${fileName(name, params)}"`);
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).send(csv);
    } catch (error) {
      return sendError(res, name, error);
    }
  });
}

export { router as reportRouter };
