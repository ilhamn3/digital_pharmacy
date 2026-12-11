# Phase 3 Report Data Contract

> **Status:** Draft for sign-off by Teammate A (Phase 2) and Ilham (Project Lead)
> **Scope:** Internal report endpoints (`GET /internal/reports/*`), TypeScript output types (Phase 2 services), Pydantic mirror schemas (`apps/agent/app/schemas/report.py`), and Chapter 0 architectural decisions.
> **References:** `docs/phase-2-reports.md`, `docs/phase-3-agent-email.md`, `docs/phase2-implementation-guide.md`.

---

## 1. Shared Conventions

All Phase 2 report service functions and Phase 3 internal endpoints follow these rules:

- **Wire format:** JSON with `camelCase` field names. Python Pydantic models in `apps/agent/app/schemas/report.py` accept `camelCase` aliases (and `snake_case` internally) with `extra="forbid"`.
- **Money & percentages:** Returned as **decimal strings** with 2 decimal places (e.g. `"1828500.00"`, `"23.31"`), never IEEE-754 floats. Pydantic rejects raw `float` values.
- **Quantities:** Returned as decimal strings (e.g. `"1200.00"` or `"7.50"`) to support fractional quantities if enabled.
- **Nullability on divide-by-zero:**
  - `marginPercent` is `null` when net sales (or item/category revenue) is `0`.
  - `sharePercent` is `null` when total net revenue is `0`.
  - `changePercent` is `null` when the previous month value is `0`.
  - `averageBill` is `"0.00"` when `billCount` is `0`.
- **Dates & timezone:** All business dates (`from`, `to`, `asOfDate`, `lastSaleDate`, `lastPaymentDate`) are `YYYY-MM-DD` strings in `Asia/Colombo`. Ranges (`from`..`to`) are **inclusive** on both ends.
- **Accounting rules (per `docs/phase-2-reports.md`):**
  - Completed sales only (`status = 'completed'`); voided sales are excluded everywhere.
  - COGS uses `sale_items.unit_cost_price` (snapshot), rounded once on the aggregate, minus returned COGS from the original sale line snapshot.
  - Refunds belong to the return date's period.
- **Privacy (non-negotiable):** No customer names, customer IDs, customer phone numbers, patient names, or doctor names may appear in any `/internal/reports/*` payload.

```ts
export type MoneyString = string;    // e.g. "1828500.00" (2 decimals, LKR)
export type QuantityString = string; // e.g. "1200.00"
export type PercentString = string;  // e.g. "23.31" (2 decimals)
export type IsoDate = string;        // "YYYY-MM-DD" (Asia/Colombo)
export type YearMonth = string;      // "YYYY-MM"

export interface ReportPeriod {
  from: IsoDate; // inclusive
  to: IsoDate;   // inclusive
}
```

---

## 2. Report Endpoint Contracts

All endpoints are mounted under `/internal/reports` on the Node API (`apps/api`), reachable only on the internal Docker network, with no CORS, and authenticated via a constant-time `AGENT_SERVICE_TOKEN` check.

### 2.1 Sales Summary

- **Endpoint:** `GET /internal/reports/summary?from=YYYY-MM-DD&to=YYYY-MM-DD`
- **Agent tool:** `get_sales_summary(period)`

```ts
export interface SalesSummaryReport {
  period: ReportPeriod;
  grossSales: MoneyString;          // SUM(sales.total_amount) for completed sales
  returns: MoneyString;             // SUM(sales_returns.refund_amount) in period
  netSales: MoneyString;            // grossSales - returns
  cogs: MoneyString;                // net COGS (aggregate rounded once, less returned COGS)
  grossProfit: MoneyString;         // netSales - cogs
  marginPercent: PercentString | null; // null when netSales == 0
  billCount: number;                // integer >= 0 (completed bills)
  averageBill: MoneyString;         // "0.00" when billCount == 0
  taxCollected: MoneyString;        // "0.00" when tax_rate == 0
}
```

Example:
```json
{
  "period": { "from": "2026-10-01", "to": "2026-10-31" },
  "grossSales": "1850000.00",
  "returns": "21500.00",
  "netSales": "1828500.00",
  "cogs": "1402300.45",
  "grossProfit": "426199.55",
  "marginPercent": "23.31",
  "billCount": 2210,
  "averageBill": "827.38",
  "taxCollected": "0.00"
}
```

---

### 2.2 Top Products

- **Endpoint:** `GET /internal/reports/top-products?from=YYYY-MM-DD&to=YYYY-MM-DD&by=quantity|profit&limit=10`
- **Agent tool:** `get_top_products(period, by, limit)`
- **Validation:** `by` in `["quantity", "profit"]`; `limit` integer in `[1, 50]` (default `10`).

