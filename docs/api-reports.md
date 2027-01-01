# Reports API (Phase 2)

Read-only sales, stock and money-owed reports for the owner and pharmacist, a CSV export for each, and the `/dashboard` page that uses them.

- Routes: `apps/api/src/routes/report.routes.ts`
- Services (also imported by Phase 3): `apps/api/src/services/reports/`
- Dashboard: `apps/web/src/pages/DashboardPage.tsx`, `apps/web/src/components/dashboard/`
- Tests: `apps/api/test/reports_*.test.ts`, `apps/web/src/test/dashboard.test.tsx`
- Benchmark: `apps/api/scripts/bench-reports.ts`
- Internal endpoint for the Phase 3 agent: `apps/api/src/routes/internal-report.routes.ts` (section 8)

---

## 1. Common rules

| Rule | Detail |
| --- | --- |
| Base path | `/api/v1/reports` |
| Access | Owner and pharmacist. Cashier gets `403` on every report and every export. Uses the existing `authenticate` + `requireRoles('owner', 'pharmacist')` middleware. |
| Dates | `from` and `to` are `YYYY-MM-DD` Colombo business dates, both inclusive. They must be real calendar dates, `from ≤ to`, and the range must be shorter than 24 months (`to` before `from` + 24 months). |
| Day boundary | A sale belongs to the Colombo date of `sales.created_at` (`Asia/Colombo`, UTC+05:30). A sale at 00:30 Colombo time counts on that date, not the previous UTC date. |
| Money | Strings with 2 decimals, e.g. `"2395459.79"`. Percentages are strings with 2 decimals; quantities are strings with 2 decimals. |
| Null | `marginPercent`, `averageBill` and `changePercent` are `null` when the divisor is zero. |
| As-of-now reports | `slow-movers`, `inventory-risk`, `stock-valuation`, `credit-outstanding` and `supplier-dues` use current stock and balances. They return `asOf` (today in Colombo) and ignore `from`/`to` if sent. |
| Privacy | Reports never include customer phone numbers or Rx patient and doctor names. Customer names appear only in `credit-outstanding`. |
| Read-only | Services only run `SELECT`s, with parameterized SQL. |

**Errors**

| Status | Body | When |
| --- | --- | --- |
| `400` | `{ "error": "VALIDATION_ERROR", "message": "...", "issues": ["to: range must be shorter than 24 months"] }` | Bad or missing parameter |
| `401` | standard auth error | No or expired access token |
| `403` | standard RBAC error | Cashier |
| `500` | `{ "error": "INTERNAL_ERROR", "message": "Failed to build the <name> report" }` | Unexpected error. The server logs only the report name and error message, never parameters or rows. |

`GET /api/v1/reports` returns `{ "status": "ok", "reports": [...], "exports": [...] }`.

---

## 2. Endpoints

| Path | Parameters | Kind |
| --- | --- | --- |
| `/summary` | `from`, `to` | period |
| `/sales-trend` | `from`, `to`, `granularity=day\|week\|month` (default `day`) | period |
| `/top-products` | `from`, `to`, `by=quantity\|profit` (default `quantity`), `limit` 1–100 (default 10) | period |
| `/categories` | `from`, `to` | period |
| `/slow-movers` | `days` 1–365 (default 90) | as of now |
| `/inventory-risk` | none | as of now |
| `/stock-valuation` | none | as of now |
| `/credit-outstanding` | none | as of now |
| `/supplier-dues` | none | as of now |
| `/supplier-invoices-due` | none | as of now (Step 8c) |
| `/compare` | `month=YYYY-MM` (2000-01 or later) | month |
| `/<name>/export.csv` | same as `/<name>` | CSV of the same data |

Examples below come from the 6-month development seed (`docs/dev-sales-history-seed.md`). Lists are cut to one item. The Step 8c fields in these examples (`taxRefunded`, `netTaxCollected`, `overdueAmount`, `dueIn7DaysAmount`, `awaitingSupplierReturn`, `awaitingSupplierCredit`, `expiryReturnWindow` and the whole of section 2.11) are illustrative values, not regenerated from the seed.

### 2.1 `GET /summary`

`GET /api/v1/reports/summary?from=2026-11-01&to=2026-11-30`

```json
{
  "period": { "from": "2026-11-01", "to": "2026-11-30" },
  "grossSales": "2402381.18",
  "returns": "6921.39",
  "netSales": "2395459.79",
  "cogs": "1701950.09",
  "cogsBeforeReturns": "1705021.93",
  "returnedCogs": "3071.84",
  "grossProfit": "693509.70",
  "marginPercent": "28.95",
  "billCount": 4495,
  "averageBill": "532.92",
  "taxCollected": "0.00",
  "taxRefunded": "0.00",
  "netTaxCollected": "0.00"
}
```

Step 8c added `taxRefunded`, the VAT refunded on returns in the period (by return date), and `netTaxCollected` = `taxCollected − taxRefunded`. See section 4.6.

### 2.2 `GET /sales-trend`

The same figures as the summary for each bucket. Every bucket in the range is present, including days with no sales (zeros). Weeks are ISO weeks (Monday to Sunday). The first and last buckets are clipped to the range, so `periodStart`/`periodEnd` can be shorter than a full week or month.

`GET /api/v1/reports/sales-trend?from=2026-11-01&to=2026-11-14&granularity=week`

```json
{
  "period": { "from": "2026-11-01", "to": "2026-11-14" },
  "granularity": "week",
  "points": [
    {
      "periodStart": "2026-11-01", "periodEnd": "2026-11-01",
      "grossSales": "52815.54", "returns": "1010.50", "netSales": "51805.04",
      "cogs": "36172.90", "grossProfit": "15632.14", "marginPercent": "30.17",
      "billCount": 107, "taxCollected": "0.00"
    }
  ]
}
```

