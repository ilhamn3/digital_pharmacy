import { api, ApiError, getAccessToken, refreshAccessToken } from './api.js';

/**
 * Typed client for the Phase 2 report API (`/api/v1/reports`).
 * Money, percentages and quantities arrive as decimal strings and stay strings
 * until they are formatted for display.
 */

export type Money = string;
export type Percent = string;
export type Quantity = string;
export type Granularity = 'day' | 'week' | 'month';

export interface ReportPeriod {
  from: string;
  to: string;
}

export interface SalesSummary {
  period: ReportPeriod;
  grossSales: Money;
  returns: Money;
  netSales: Money;
  cogs: Money;
  cogsBeforeReturns: Money;
  returnedCogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
  billCount: number;
  averageBill: Money | null;
  taxCollected: Money;
}

export interface SalesTrendPoint {
  periodStart: string;
  periodEnd: string;
  grossSales: Money;
  returns: Money;
  netSales: Money;
  cogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
  billCount: number;
  taxCollected: Money;
}

export interface SalesTrend {
  period: ReportPeriod;
  granularity: Granularity;
  points: SalesTrendPoint[];
}

export interface ProductPerformance {
  productId: string;
  name: string;
  genericName: string | null;
  category: string;
  quantitySold: Quantity;
  quantityReturned: Quantity;
  netQuantity: Quantity;
  grossSales: Money;
  returns: Money;
  netSales: Money;
  cogs: Money;
  grossProfit: Money;
  marginPercent: Percent | null;
  billCount: number;
}

export type TopProductsBy = 'quantity' | 'profit';

export interface TopProductsReport {
  period: ReportPeriod;
  by: TopProductsBy;
  limit: number;
  products: ProductPerformance[];
}

export interface SlowMover {
  productId: string;
  name: string;
  genericName: string | null;
  category: string;
  status: 'dead' | 'slow';
  stockOnHand: Quantity;
  stockValueAtCost: Money;
  quantitySoldInWindow: Quantity;
  stockCoverDays: number | null;
  lastSaleDate: string | null;
  daysSinceLastSale: number | null;
}

export interface SlowMoversReport {
  asOf: string;
  days: number;
  slowCoverDays: number;
  deadCount: number;
  slowCount: number;
  deadValueAtCost: Money;
  slowValueAtCost: Money;
  products: SlowMover[];
}

export interface StockBucket {
  batchCount: number;
  quantity: Quantity;
  valueAtCost: Money;
}

export interface RiskBatch {
  batchId: string;
  batchNo: string;
  productId: string;
  productName: string;
  category: string;
  expiryDate: string;
  daysToExpiry: number;
  quantity: Quantity;
  valueAtCost: Money;
}

export interface LowStockProduct {
  productId: string;
  name: string;
  category: string;
  stockOnHand: Quantity;
  reorderLevel: Quantity;
  valueAtCost: Money;
}

export interface InventoryRiskReport {
  asOf: string;
  expiring: { days0to30: StockBucket; days31to60: StockBucket; days61to90: StockBucket };
  cumulative: { within30: StockBucket; within60: StockBucket; within90: StockBucket };
  expired: StockBucket;
  lowStock: { productCount: number; outOfStockCount: number; valueAtCost: Money; products: LowStockProduct[] };
  expiringBatches: RiskBatch[];
  expiredBatches: RiskBatch[];
}

export type AgeingBucket = '0_30' | '31_60' | '61_90' | 'over_90';
export const AGEING_BUCKETS: readonly AgeingBucket[] = ['0_30', '31_60', '61_90', 'over_90'];
export const AGEING_LABELS: Record<AgeingBucket, string> = {
  '0_30': '0–30 days',
  '31_60': '31–60 days',
  '61_90': '61–90 days',
  over_90: 'Over 90 days'
};
export type Ageing = Record<AgeingBucket, Money>;

export interface CustomerCredit {
  customerId: string;
  name: string;
  creditLimit: Money;
  balance: Money;
  overLimit: boolean;
  ageing: Ageing;
  unappliedCredit: Money;
  oldestUnpaidDate: string | null;
  daysOutstanding: number | null;
  lastPaymentDate: string | null;
  lastPaymentAmount: Money | null;
}

export interface CreditOutstandingReport {
  asOf: string;
  customers: CustomerCredit[];
  totals: { customerCount: number; overLimitCount: number; balance: Money; ageing: Ageing; unappliedCredit: Money };
}

