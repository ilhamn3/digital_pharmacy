---
title: "Phase 2: Reports and Dashboard"
subtitle: "Digital Pharmacy POS | Spec for Teammate A"
date: "14 November 2026"
---

# 1. Goal

Give the owner and pharmacist trustworthy numbers about sales, profit, stock and money owed, through **report APIs** and a **React dashboard**. Phase 3 (the AI agent) will reuse these same report functions as its data tools, so they must be correct, stable and well tested.

# 2. Prerequisites

- Phase 1 Steps 1 to 4 are merged (done).
- Step 5 (billing) is needed for **real** sales. Until it is merged, develop against the generated sales history seed (see `00-project-summary.md`, section 9).
- Read `00-project-summary.md` first, especially sections 5, 6 and 8.

# 3. In scope

1. Sales and profit reports (day, week, month, custom range)
2. Product performance (top by quantity, top by profit, slow and dead stock)
3. Inventory risk (expiry loss risk, low stock value, stock value at cost)
4. Category breakdown
5. Money owed: customer credit outstanding and supplier dues
6. Month-over-month comparison
7. React dashboard (owner and pharmacist only)
8. CSV export of each report

# 4. Out of scope

- AI insights, PDF report, email, scheduler (Phase 3)
- Any write to sales, stock, purchase, ledger or customer tables
- Billing, returns and day-end close (Phase 1 Steps 5 to 7)
- WhatsApp

# 5. Business definitions (get these exactly right)

All reports use **completed** sales unless stated. Dates are bucketed by **Asia/Colombo** business date, not UTC.

| Term | Definition |
|---|---|
| Gross sales | Sum of `sales.total_amount` for `status = 'completed'` |
| Returns | Sum of `sales_returns.refund_amount` in the same period |
| Net sales | Gross sales minus returns |
| Revenue per line | `sale_items.line_total` |
| COGS | `ROUND(SUM(sale_items.quantity * sale_items.unit_cost_price), 2)` computed on the **aggregate**, never by summing per-line rounded values |
| Returned COGS | Cost of returned items, computed from the original `sale_items` cost snapshot, subtracted from COGS |
| Gross profit | Net sales minus net COGS |
| Margin % | Gross profit divided by net sales, shown to 2 decimals, `null` if net sales is 0 |
| Dead stock | Product with stock on hand and **no sale in N days** (N configurable, default 90) |
| Expiry loss risk | Value at cost of non-expired stock (a batch is expired from its expiry date) expiring within 30, 60 or 90 days |
| Customer outstanding | `customers.credit_balance`, plus ledger history |
| Supplier dues | `suppliers.outstanding_balance`, plus ledger history |

Rules:

- **Voided sales are excluded** everywhere.
- Use `unit_cost_price` from `sale_items` (the snapshot), **never** `batches.cost_price`.
- Tax: if `tax_rate` is set, report revenue **excluding tax** and tax collected separately. Tax defaults to 0 until the client confirms.
- Money values are returned as **strings with 2 decimals** (for example `"1234.50"`), never JS floats. Do calculations in SQL or a decimal library.
- A sale with a discount: revenue is after discounts.

# 6. API contract

Base path: `/api/v1/reports`. Auth required. Roles: **owner, pharmacist**. Cashier gets 403. Common query params: `from` and `to` (YYYY-MM-DD, Colombo dates, inclusive) unless noted.

| Endpoint | Returns |
|---|---|
| `GET /reports/summary` | Gross sales, returns, net sales, COGS, gross profit, margin %, bill count, average bill value, tax collected |
| `GET /reports/sales-trend?granularity=day|week|month` | Time series of net sales, COGS, profit |
| `GET /reports/top-products?by=quantity|profit&limit=10` | Product, quantity, revenue, COGS, profit, margin |
| `GET /reports/slow-movers?days=90` | Products with stock but low or no sales; stock value at cost; days since last sale |
| `GET /reports/categories` | Revenue, profit, share % by category |
| `GET /reports/inventory-risk` | Value at cost expiring in 30/60/90 days, already expired with stock, low-stock value |
| `GET /reports/stock-valuation` | Current stock value at cost and at MRP, by category |
| `GET /reports/credit-outstanding` | Customers with balances, ageing buckets (0-30, 31-60, 60+ days) |
| `GET /reports/supplier-dues` | Suppliers with balances and last payment date |
| `GET /reports/compare?month=YYYY-MM` | That month against the previous month, with absolute and percent change |
| `GET /reports/<name>/export.csv` | CSV of any report above |