### 2.3 `GET /top-products`

Products ranked by net quantity (`by=quantity`) or gross profit (`by=profit`). Each product has the same fields as the product performance report.

`GET /api/v1/reports/top-products?from=2026-11-01&to=2026-11-30&by=profit&limit=2`

```json
{
  "period": { "from": "2026-11-01", "to": "2026-11-30" },
  "by": "profit",
  "limit": 2,
  "products": [
    {
      "productId": "82ab9745-838a-491d-ae55-a0cf4ba97a81",
      "name": "Glucophage 500mg", "genericName": "Metformin Hydrochloride", "category": "Antidiabetic",
      "quantitySold": "16154.00", "quantityReturned": "38.00", "netQuantity": "16116.00",
      "grossSales": "136458.80", "returns": "323.00", "netSales": "136135.80",
      "cogsBeforeReturns": "84776.35", "returnedCogs": "200.52", "cogs": "84575.83",
      "grossProfit": "51559.97", "marginPercent": "37.87", "billCount": 361
    }
  ]
}
```

### 2.4 `GET /categories`

Per category, sorted by net sales. Products without a category are grouped as `Uncategorised`. `totals` equals the summary for the same period to the cent.

```json
{
  "period": { "from": "2026-11-01", "to": "2026-11-30" },
  "categories": [
    {
      "category": "Antidiabetic", "productCount": 4,
      "grossSales": "538395.31", "returns": "961.60", "netSales": "537433.71",
      "cogs": "401992.93", "grossProfit": "135440.78", "marginPercent": "25.20", "sharePercent": "22.44"
    }
  ],
  "totals": {
    "grossSales": "2402381.18", "returns": "6921.39", "netSales": "2395459.79",
    "cogsBeforeReturns": "1705021.93", "returnedCogs": "3071.84", "cogs": "1701950.09",
    "grossProfit": "693509.70", "marginPercent": "28.95"
  }
}
```

### 2.5 `GET /slow-movers`

Active products with sellable stock on hand (`docs/business-rules.md`, part H) that are not selling:

- `dead`: no sale in the last `days` days.
- `slow`: some sales, but more than 180 days of stock cover (`stockCoverDays` = stock on hand ÷ average daily sales over the window).

`GET /api/v1/reports/slow-movers?days=90`

```json
{
  "asOf": "2026-12-05", "days": 90, "slowCoverDays": 180,
  "deadCount": 2, "slowCount": 0, "deadValueAtCost": "10300.00", "slowValueAtCost": "0.00",
  "products": [
    {
      "productId": "a014ff20-90ea-4169-b1da-e36131a3901d", "name": "Orlistat 120mg",
      "genericName": "Orlistat", "category": "Gastrointestinal", "status": "dead",
      "stockOnHand": "84.00", "stockValueAtCost": "7400.00", "quantitySoldInWindow": "0.00",
      "stockCoverDays": null, "lastSaleDate": null, "daysSinceLastSale": null
    }
  ]
}
```

### 2.6 `GET /inventory-risk`

Active batches with stock:

- `expiring`: value at cost expiring in 0–30, 31–60 and 61–90 days; `cumulative` adds them up (within 30, 60, 90).
- `expired`: batches past expiry (`expiry_date < today`) still on hand.
- A batch is `expired` from its expiry date itself, so `days0to30` covers 1 to 30 days. The field names are unchanged.
- `lowStock`: active products whose sellable stock is at or below `reorder_level` (same rule as `GET /api/v1/stock/low-stock`).

```json
{
  "asOf": "2026-12-05",
  "expiring": {
    "days0to30": { "batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00" },
    "days31to60": { "batchCount": 2, "quantity": "13.00", "valueAtCost": "640.00" },
    "days61to90": { "batchCount": 2, "quantity": "2671.00", "valueAtCost": "27366.03" }
  },
  "cumulative": {
    "within30": { "batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00" },
    "within60": { "batchCount": 2, "quantity": "13.00", "valueAtCost": "640.00" },
    "within90": { "batchCount": 4, "quantity": "2684.00", "valueAtCost": "28006.03" }
  },
  "expired": { "batchCount": 2, "quantity": "136.00", "valueAtCost": "12165.00" },
  "lowStock": {
    "productCount": 2, "outOfStockCount": 0, "valueAtCost": "3320.00",
    "products": [
      { "productId": "f41e7d6c-2146-4734-aa5a-aa595e0b82a3", "name": "Knee Support Brace (M)", "category": "Medical Devices",
        "stockOnHand": "2.00", "reorderLevel": "5.00", "valueAtCost": "2900.00" }
    ]
  },
  "expiringBatches": [
    { "batchId": "a8d0529b-ea6d-494a-aa4f-32996fa81c6b", "batchNo": "B-AMX250-EXP30", "productId": "d411ef1f-fa7a-4011-bbc2-dd91533fbd2a",
      "productName": "Amoxicillin 250mg DT", "category": "Antibiotics", "expiryDate": "2027-01-06",
      "daysToExpiry": 32, "quantity": "10.00", "valueAtCost": "100.00" }
  ],
  "expiredBatches": [
    { "batchId": "ed00959e-184b-405b-9359-6e4b5377d00a", "batchNo": "SH-HYD-260605-1", "productId": "b2b57aba-7226-4c76-862b-5bc713d25e50",
      "productName": "Hydrocortisone Cream 1% 15g", "category": "Dermatology", "expiryDate": "2026-09-13",
      "daysToExpiry": -83, "quantity": "86.00", "valueAtCost": "12040.00" }
  ]
}
```

### 2.7 `GET /stock-valuation`

Current stock at cost and at MRP by category, covering all active batches with stock. Expired stock is included in the totals and also shown on its own in `expiredValueAtCost`.