export interface SupplierDue {
  supplierId: string;
  name: string;
  outstandingBalance: Money;
  /** Open invoices past their due date (purchase date + credit days, or the owner's override). */
  overdueAmount?: Money;
  /** Open invoices due within the next 7 days (not yet overdue). */
  dueIn7DaysAmount?: Money;
  ageing: Ageing;
  unappliedCredit: Money;
  oldestUnpaidDate: string | null;
  daysOutstanding: number | null;
  lastPaymentDate: string | null;
  lastPaymentAmount: Money | null;
  daysSinceLastPayment: number | null;
  lastPurchaseDate: string | null;
}

export interface SupplierDuesReport {
  asOf: string;
  suppliers: SupplierDue[];
  totals: {
    supplierCount: number;
    outstandingBalance: Money;
    overdueAmount?: Money;
    dueIn7DaysAmount?: Money;
    ageing: Ageing;
    unappliedCredit: Money;
  };
}

export interface MoneyChange {
  current: Money;
  previous: Money;
  change: Money;
  changePercent: Percent | null;
}

export interface CountChange {
  current: number;
  previous: number;
  change: number;
  changePercent: Percent | null;
}

export interface NullableChange {
  current: string | null;
  previous: string | null;
  change: string | null;
  changePercent: Percent | null;
}

export interface MonthComparison {
  month: string;
  previousMonth: string;
  period: ReportPeriod;
  previousPeriod: ReportPeriod;
  isCurrentMonth: boolean;
  grossSales: MoneyChange;
  returns: MoneyChange;
  netSales: MoneyChange;
  cogs: MoneyChange;
  grossProfit: MoneyChange;
  taxCollected: MoneyChange;
  billCount: CountChange;
  averageBill: NullableChange;
  marginPercent: NullableChange;
  current: SalesSummary;
  previous: SalesSummary;
}

export type ReportName =
  | 'summary'
  | 'sales-trend'
  | 'top-products'
  | 'categories'
  | 'slow-movers'
  | 'inventory-risk'
  | 'stock-valuation'
  | 'credit-outstanding'
  | 'supplier-dues'
  | 'compare';

export type ReportQuery = Record<string, string | number | undefined>;

export function buildQuery(params: ReportQuery = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

function getReport<T>(name: ReportName, params?: ReportQuery): Promise<T> {
  return api.get<T>(`/reports/${name}${buildQuery(params)}`);
}

export const reportsApi = {
  summary: (period: ReportPeriod) => getReport<SalesSummary>('summary', { ...period }),
  salesTrend: (period: ReportPeriod, granularity: Granularity) =>
    getReport<SalesTrend>('sales-trend', { ...period, granularity }),
  topProducts: (period: ReportPeriod, by: TopProductsBy, limit = 10) =>
    getReport<TopProductsReport>('top-products', { ...period, by, limit }),
  slowMovers: (days = 90) => getReport<SlowMoversReport>('slow-movers', { days }),
  inventoryRisk: () => getReport<InventoryRiskReport>('inventory-risk'),
  creditOutstanding: () => getReport<CreditOutstandingReport>('credit-outstanding'),
  supplierDues: () => getReport<SupplierDuesReport>('supplier-dues'),
  compare: (month: string) => getReport<MonthComparison>('compare', { month })
};

function fileNameFrom(disposition: string | null, fallback: string): string {
  const match = disposition?.match(/filename="?([^";]+)"?/i);
  return match ? match[1] : fallback;
}

async function readError(response: Response): Promise<ApiError> {
  let body: any = null;
  try {
    body = await response.json();
  } catch {
    // not JSON
  }
  return new ApiError(
    response.status,
    body?.message || 'Could not download the CSV file.',
    body?.error || `HTTP_${response.status}`,
    body?.issues
  );
}

/**
 * Downloads a report as CSV. This goes straight to `fetch` (not `api.get`)
 * because reading the body as text would drop the UTF-8 byte-order mark that
 * Excel needs to show Sinhala and Tamil names correctly.
 */
export async function downloadReportCsv(name: ReportName, params?: ReportQuery): Promise<void> {
  const url = `/api/v1/reports/${name}/export.csv${buildQuery(params)}`;
  const send = (token: string | null) =>
    fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: token ? { Authorization: `Bearer ${token}` } : {}
    });

  let response: Response;
  try {
    response = await send(getAccessToken());
    if (response.status === 401) {
      const token = await refreshAccessToken();
      if (!token) throw new ApiError(401, 'Session expired. Please log in again.', 'UNAUTHORIZED');
      response = await send(token);
    }
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw new ApiError(0, 'Cannot reach the server. Please check your connection.', 'NETWORK_ERROR');
  }
  if (!response.ok) throw await readError(response);

  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = fileNameFrom(response.headers.get('content-disposition'), `report-${name}.csv`);
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 0);
}