Example response (`/reports/summary`):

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

Implementation notes:

- Put report logic in a **service layer** (`apps/api/src/services/reports/*.ts`) as plain functions returning typed objects. Routes are thin wrappers. **Phase 3 imports these functions**, so keep signatures stable and documented.
- Use parameterized SQL. No string concatenation of user input.
- Validate `from`, `to`, `limit`, `granularity` with Zod. Reject ranges over 24 months.
- Large queries: add indexes in a **new migration** if EXPLAIN shows sequential scans on `sales(created_at)`, `sale_items(product_id)`, etc. Document each index.

# 7. Dashboard (React)

Location: `apps/web`. Route `/dashboard`, visible to owner and pharmacist only.

Screens and widgets:

1. **Overview:** KPI tiles (net sales, gross profit, margin, bills, average bill) for today, this month and a custom range, each with change versus the previous period.
2. **Trend chart:** sales and profit by day or month.
3. **Products:** top 10 by quantity and by profit, slow movers table.
4. **Inventory risk:** expiring in 30/60/90 days, expired stock, low stock, with value at cost.
5. **Money owed:** customer credit with ageing, supplier dues.
6. **Month comparison** card.

UI requirements:

- Loading, empty and error states on every widget.
- Currency shown as `Rs. 1,234.50`. Dates shown in Colombo time.
- Responsive down to a 1366 px laptop width (the pharmacy PC). Works in Chrome.
- Every table has CSV export.
- Role guard in the frontend **and** the backend. Frontend hiding is never the security.

# 8. Security and privacy

- 403 for cashier on every endpoint above, including export.
- Reports contain aggregated data. Do not expose customer phone numbers or Rx patient and doctor names in reports.
- Audit log entry for each CSV export (`REPORT_EXPORTED`, report name, date range, user).
- CSV export escapes cells starting with `=`, `+`, `-` or `@` (formula injection), on **export only**.

# 9. Acceptance criteria

1. Every figure on the dashboard equals the same figure computed by an independent SQL check in the tests.
2. Voided sales never appear. Returns reduce net sales and COGS correctly.
3. COGS uses the snapshot cost and is rounded once on the aggregate. Test: a box of 1000.00 split into 30 units, selling 7 units, gives the correct aggregate.
4. Day boundaries follow Colombo time. Test: a sale at 00:30 Colombo time lands on that Colombo date, not the previous UTC date.
5. Cashier receives 403 on all report endpoints.
6. Month-over-month handles a previous month with zero sales (no divide by zero, percent is `null`).
7. Each report responds in under 1 second on 6 months of generated data (about 60,000 sale lines) on a laptop. Include EXPLAIN notes for slow ones.
8. CSV exports open correctly in Excel, including Sinhala and Tamil product names (UTF-8 with BOM).

# 10. Required tests

All against real PostgreSQL, as `pharmacy_app`.

- Fixture with known sales, returns, voids, credit sales and multiple batches at different costs, with hand-calculated expected totals.
- Rounding and COGS aggregate test.
- Timezone boundary test.
- Role test (owner, pharmacist allowed; cashier 403).
- Empty database and single-sale edge cases.
- CSV export test including formula-injection escaping.
- Service functions tested directly, not only through HTTP.

# 11. Deliverables

1. Report service functions with TypeScript types and JSDoc.
2. API routes and Zod schemas.
3. Dashboard UI.
4. Migrations for added indexes only (if needed).
5. `docs/api-reports.md` documenting every endpoint, definition and example.
6. Tests and a short PR description with how to run and verify.

# 12. Suggested task breakdown

1. Agree test-data seed with Ilham (sales history generator).
2. Summary and sales-trend services plus tests.
3. Product, category and inventory-risk services plus tests.
4. Credit, supplier dues and comparison services plus tests.
5. API routes, RBAC, CSV export, audit.
6. Dashboard UI.
7. Performance check, docs, final PR.

# 13. Done means

All acceptance criteria met, all tests green, docs written, PR reviewed and merged by Ilham.