```json
{
  "asOf": "2026-12-05",
  "categories": [
    { "category": "Antidiabetic", "productCount": 4, "batchCount": 7, "quantity": "37441.00",
      "valueAtCost": "239053.66", "valueAtMrp": "338878.50", "expiredValueAtCost": "0.00" }
  ],
  "totals": { "productCount": 49, "batchCount": 100, "quantity": "145664.00",
    "valueAtCost": "1320845.54", "valueAtMrp": "1914534.00", "expiredValueAtCost": "12165.00" },
  "awaitingSupplierReturn": { "itemCount": 2, "quantity": "20.00", "valueAtCost": "60.00" },
  "awaitingSupplierCredit": { "itemCount": 1, "quantity": "5.00", "valueAtCost": "15.00" },
  "expiryReturnWindow": { "batchCount": 3, "urgentCount": 1, "valueAtCost": "150.00" }
}
```

`awaitingSupplierReturn` (Step 8c) covers late customer returns waiting to go back to the supplier (`pending_supplier_returns` with status `pending`), valued at their batch cost. It is **not** included in `totals` or the category rows, because those units are not in sellable stock. The CSV has an extra row after the total, "Awaiting supplier return (not in stock)".

`awaitingSupplierCredit` (Step 8c fix pass) covers items already sent to the supplier whose credit the supplier has not yet confirmed (status `sent_to_supplier`), also at batch cost and also outside `totals`. The supplier balance does not change until the credit is recorded. It does not include returns made from stock that await a credit; those are on the Suppliers page (`awaitingCredit`). The CSV ends with the row "Sent to supplier - credit not confirmed (not in stock)".

`expiryReturnWindow` (Step 8d) counts the batches the supplier still takes back: return window plus urgent, with `urgentCount` on its own. These units **are** in stock and in `totals`. It is not in the CSV or in the monthly internal report. Rules: `docs/business-rules.md`, part G.

### 2.8 `GET /credit-outstanding`

Customers who owe money or hold store credit, sorted by balance. Ageing buckets are `0_30`, `31_60`, `61_90` and `over_90` days (see section 4.5). No phone numbers.

```json
{
  "asOf": "2026-12-05",
  "customers": [
    {
      "customerId": "8c90ba6b-e82f-4b8e-97b6-7e78f6ce415c", "name": "Upul Samarasinghe",
      "creditLimit": "30000.00", "balance": "29894.52", "overLimit": false,
      "ageing": { "0_30": "3377.50", "31_60": "3328.20", "61_90": "3913.00", "over_90": "19275.82" },
      "unappliedCredit": "0.00", "oldestUnpaidDate": "2026-06-08", "daysOutstanding": 180,
      "lastPaymentDate": "2026-09-26", "lastPaymentAmount": "500.00"
    }
  ],
  "totals": {
    "customerCount": 21, "overLimitCount": 0, "balance": "107483.37",
    "ageing": { "0_30": "52689.62", "31_60": "7543.89", "61_90": "13378.04", "over_90": "33871.82" },
    "unappliedCredit": "0.00"
  }
}
```

### 2.9 `GET /supplier-dues`

What the pharmacy owes each supplier, with the same ageing, the last payment and the last received purchase.

Step 8c added two fields to each supplier and to `totals`, both computed from the open invoices in section 2.11:
- `overdueAmount`: open amounts past their due date.
- `dueIn7DaysAmount`: open amounts due from today up to 7 days from now.

The CSV has matching `Overdue` and `Due in 7 Days` columns.

```json
{
  "asOf": "2026-12-05",
  "suppliers": [
    {
      "supplierId": "cf9116d9-e71f-4d01-9f9b-ca4bda00de38", "name": "Island Ethical Pharma Traders",
      "outstandingBalance": "720999.61", "overdueAmount": "180053.38", "dueIn7DaysAmount": "0.00",
      "ageing": { "0_30": "540946.23", "31_60": "180053.38", "61_90": "0.00", "over_90": "0.00" },
      "unappliedCredit": "0.00", "oldestUnpaidDate": "2026-10-28", "daysOutstanding": 38,
      "lastPaymentDate": "2026-11-25", "lastPaymentAmount": "342883.93",
      "daysSinceLastPayment": 10, "lastPurchaseDate": "2026-12-03"
    }
  ],
  "totals": {
    "supplierCount": 4, "outstandingBalance": "2128604.42", "overdueAmount": "387745.62", "dueIn7DaysAmount": "0.00",
    "ageing": { "0_30": "1740858.80", "31_60": "387745.62", "61_90": "0.00", "over_90": "0.00" },
    "unappliedCredit": "0.00"
  }
}
```

### 2.11 `GET /supplier-invoices-due` (Step 8c)

`GET /api/v1/reports/supplier-invoices-due` (owner and pharmacist) lists every open supplier invoice with its due date. `GET /api/v1/suppliers/:id/dues` returns the same rows for one supplier.

- **Due date:** `purchases.due_date`, which is the purchase date + the supplier's `credit_days` unless the owner set it on the GRN.
- **Allocation:** payments, returns and voids are applied **FIFO** with the same allocation as ageing (section 4.5), so `Σ outstanding − unappliedCredit` = the supplier's balance.
- **Opening balance:** a supplier opening balance with no ledger row appears as one invoice, `invoiceNo: "Opening balance"`, dated on the supplier's creation date and due `credit_days` later.
- **Status:** with `daysToDue` = due date − `asOf` in Colombo days:

  | `status` | When |
  | --- | --- |
  | `overdue` | `daysToDue < 0` (`daysOverdue = −daysToDue`) |
  | `due_soon` | `0 ≤ daysToDue ≤ 7` |
  | `not_due` | otherwise |