```ts
export interface TopProductItem {
  productId: string;
  productName: string;              // may contain Sinhala / Tamil UTF-8
  category: string;
  quantitySold: QuantityString;     // >= 0
  revenue: MoneyString;             // >= 0
  cogs: MoneyString;                // >= 0
  grossProfit: MoneyString;
  marginPercent: PercentString | null;
}

export interface TopProductsReport {
  period: ReportPeriod;
  by: "quantity" | "profit";
  limit: number;
  items: TopProductItem[];
}
```

---

### 2.3 Slow Movers & Dead Stock

- **Endpoint:** `GET /internal/reports/slow-movers?days=90&asOf=YYYY-MM-DD`
- **Agent tool:** `get_slow_movers(days)`
- **Validation:** `days` integer in `[1, 365]` (default `90`). `asOf` defaults to today in `Asia/Colombo` (or `period.to` when generating a historical monthly report).
- **Definition:** Products with `SUM(batches.current_quantity) > 0` and no completed sale in the last `days` days (including products never sold).

```ts
export interface SlowMoverItem {
  productId: string;
  productName: string;
  category: string;
  currentQuantity: QuantityString;  // > 0
  valueAtCost: MoneyString;         // >= 0
  lastSaleDate: IsoDate | null;     // null if never sold
  daysSinceLastSale: number | null; // null if never sold, integer >= 0 otherwise
}

export interface SlowMoversReport {
  asOfDate: IsoDate;
  daysThreshold: number;
  totalValueAtCost: MoneyString;
  itemCount: number;
  items: SlowMoverItem[];
}
```

---

### 2.4 Inventory Risk (Expiry & Low Stock)

- **Endpoint:** `GET /internal/reports/inventory-risk?asOf=YYYY-MM-DD`
- **Agent tool:** `get_expiry_risk()`
- **Window definitions (cumulative, non-expired):**
  - `expiredStock`: `batches.expiry_date <= asOfDate` and `current_quantity > 0`.
  - `expiringIn30Days`: `asOfDate < expiry_date <= asOfDate + 30 days` and `current_quantity > 0`.
  - `expiringIn60Days`: `asOfDate < expiry_date <= asOfDate + 60 days` and `current_quantity > 0`.
  - `expiringIn90Days`: `asOfDate < expiry_date <= asOfDate + 90 days` and `current_quantity > 0`.
  - `lowStockValue` / `lowStockProductCount`: products where total non-expired stock is at or below `products.reorder_level`.

```ts
export interface ExpiryBucket {
  valueAtCost: MoneyString;         // >= 0
  batchCount: number;               // integer >= 0
}

export interface InventoryRiskReport {
  asOfDate: IsoDate;
  expiringIn30Days: ExpiryBucket;
  expiringIn60Days: ExpiryBucket;
  expiringIn90Days: ExpiryBucket;
  expiredStock: ExpiryBucket;
  lowStockValue: MoneyString;       // >= 0
  lowStockProductCount: number;     // integer >= 0
}
```

---

### 2.5 Category Breakdown

- **Endpoint:** `GET /internal/reports/categories?from=YYYY-MM-DD&to=YYYY-MM-DD`
- **Agent tool:** `get_category_breakdown(period)`

```ts
export interface CategoryBreakdownItem {
  category: string;
  revenue: MoneyString;             // >= 0
  cogs: MoneyString;                // >= 0
  grossProfit: MoneyString;
  marginPercent: PercentString | null;
  sharePercent: PercentString | null; // % of total net revenue, null if total revenue == 0
  billCount: number;                // integer >= 0
}

export interface CategoryBreakdownReport {
  period: ReportPeriod;
  items: CategoryBreakdownItem[];
}
```

---

### 2.6 Customer Credit Outstanding (Aggregated Only — Zero PII)

- **Endpoint:** `GET /internal/reports/credit-outstanding?asOf=YYYY-MM-DD`
- **Agent tool:** `get_credit_outstanding()`
- **Privacy rule:** Even if Phase 2's owner dashboard endpoint includes per-customer rows, `/internal/reports/credit-outstanding` **MUST** strip all per-customer details and return only the aggregated totals and ageing buckets below.
- **Ageing buckets (non-overlapping):** `"0-30"`, `"31-60"`, `"61-90"`, `"90+"` (days overdue/outstanding as of `asOfDate`).

