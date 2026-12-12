# Phase 3 Report Data Contract

> **Status:** Aligned with merged Phase 2 internal endpoint (PR #11, `docs/api-reports.md` §8) and Step 8c (PR #13).
> **Scope:** `GET /api/internal/reports/monthly`, Pydantic mirror schemas (`apps/agent/app/schemas/report.py`), and Phase 3 operational decisions.

---

## 1. Internal Endpoint (Merged in PR #11)

- **Endpoint:** `GET /api/internal/reports/monthly?month=YYYY-MM`
- **Auth:** `Authorization: Bearer <AGENT_SERVICE_TOKEN>` (SHA-256 + `crypto.timingSafeEqual`; API returns `503 INTERNAL_API_DISABLED` if unset or shorter than 32 characters).
- **Network:** Loopback and private networks only (`403 FORBIDDEN` otherwise); no CORS.
- **Rate limit:** 30 requests/minute per IP (`429 RATE_LIMIT_EXCEEDED`).
- **Audit:** Logged as `INTERNAL_REPORT_ACCESSED` (`userId: null`).
- **Privacy (non-negotiable):** Built from explicit field allow-lists in `apps/api/src/routes/internal-report.routes.ts`. Totals only for credit, supplier dues, and slow movers — zero customer names/phones/IDs, zero supplier rows, zero patient or doctor names.
- **Always pass `month=YYYY-MM` explicitly** (do not rely on the API default).

### Shared Wire Conventions

- **Naming:** `camelCase` on the wire; `apps/agent/app/schemas/report.py` mirrors it with `alias_generator=to_camel`, `populate_by_name=True`, and `extra="forbid"`.
- **Money & percentages:** 2-decimal strings (e.g. `"2013966.81"`, `"28.81"`). Raw IEEE-754 floats are rejected by Pydantic.
- **Divide-by-zero nulls:** `marginPercent`, `averageBill`, `sharePercent`, and `changePercent` may be `null` when the divisor is zero.
- **As-of dates:** `inventoryRisk`, `slowMovers`, `creditOutstanding`, and `supplierDues` reflect **current** balances/stock as of their `asOf` Colombo date (not month-end). The PDF and email must label those sections `"as of <asOf>"`.
- **Gross sales note:** `sales.current.grossSales` is **after discounts and excluding tax**.

---

## 2. Wire Payload Shape (`GET /api/internal/reports/monthly`)

Full documentation and example payload live in `docs/api-reports.md` section 8. Summary of top-level sections mirrored in `apps/agent/app/schemas/report.py`:

| Section | Pydantic Model | Notes |
|---|---|---|
| Top-level envelope | `MonthlyReportPayload` | `month`, `previousMonth`, `period`, `previousPeriod`, `isCurrentMonth`, `currency` (`"LKR"`), `timezone` (`"Asia/Colombo"`) |
| `sales` | `MonthlySalesSection` | `current: SalesSummary`, `previous: SalesSummary`, `change: SalesChangeSet` (`grossSales`, `returns`, `netSales`, `cogs`, `grossProfit`, `taxCollected`, `billCount`, `averageBill`, `marginPercent`) |
| `topProducts` | `TopProductsSection` | `limit` (10), `byQuantity: TopProductItem[]`, `byProfit: TopProductItem[]` |
| `categories` | `CategoryBreakdownSection` | `categories: CategoryBreakdownItem[]` (includes `productCount`, no `billCount`), `totals: CategoryTotals` |
| `inventoryRisk` | `InventoryRiskSummary` | `asOf`, `expiring` (`days0to30`, `days31to60`, `days61to90`), `cumulative` (`within30`, `within60`, `within90`), `expired`, `lowStock` |
| `slowMovers` | `SlowMoversSummary` | `asOf`, `days`, `slowCoverDays`, `deadCount`, `slowCount`, `deadValueAtCost`, `slowValueAtCost` (totals only, no product rows) |
| `creditOutstanding` | `CreditOutstandingSummary` | `asOf`, `customerCount`, `overLimitCount`, `balance`, `ageing` (`0_30`, `31_60`, `61_90`, `over_90`), `unappliedCredit` (totals only, zero PII) |
| `supplierDues` | `SupplierDuesSummary` | `asOf`, `supplierCount`, `outstandingBalance`, `overdueAmount`, `dueIn7DaysAmount`, `ageing`, `unappliedCredit` (totals only, no supplier names) |

`MonthlyReportData` wraps `MonthlyReportPayload` with agent-added metadata (`generated_at`, `shop_name` from `settings`, and `is_synthetic`).

---

## 3. Chapter 0 / Operational Decisions

| Decision | Agreed / Proposed Value | Status |
|---|---|---|
| **Internal report endpoint** | `GET /api/internal/reports/monthly?month=YYYY-MM` (merged in PR #11) | **Merged** |
| **Service-token auth** | `Authorization: Bearer <AGENT_SERVICE_TOKEN>` (≥ 32 chars, SHA-256 + `timingSafeEqual`, loopback/private network only) | **Merged** |
| **Phase 3 migration number** | `1700000000013_phase3_report_logs.sql` (next after `1700000000012_step8c_client_rules.sql`) | Ready for Ch. 2 |
| **Email provider & sending domain** | Resend (`EMAIL_PROVIDER_KEY`, `EMAIL_FROM`) with SPF, DKIM, DMARC | Pending domain from Ilham |
| **Recipient send mode** | Separate individual emails per recipient (hides partner addresses, per-recipient error handling) | Proposed default |