```json
{
  "asOf": "2026-12-10",
  "dueSoonDays": 7,
  "invoices": [
    {
      "supplierId": "cf9116d9-e71f-4d01-9f9b-ca4bda00de38", "supplierName": "Island Ethical Pharma Traders",
      "purchaseId": "0d4c5a1e-3c41-4b8a-9a3c-7f0c2f1d9e11", "invoiceNo": "IET-2026-1104",
      "invoiceDate": "2026-11-04", "dueDate": "2026-12-04",
      "invoiceAmount": "180053.38", "allocated": "0.00", "outstanding": "180053.38",
      "daysToDue": -6, "daysOverdue": 6, "status": "overdue"
    }
  ],
  "suppliers": [
    {
      "supplierId": "cf9116d9-e71f-4d01-9f9b-ca4bda00de38", "supplierName": "Island Ethical Pharma Traders",
      "creditDays": 30, "creditLimit": "1000000.00", "outstandingBalance": "720999.61", "openInvoiceCount": 3,
      "overdueAmount": "180053.38", "dueIn7DaysAmount": "0.00", "notDueAmount": "540946.23", "unappliedCredit": "0.00"
    }
  ],
  "totals": { "supplierCount": 4, "openInvoiceCount": 9, "outstanding": "2128604.42", "overdueAmount": "387745.62", "dueIn7DaysAmount": "0.00", "notDueAmount": "1740858.80" }
}
```

The CSV export has one row per open invoice. Like every report export, it writes the `REPORT_EXPORTED` audit before the file is sent.

### 2.10 `GET /compare`

A calendar month against the month before, both as whole months. `isCurrentMonth` is `true` when `month` is the current Colombo month, which is still in progress. Each money metric has `current`, `previous`, `change` and `changePercent`. `changePercent` is `null` when the previous value is zero. For `marginPercent`, `change` is in percentage points and `changePercent` is always `null`. The full summaries are included as `current` and `previous`.

`GET /api/v1/reports/compare?month=2026-11`

```json
{
  "month": "2026-11", "previousMonth": "2026-10",
  "period": { "from": "2026-11-01", "to": "2026-11-30" },
  "previousPeriod": { "from": "2026-10-01", "to": "2026-10-31" },
  "isCurrentMonth": false,
  "netSales": { "current": "2395459.79", "previous": "2378146.85", "change": "17312.94", "changePercent": "0.73" },
  "grossProfit": { "current": "693509.70", "previous": "694278.67", "change": "-768.97", "changePercent": "-0.11" },
  "billCount": { "current": 4495, "previous": 4603, "change": -108, "changePercent": "-2.35" },
  "averageBill": { "current": "532.92", "previous": "516.65", "change": "16.27", "changePercent": "3.15" },
  "marginPercent": { "current": "28.95", "previous": "29.19", "change": "-0.24", "changePercent": null },
  "grossSales": { "...": "..." }, "returns": { "...": "..." }, "cogs": { "...": "..." }, "taxCollected": { "...": "..." },
  "current": { "...": "SalesSummary for 2026-11" },
  "previous": { "...": "SalesSummary for 2026-10" }
}
```

---

## 3. CSV exports

`GET /api/v1/reports/<name>/export.csv` takes the same parameters as the JSON report and returns the same data as rows.

- **Encoding:** UTF-8 with a byte-order mark and CRLF line endings, so Excel shows Sinhala and Tamil names correctly.
- **Formula injection:** text cells starting with `=`, `+`, `-` or `@` are prefixed with `'`. Plain numbers such as `-87.00` are left as numbers (`generateCsv(..., { keepPlainNumbers: true })`), so negative amounts stay numeric in Excel.
- **File name:** `report-<name>-<from>_to_<to>.csv` for period reports, `report-compare-<month>.csv`, or `report-<name>-as-of-<date>.csv`.
- **Totals:** `categories`, `stock-valuation`, `credit-outstanding` and `supplier-dues` end with a `Total` row. Ageing becomes four columns. `stock-valuation` also adds two rows after the total: "Awaiting supplier return (not in stock)" and "Sent to supplier - credit not confirmed (not in stock)".
- **Headers:** `Content-Type: text/csv; charset=utf-8`, `Content-Disposition: attachment`, `Cache-Control: no-store`.
- **Audit:** every successful export writes `REPORT_EXPORTED` before the file is sent: `entity: 'report'`, `entity_id: <name>`, the user, IP address, and `after_state = { report, params, rowCount, format: 'csv' }`. If the audit write fails, the export fails. Rejected (`400`) and forbidden (`403`) exports write nothing.

---

## 4. Definitions

### 4.1 Sales and returns

- Only `completed` sales count. Voided sales are excluded from every report.
- **Gross sales** = Σ(`subtotal − discount_amount`) of completed sales: after item and bill discounts, excluding tax.
- **Returns** = Σ `sales_return_items.line_total` (after the bill discount share, excluding tax), counted on the **return's** business date, even when the sale was in an earlier period.
- **Net sales** = gross sales − returns.
- **Tax collected** = Σ `tax_amount` of completed sales, reported separately and never part of revenue.
- **Tax-inclusive bills (Step 8c):** when `sales.tax_inclusive` is true, the VAT is inside `subtotal`, so `tax_amount` is subtracted from gross sales. The same applies in the trend, product and category reports. Revenue excludes tax in both modes.

### 4.2 Cost and profit

- **COGS before returns** = `ROUND(Σ quantity × unit_cost_price, 2)` over completed sale lines. It uses the cost snapshot stored on each sale line and is rounded once on the aggregate, never per line. Example: a box of 30 bought for 1000.00 (33.3333… per unit), 7 units sold → COGS 233.33.
- **Returned COGS** = the same calculation over returned lines with `is_restocked = true`. Damaged returns keep their cost in COGS.
- **COGS** = COGS before returns − returned COGS. **Gross profit** = net sales − COGS. **Margin %** = gross profit ÷ net sales × 100.

### 4.3 Bill discounts per product