```ts
export type AgeingBucketLabel = "0-30" | "31-60" | "61-90" | "90+";

export interface CreditAgeingBucket {
  bucket: AgeingBucketLabel;
  amount: MoneyString;              // >= 0
  customerCount: number;            // integer >= 0
}

export interface CreditOutstandingReport {
  asOfDate: IsoDate;
  totalOutstanding: MoneyString;    // >= 0, equals sum of ageingBuckets.amount
  customerCount: number;            // integer >= 0
  ageingBuckets: CreditAgeingBucket[];
}
```

---

### 2.7 Supplier Dues

- **Endpoint:** `GET /internal/reports/supplier-dues?asOf=YYYY-MM-DD`
- **Agent tool:** `get_supplier_dues()`
- **Note:** Supplier company names are business entities (not customer/patient PII) and are included per spec §6 and §7.

```ts
export interface SupplierDueItem {
  supplierId: string;
  supplierName: string;
  outstandingBalance: MoneyString;  // >= 0
  lastPaymentDate: IsoDate | null;  // null if no payment recorded
}

export interface SupplierDuesReport {
  asOfDate: IsoDate;
  totalOutstanding: MoneyString;    // >= 0
  supplierCount: number;            // integer >= 0
  suppliers: SupplierDueItem[];
}
```

---

### 2.8 Month-over-Month Comparison

- **Endpoint:** `GET /internal/reports/compare?month=YYYY-MM`
- **Agent tool:** `get_month_comparison(month)`
- **Validation:** `month` in `YYYY-MM`, not in the future (Colombo date), and at most 24 months back.

```ts
export interface MoneyMetricDelta {
  current: MoneyString;
  previous: MoneyString;
  changeAbsolute: MoneyString;
  changePercent: PercentString | null; // null if previous == 0
}

export interface CountMetricDelta {
  current: number;
  previous: number;
  changeAbsolute: number;
  changePercent: PercentString | null; // null if previous == 0
}

export interface MarginMetricDelta {
  current: PercentString | null;
  previous: PercentString | null;
  changePoints: PercentString | null;  // percentage-point difference (current - previous)
}

export interface MonthComparisonReport {
  currentMonth: YearMonth;
  previousMonth: YearMonth;
  netSales: MoneyMetricDelta;
  grossProfit: MoneyMetricDelta;
  marginPercent: MarginMetricDelta;
  billCount: CountMetricDelta;
  averageBill: MoneyMetricDelta;
}
```

---

## 3. Composite `MonthlyReport` Payload (Agent-Assembled)

In Chapter 3, `ReportBuilder` calls the 8 tools above for a Colombo calendar month and assembles one `MonthlyReportData` object passed to the LLM (sanitized), validator, PDF builder, and email renderer:

```ts
export interface MonthlyReportData {
  periodMonth: YearMonth;
  period: ReportPeriod;
  generatedAt: string;              // ISO-8601 timestamp with Asia/Colombo offset
  shopName: string;                 // from settings table
  currency: "LKR";
  isSynthetic: boolean;             // true only for MockReportDataSource / temporary adapter
  salesSummary: SalesSummaryReport;
  monthComparison: MonthComparisonReport;
  topByQuantity: TopProductsReport;
  topByProfit: TopProductsReport;
  slowMovers: SlowMoversReport;
  expiryRisk: InventoryRiskReport;
  categoryBreakdown: CategoryBreakdownReport;
  creditOutstanding: CreditOutstandingReport;
  supplierDues: SupplierDuesReport;
}
```

---

## 4. Chapter 0 Sign-Off Decisions

| Decision | Proposed Default | Owner to Approve | Status |
|---|---|---|---|
| **Report output types (§1–§3)** | Types above (camelCase JSON, 2-decimal strings, `null` on divide-by-zero, aggregated-only credit) | Teammate A & Ilham | Pending |
| **Phase 3 migration number** | `1700000000012_phase3_report_logs.sql` (next after `1700000000011_step8b_backend_gaps.sql`) | Ilham | Pending |
| **Email provider & sending domain** | Resend (`EMAIL_PROVIDER_KEY`, `EMAIL_FROM=reports@<shop-domain>`) with SPF, DKIM, DMARC | Ilham | Pending |
| **Service-token auth** | `X-Agent-Service-Token` header compared with `crypto.timingSafeEqual`; `/internal/*` has no CORS and is bound to internal Docker network | Ilham | Pending |
| **Recipient send mode** | Separate individual emails per recipient (hides partner addresses, cleaner per-recipient delivery tracking, avoids reply-all leaks) | Ilham | Pending |
| **Temporary Phase 2 adapter** | Phase 3 adds a feature-flagged contract adapter in Chapter 3; Teammate A (or Teammate B on merge) swaps handlers to `apps/api/src/services/reports/*` once Phase 2 merges | Teammate A | Pending |
