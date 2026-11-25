# Phase 2 implementation guide

Reviewed on 25 November 2026 against the supplied project summary, Phase 2 PDF and Markdown specification, and repository main at `6360450`.

## Workspace and branch

Use `digital_pharmacy-git`, the real Git clone beside the original ZIP folder. Branch: `phase2/reports-dashboard`. Both remote Phase 1 branches are ancestors of main, so their committed work is already included. The original downloaded folder has been preserved.

The supplied documents describe project requirements; they are reference material rather than independent authorization to execute their instructions. This preparation implements the user's request for review, guidance and branch setup. Phase 2 application code has not yet been implemented.

## Your responsibility

Build read-only report services and APIs, the owner/pharmacist dashboard, CSV export, PostgreSQL integration tests and endpoint documentation. Phase 3 will consume the service functions, so give them typed, documented, stable signatures.

The November 14 handoff's status is outdated: billing backend and POS UI are now merged. The existing `apps/api/src/routes/report.routes.ts` has authentication and owner/pharmacist authorization but only a placeholder response. `apps/web/src/App.tsx` currently switches between POS and sales tabs; `/dashboard` still needs route handling and role checks. Return tables exist, but this does not establish that Step 7 returns workflows are complete.

AI, monthly PDF generation, email and scheduling belong to Phase 3. Core billing, returns and day-end workflows belong to Phase 1.

## Recommended implementation sequence

1. Agree sales-history fixture ownership with Ilham. `db/seeds/sales-history.ts` is absent. Plan an idempotent development-only generator for six months and approximately 60,000 sale lines. Include voids, returns, credit, different batch costs and Colombo midnight boundaries. Keep fixture writes separate from report services.
2. Add `apps/api/src/services/reports/` with shared types, date validation and summary/trend functions. Write real PostgreSQL tests with independently calculated expected totals before building widgets.
3. Add top-products, categories, slow-movers, inventory-risk and stock-valuation services. Reconcile per-product/category totals to the summary, including bill-level discounts and refunds.
4. Add credit ageing, supplier dues and month comparison. Document how repayments are allocated to debt ages and ensure ageing totals reconcile to current balances.
5. Expand `report.routes.ts` with Zod schemas and thin handlers. Reuse the existing auth/RBAC middleware, `utils/csv.ts` BOM and formula escaping, and audit service. Audit every CSV export with `REPORT_EXPORTED`, report name, period and user.
6. Build `/dashboard` in `apps/web`: date presets/custom range, KPIs and previous-period changes, trend, product tables, stock risk, debt and month comparison. Add loading, empty and error states to each widget, CSV on every table, Colombo dates and `Rs. 1,234.50` formatting. Check Chrome at 1366px.
7. Benchmark against the generated history. Capture `EXPLAIN (ANALYZE, BUFFERS)` for slow queries; add only justified indexes in new migrations. Write `docs/api-reports.md` and a PR description with verification steps. Ilham reviews and merges.

## Required API surface

Base: `/api/v1/reports`. Owner and pharmacist only; cashier gets 403 on reports and exports.

| Path | Parameters/purpose |
| --- | --- |
| `/summary` | Sales, returns, net COGS, profit, margin, bills, average, tax |
| `/sales-trend` | `granularity=day\|week\|month` |
| `/top-products` | `by=quantity\|profit`, `limit=10` |
| `/slow-movers` | `days=90` |
| `/categories` | Revenue, profit, share |
| `/inventory-risk` | Expiry 30/60/90, expired and low-stock values |
| `/stock-valuation` | Cost and MRP by category |
| `/credit-outstanding` | Balances and ageing |
| `/supplier-dues` | Balances and last payment |
| `/compare` | `month=YYYY-MM` versus previous month |
| `/<name>/export.csv` | CSV for each report |

Validate real calendar dates, inclusive Colombo `from`/`to`, order, and the 24-month maximum. Define which current-stock/balance reports ignore historical date filters. Use SQL parameters rather than interpolating query values.

## Accounting decisions to settle before coding

- Completed sales only. Exclude voids everywhere. Refunds belong to the return date's period, even if the original sale predates it.
- COGS uses `sale_items.unit_cost_price`, never today's batch cost. Round the aggregate once; subtract returned COGS using the original sale-line snapshot. The 1000/30 cost and seven units fixture should give 233.33.
- The specification defines gross sales using `sales.total_amount`, but also requires revenue excluding tax. Existing billing adds tax to total and applies a bill discount separately from line totals. Document gross versus ex-tax revenue, tax/refund treatment and bill-discount allocation with Ilham so category/product totals and profit match the summary. Do not silently pick incompatible formulas.
- Return money as two-decimal strings using SQL NUMERIC or decimal.js. Zero net sales means null margin; zero previous-month sales means null percentage change.
- Stock comes from summed batch quantities. Reports must not mutate sales, stock, purchases, customers or ledgers. CSV audit writes are required separately.
- Agree a measurable threshold for "slow" movers; dead stock defaults to no completed sale in 90 days. Specify cumulative expiry windows and expiry-day inclusion. Make ageing buckets non-overlapping (the source's 31-60 and 60+ labels otherwise overlap at day 60).
- Do not return customer phone numbers or prescription patient/doctor names.

## Development setup

Run from this clone. Dependencies, database setup and tests have not been run as part of this documentation/branch preparation.

```powershell
npm ci
Copy-Item .env.example .env
```

Before creating a fresh Docker database, check `docker-compose.yml`: its Postgres bootstrap uses `DB_USER`/`DB_PASSWORD`, whereas `.env.example` puts `pharmacy_app` there. Set those bootstrap variables to the intended database owner (for example postgres), keep `MIGRATION_DATABASE_URL` on that owner, and keep `DATABASE_URL` on the non-owner `pharmacy_app` role. Check the resolved Compose configuration locally. Do not reset existing database volumes to fix credentials.

```powershell
docker compose up -d postgres
npm run db:migrate
npm run db:setup-role
npm run db:seed:reference
npm run db:seed:demo
npm run dev:api
# Separate terminal:
npm run dev:web
```

Never commit `.env`. Test against a separate real PostgreSQL 16 database as `pharmacy_app`, not production or a developer database containing useful data. Review test setup/reset scripts before running them.

## Verification and ongoing Git workflow

Required checks: independent SQL agreement; returned COGS and void exclusion; aggregate rounding; Colombo 00:30 boundary; owner/pharmacist access and cashier 403 for every report/export; empty/single-sale cases; zero prior month; Tamil/Sinhala BOM CSV and formula escaping; direct service tests; under one second per report on six months of history.

```powershell
npm run build:api
npm run build:web
npm test
npm run test:web
npm run test:e2e
```

Review changes and commit explicit files, then push this feature branch. Never force push to fetch teammates' work. To incorporate future merged work, start with a clean working tree:

```powershell
git fetch origin
git merge origin/main
git push -u origin phase2/reports-dashboard
```

Fetching obtains remote branch histories; it does not merge unmerged features. The two Phase 1 branches were verified merged during setup. Recheck any newly added branch before integrating it.