A bill-level discount is shared across the bill's lines exactly as the returns route does it: proportional to each line's total, rounded to 2 decimals, in `sale_items.id` order, with the last line taking the remainder. Product and category sales therefore add up to the summary to the cent.

### 4.4 Reconciliation

Product COGS is shared out from the once-rounded total using largest-remainder rounding, so the totals of product performance, top products and categories equal the summary for the same period to the cent. Category `sharePercent` values are rounded one by one, so they can total 99.99% or 100.01%.

### 4.5 Ageing (customers and suppliers)

- Each sale on credit (customers) or received purchase (suppliers) is a debt dated on its own business date.
- Repayments are applied **FIFO**, oldest debt first.
- A sale void, a return or a purchase void first reduces the debt of the document it refers to (`sale_void → ref_id`, `sales_return → original_sale_id`, `purchase_void → ref_id`).
- An overpayment is kept as `unappliedCredit` (store credit or advance paid).
- A balance the ledger does not explain, such as a supplier opening balance entered with no ledger row, is treated as debt dated on the account's creation date and is paid off first.
- For every account, Σ ageing − `unappliedCredit` = current balance. The tests check this.
- Buckets count days from the debt date to `asOf`: 0–30, 31–60, 61–90, over 90.

### 4.6 VAT on returns (Step 8c)

- `sales_return_items.line_total` stays **tax-exclusive**, so "Returns" above is unchanged.
- The VAT refunded with each return line is stored in `sales_return_items.tax_amount`, and the customer gets `line_total + tax_amount` back.
- **Tax refunded** = Σ `sales_return_items.tax_amount` on the return's business date. **Net tax collected** = tax collected − tax refunded.
- Late returns (after the return window) are refunded in full but not restocked. Their cost stays in COGS, as for damaged returns (`is_restocked = false`).

---

## 5. Service functions (Phase 3 contract)

Phase 3 imports these from `apps/api/src/services/reports/index.ts`. Signatures and result shapes are stable: fields may be added, never renamed or removed. Every function takes an optional last argument `db` (pool or transaction client, default: the shared pool) and throws `ReportParamsError` (with `issues: string[]`) on invalid input. Types are exported from the same module.

| Function | Returns |
| --- | --- |
| `getSalesSummary(period)` | `SalesSummary` |
| `getSalesTrend(period, granularity)` | `SalesTrend` |
| `getProductPerformance(period)` | `ProductPerformanceReport` (every product with sales or returns) |
| `getTopProducts(period, { by?, limit? })` | `TopProductsReport` |
| `getCategoryBreakdown(period)` | `CategoryReport` |
| `getSlowMovers({ days?, today? })` | `SlowMoversReport` |
| `getInventoryRisk({ today? })` | `InventoryRiskReport` |
| `getStockValuation({ today? })` | `StockValuationReport` |
| `getCreditOutstanding({ today? })` | `CreditOutstandingReport` |
| `getSupplierDues({ today? })` | `SupplierDuesReport` |
| `getMonthComparison(month)` | `MonthComparison` |

`period` is `{ from, to }` as above. `today` overrides the as-of date and exists for tests.

---

## 6. Dashboard

`/dashboard` in `apps/web` is listed under "Inventory & CRM" for owner and pharmacist. A cashier gets the 403 page in the app, and the API refuses them as well. Widgets:

- **Overview:** today, this month and the selected range. Net sales, gross profit, margin, bills and average bill, each compared with the previous day, the same days of last month, or the same number of days just before the range.
- **Sales and profit trend:** by day, week or month, with a table view.
- **Month comparison**, with a month picker.
- **Products:** top 10 by quantity and by profit, and slow movers.
- **Inventory risk.**
- **Money owed:** customer credit and supplier dues with ageing.

Every widget has loading, empty and error (retry) states. Every table has a CSV button. CSV downloads use `fetch` and save the response as a blob, so the BOM is kept. Money is shown as `Rs. 1,234.50` and dates as Colombo business dates (`7 Dec 2026`).

---

## 7. Performance

**Target (spec §9.7):** every report under 1 second on 6 months of generated history, about 60,000 sale lines.

### 7.1 How it was measured

```powershell
# a separate database seeded with the default 165 bills/day
$env:ALLOW_DEV_SEED = 'yes'
npm run db:seed:sales-history -- --end=2026-12-04
# timings, plus EXPLAIN (ANALYZE, BUFFERS) for every query each report runs
npm --workspace=apps/api run bench:reports -- --runs=11 --explain --out=explain.txt
```

- `DATABASE_URL` picks the database. The script runs as `pharmacy_app`, makes 1 warm-up call and then the timed calls, and reports the time of each service call (what the route spends, without HTTP).
- `--explain` records the SQL each service runs (through the `db` argument) and runs `EXPLAIN (ANALYZE, BUFFERS)` on it inside a `READ ONLY` transaction that is rolled back.
- **Setup:** Windows laptop, PostgreSQL 16 in Docker with default settings (`shared_buffers` 128 MB, `work_mem` 4 MB), after `ANALYZE`.

### 7.2 Results on the 28k-bill seed

Database `pharmacy_dev`: 28,185 bills (433 voided), 59,625 sale lines, 327 returns, 49 products, 288 batches, 2026-06-05 to 2026-12-04. 11 runs per report. "Whole history" means `from`/`to` covers all 6 months, the largest range this data allows.

| Report | Range | Median | Max |
| --- | --- | --- | --- |
| summary | 1 day | 4 ms | 5 ms |
| summary | 30 days | 17 ms | 18 ms |
| sales-trend (day) | 30 days | 26 ms | 68 ms |
| top-products (profit) | 30 days | 30 ms | 33 ms |
| summary | whole history | 73 ms | 87 ms |
| sales-trend (day / week / month) | whole history | 121–125 ms | 136 ms |
| product performance | whole history | 195 ms | 227 ms |
| top-products (quantity) | whole history | 192 ms | 231 ms |
| top-products (profit) | whole history | 186 ms | 276 ms |
| categories | whole history | 195 ms | 224 ms |
| slow-movers (90 days) | as of now | 39 ms | 69 ms |
| inventory-risk | as of now | 6 ms | 7 ms |
| stock-valuation | as of now | 4 ms | 6 ms |
| credit-outstanding | as of now | 16 ms | 19 ms |
| supplier-dues | as of now | 6 ms | 6 ms |
| compare (2026-11) | 2 months | 35 ms | 51 ms |

Every report is under 1 second. Over HTTP on the same machine (default ranges, smaller 140 bills/day seed), all 10 endpoints answered in 22–129 ms.

### 7.3 Stress check: 24 months of history

The API accepts ranges up to 24 months, so I also seeded `pharmacy_dev24`: 117,740 bills (1,827 voided), 250,821 sale lines, 1,257 returns and 1,131 batches, from 2024-12-05 to 2026-12-04. That is four times the target data. 7 runs per report.

| Report | Range | Median | Max |
| --- | --- | --- | --- |
| summary | 1 day / 30 days | 21 / 27 ms | 28 ms |
| sales-trend (day) | 30 days | 35 ms | 37 ms |
| top-products (profit) | 30 days | 43 ms | 46 ms |
| summary | 24 months | 169 ms | 192 ms |
| sales-trend (day / week / month) | 24 months | 307–318 ms | 397 ms |
| product performance | 24 months | 667 ms | 708 ms |
| top-products (quantity / profit) | 24 months | 670 / 843 ms | 883 ms |
| categories | 24 months | 778 ms | 940 ms |
| slow-movers (90 days) | as of now | 231 ms | 283 ms |
| inventory-risk / stock-valuation | as of now | 7 / 13 ms | 15 ms |
| credit-outstanding / supplier-dues | as of now | 46 / 10 ms | 52 ms |
| compare (2026-11) | 2 months | 55 ms | 63 ms |

Every report is under 1 second here too. Products and categories over a full 24-month range are the closest to the limit.

### 7.4 What the benchmark found and fixed

Two queries got slower as total history grew, even when the requested range did not. Both are fixed in this PR, with no setting changes and no migration. A comparison script checked that the old and new SQL return byte-for-byte identical JSON for 1-day, 30-day, 6-month and 24-month ranges (every granularity for the trend) on both databases. All 283 API tests pass.

1. **Sales trend: JIT compilation.**
   - The old query LEFT JOINed three aggregates to a `generate_series` of buckets. The planner assumes a set-returning function gives 1,000 rows, so it estimated 8.8 million rows and a cost of 1.19 million, far above `jit_above_cost` (100,000).
   - PostgreSQL then JIT-compiled the query on every call. On the 24-month data the compilation alone took 880–950 ms. A 30-day trend took about 1 second while the 30-day summary took 27 ms.
   - The new query stacks the buckets and the three aggregates with `UNION ALL` and groups once by bucket. The estimated cost dropped to about 14,000 and JIT no longer runs.

   | Data | Trend range | Before | After |
   | --- | --- | --- | --- |
   | 24 months | 30 days | 1,004 ms | 45 ms |
   | 24 months | 24 months | 1,133 ms | 379 ms |

   On the 6-month data the old cost (about 70,000) stayed under the JIT limit, which is why the first benchmark did not show it.

2. **Products and categories: discount allocation on every line.**
   - Sharing a bill discount across lines needs two window functions sorted by `(sale_id, id)`. The old query ran them on every line in the range, although only bills with a bill discount get a share (7.8% of bills and 8% of lines in the seed).
   - Lines of bills without a bill discount now skip the window functions (their share is zero, exactly as before). Only the discounted bills' lines are sorted.

   | Data | Range | Before | After |
   | --- | --- | --- | --- |
   | 6 months | whole history | 228 ms | 186 ms |
   | 24 months | 24 months | 1,016 ms | 719 ms |

### 7.5 EXPLAIN notes

**Products, top products and categories** (6 months, whole history: about 260 ms under `EXPLAIN ANALYZE`, 195 ms without the instrumentation):

- Lines of undiscounted bills: `Index Scan using idx_sales_created_at` (25,568 sales), then `Index Scan using idx_sale_items_sale_id` (54,021 lines), 79 ms.
- Discounted bills: the same index path (2,184 sales, 4,660 lines), then `Sort` (quicksort, 666 kB) and two `WindowAgg` steps, 59 ms.
- Then one sort of all 58,681 lines by product for `count(DISTINCT sale_id)` (the bill count per product). With the default 4 MB `work_mem` it spills to disk (`external merge`, 3.5 MB).
- Raising `work_mem` to 16 MB saved only 10–15% in testing, so no setting was changed.
- For a 30-day range the same query takes 26 ms.

**Summary and sales trend** (about 90 and 130 ms over the whole history):

- `Index Scan using idx_sales_created_at` on `sales`, then `Index Scan using idx_sale_items_sale_id` for the lines.
- The trend adds a `generate_series` of buckets and one `GROUP BY` per part. For 30 days: 13 and 20 ms.

**Returns** are read with `Seq Scan on sales_returns` / `sales_return_items`. There is no index on `sales_returns(business_date)`, but the table has 327 rows in 7 pages (1,257 rows after two years) and the scan takes under 0.3 ms. At this pharmacy's rate of about 650 returns a year, it would take decades to matter.

**Other reports:**

- Slow movers (44 ms) joins the window's sale lines through `idx_sales_created_at`, with a hash join to `sale_items`.
- Inventory risk and stock valuation use `idx_batches_expiry` / `idx_batches_product_id` and finish in about 1 ms.
- Credit and supplier ageing read the small ledgers (1,869 and 227 rows) in under 4 ms.

### 7.6 Index decision

**No new index and no migration.** Every access path the reports use is already indexed:

- `idx_sales_created_at`
- `idx_sale_items_sale_id`
- `idx_sale_items_product_id`
- `idx_batches_expiry`
- `idx_batches_product_id`
- `idx_customer_ledger_customer`
- `idx_supplier_ledger_supplier`

The remaining sequential scans are tiny tables (returns, ledgers, products). The slow parts were query shape and JIT, not missing indexes, and both are fixed in the services.

If history ever grows far beyond two years, the next step would be to store each line's bill-discount share at sale time, or a nightly per-day, per-product summary table. Neither is needed now.

---

## 8. Internal endpoint for the agent

This section describes the monthly report. A second endpoint under the same path and guards, `GET /api/internal/reports/expiry-alerts` (Step 8d), is described in `docs/phase-3-expiry-alerts-contract.md`.

`GET /api/internal/reports/monthly` gives the Phase 3 agent (`apps/agent`) one month's aggregated figures in a single call. It runs the same service functions as the user routes and returns totals only.

- Route: `apps/api/src/routes/internal-report.routes.ts`
- Guards: `apps/api/src/middleware/internal-auth.ts`
- Tests: `apps/api/test/internal_reports_routes.test.ts`

### 8.1 Access

| Rule | Detail |
| --- | --- |
| Base path | `/api/internal/reports`, mounted outside `/api/v1`. No user-auth or RBAC middleware runs, and a user JWT is never accepted. |
| Token | `Authorization: Bearer <AGENT_SERVICE_TOKEN>`. Both values are hashed to SHA-256 and compared with `crypto.timingSafeEqual`, so neither the token nor its length leaks through timing. The token is read from the environment on every request and is never logged or written to the audit log. |
| Token not set | If `AGENT_SERVICE_TOKEN` is unset, empty or shorter than 32 characters, every request gets `503 INTERNAL_API_DISABLED`. The endpoint is never open. |
| Network | The caller's address (`req.ip`) must be loopback (`127.0.0.0/8`, `::1`) or private (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `fc00::/7`, `fe80::/10`). Anything else gets `403`, even with the right token. `INTERNAL_API_ALLOW_PUBLIC=true` turns this check off (the token is still required). |
| Rate limit | 30 requests a minute per address (`express-rate-limit`, same setup as the login limiter), applied before the token check so guessing the token is throttled. |
| Audit | Each successful call writes `INTERNAL_REPORT_ACCESSED` (entity `report`, entity id `monthly`, `user_id` null, after state `{ report, month, caller: "agent-service" }`, caller IP). If the audit write fails, the request fails (as with CSV exports). Rejected requests write nothing. |
| Caching | `Cache-Control: no-store`. |

**Deployment.** The token is the main control; the network check is a second layer. In Docker Compose the agent calls `http://api:4000` over the Compose network, which is in `172.16.0.0/12`. Set the same `AGENT_SERVICE_TOKEN` for the `api` and `agent` services (`docker-compose.yml` passes it to `api`). Two things to know:

- `req.ip` is the socket address unless `TRUST_PROXY` is set. Behind a reverse proxy, either set `TRUST_PROXY` so `req.ip` is the real client from `X-Forwarded-For`, or (better) do not route `/api/internal/` through the proxy at all. Without `TRUST_PROXY`, every proxied request looks like it comes from the proxy's own private address.
- With Docker port publishing (`4000:4000`), requests from outside the container can arrive with the Docker bridge gateway as their source address, which is private. Do not publish port 4000 to an untrusted network.

### 8.2 Parameters

| Parameter | Detail |
| --- | --- |
| `month` | `YYYY-MM`, 2000-01 or later (same Zod schema as `/compare`). Default: the last full calendar month in Asia/Colombo. The current month is allowed and returns `isCurrentMonth: true`. |

Any other query parameter, a repeated `month`, or a bad month gets `400 VALIDATION_ERROR` with `issues`.

### 8.3 Response

All money is a 2-decimal string in LKR; counts are numbers.

| Field | Source | Notes |
| --- | --- | --- |
| `month`, `previousMonth`, `period`, `previousPeriod`, `isCurrentMonth` | `getMonthComparison` | |
| `sales.current`, `sales.previous` | `getMonthComparison` → `SalesSummary` | Every `SalesSummary` field, including `taxRefunded` and `netTaxCollected` (Step 8c). |
| `sales.change` | `getMonthComparison` | `grossSales`, `returns`, `netSales`, `cogs`, `grossProfit`, `taxCollected`, `billCount`, `averageBill`, `marginPercent`, each `{ current, previous, change, changePercent }`. Margin change is in percentage points. |
| `topProducts.byQuantity`, `topProducts.byProfit` | `getTopProducts` with `by: 'quantity'` / `'profit'`, limit 10 | Per product: `productId`, `name`, `genericName`, `category`, quantities, `grossSales`, `returns`, `netSales`, `cogs`, `grossProfit`, `marginPercent`, `billCount`. |
| `categories` | `getCategoryBreakdown` | Category rows and totals. |
| `inventoryRisk` | `getInventoryRisk` | `asOf`, `expiring`, `cumulative`, `expired` buckets, and `lowStock` counts and value. No batch or product lists. |
| `slowMovers` | `getSlowMovers` (90 days) | `asOf`, `days`, `slowCoverDays`, `deadCount`, `slowCount`, `deadValueAtCost`, `slowValueAtCost`. No product list. |
| `creditOutstanding` | `getCreditOutstanding` | `asOf`, `customerCount`, `overLimitCount`, `balance`, `ageing`, `unappliedCredit`. Totals only. |
| `supplierDues` | `getSupplierDues` | `asOf`, `supplierCount`, `outstandingBalance`, `overdueAmount`, `dueIn7DaysAmount` (Step 8c), `ageing`, `unappliedCredit`. Totals only. |

`inventoryRisk`, `slowMovers`, `creditOutstanding` and `supplierDues` are as of today (`asOf`), not as of the month end, because stock and balances are only stored as current values.

**Privacy.** No customer or supplier rows, IDs, names or phone numbers, and no Rx patient or doctor names. Each section is built from an explicit field list in the route, so a field added to a service later does not reach the agent until someone adds it there. The tests check that a customer the service lists by name and phone does not appear anywhere in the response.

**Errors**

| Status | `error` | When |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Bad `month` or unknown parameter |
| `401` | `UNAUTHORIZED` | Token missing, malformed or wrong (a user JWT included) |
| `403` | `FORBIDDEN` | Caller is not on loopback or a private network |
| `429` | `RATE_LIMIT_EXCEEDED` | Over 30 requests a minute from one address |
| `500` | `INTERNAL_ERROR` | Unexpected error. The server logs only the error message. |
| `503` | `INTERNAL_API_DISABLED` | `AGENT_SERVICE_TOKEN` not set (or under 32 characters) |

Example (development seed, November 2026; lists cut to one item):

```http
GET /api/internal/reports/monthly?month=2026-11
Authorization: Bearer <AGENT_SERVICE_TOKEN>
```

```json
{
  "month": "2026-11",
  "previousMonth": "2026-10",
  "period": { "from": "2026-11-01", "to": "2026-11-30" },
  "previousPeriod": { "from": "2026-10-01", "to": "2026-10-31" },
  "isCurrentMonth": false,
  "currency": "LKR",
  "timezone": "Asia/Colombo",
  "sales": {
    "current": {
      "period": { "from": "2026-11-01", "to": "2026-11-30" },
      "grossSales": "2019343.26", "returns": "5376.45", "netSales": "2013966.81",
      "cogs": "1433652.20", "cogsBeforeReturns": "1436145.61", "returnedCogs": "2493.41",
      "grossProfit": "580314.61", "marginPercent": "28.81", "billCount": 3817,
      "averageBill": "527.63", "taxCollected": "0.00", "taxRefunded": "0.00", "netTaxCollected": "0.00"
    },
    "previous": { "period": { "from": "2026-10-01", "to": "2026-10-31" }, "netSales": "2097678.15", "...": "..." },
    "change": {
      "netSales": { "current": "2013966.81", "previous": "2097678.15", "change": "-83711.34", "changePercent": "-3.99" },
      "billCount": { "current": 3817, "previous": 3949, "change": -132, "changePercent": "-3.34" },
      "marginPercent": { "current": "28.81", "previous": "28.96", "change": "-0.15", "changePercent": null },
      "...": "..."
    }
  },
  "topProducts": {
    "limit": 10,
    "byQuantity": [
      {
        "productId": "fce4aba1-f237-405b-a023-ae90bf602ed3", "name": "Metformin 850mg",
        "genericName": "Metformin Hydrochloride", "category": "Antidiabetic",
        "quantitySold": "15199.00", "quantityReturned": "0.00", "netQuantity": "15199.00",
        "grossSales": "90842.94", "returns": "0.00", "netSales": "90842.94", "cogs": "65340.50",
        "grossProfit": "25502.44", "marginPercent": "28.07", "billCount": 343
      }
    ],
    "byProfit": [ { "name": "Glucophage 500mg", "grossProfit": "43603.68", "...": "..." } ]
  },
  "categories": {
    "categories": [
      { "category": "Antidiabetic", "productCount": 4, "grossSales": "431843.29", "returns": "340.00", "netSales": "431503.29",
        "cogs": "319591.63", "grossProfit": "111911.66", "marginPercent": "25.94", "sharePercent": "21.43" }
    ],
    "totals": { "grossSales": "2019343.26", "returns": "5376.45", "netSales": "2013966.81", "cogs": "1433652.20", "grossProfit": "580314.61", "marginPercent": "28.81" }
  },
  "inventoryRisk": {
    "asOf": "2026-12-09",
    "expiring": {
      "days0to30": { "batchCount": 1, "quantity": "10.00", "valueAtCost": "100.00" },
      "days31to60": { "batchCount": 1, "quantity": "15.00", "valueAtCost": "150.00" },
      "days61to90": { "batchCount": 2, "quantity": "44.00", "valueAtCost": "57563.31" }
    },
    "cumulative": {
      "within30": { "batchCount": 1, "quantity": "10.00", "valueAtCost": "100.00" },
      "within60": { "batchCount": 2, "quantity": "25.00", "valueAtCost": "250.00" },
      "within90": { "batchCount": 4, "quantity": "69.00", "valueAtCost": "57813.31" }
    },
    "expired": { "batchCount": 2, "quantity": "112.00", "valueAtCost": "8805.00" },
    "lowStock": { "productCount": 3, "outOfStockCount": 0, "valueAtCost": "9339.80" }
  },
  "slowMovers": {
    "asOf": "2026-12-09", "days": 90, "slowCoverDays": 180,
    "deadCount": 2, "slowCount": 0, "deadValueAtCost": "10300.00", "slowValueAtCost": "0.00"
  },
  "creditOutstanding": {
    "asOf": "2026-12-09", "customerCount": 20, "overLimitCount": 0, "balance": "87126.22",
    "ageing": { "0_30": "45617.56", "31_60": "4762.79", "61_90": "8263.50", "over_90": "28482.37" }, "unappliedCredit": "0.00"
  },
  "supplierDues": {
    "asOf": "2026-12-09", "supplierCount": 4, "outstandingBalance": "1797422.71",
    "overdueAmount": "548638.40", "dueIn7DaysAmount": "0.00",
    "ageing": { "0_30": "1248784.31", "31_60": "548638.40", "61_90": "0.00", "over_90": "0.00" }, "unappliedCredit": "0.00"
  }
}
```
