# Sales history seed (dev only)

`db/seeds/sales-history.ts` generates about six months of realistic pharmacy activity so Phase 2 reports and the Phase 3 agent have data before real sales exist. It writes through the same tables, triggers and rules as the application.

## Run it

```powershell
npm run db:migrate
npm run db:setup-role
npm run db:seed:reference
npm run db:seed:demo          # users are required (owner, pharmacist, cashier)
$env:ALLOW_DEV_SEED = 'yes'   # explicit confirmation, required
npm run db:seed:sales-history
```

On macOS or Linux: `ALLOW_DEV_SEED=yes npm run db:seed:sales-history`.

Options (all optional):

| Option | Default | Meaning |
| --- | --- | --- |
| `--months=N` | `6` | Months of history, 1 to 24 |
| `--end=YYYY-MM-DD` | yesterday (Colombo) | Last business date. Must be before today |
| `--seed=N` | `20261101` | Random seed |
| `--bills-per-day=N` | `165` | Average bills on a normal weekday |

Example: `npm run db:seed:sales-history -- --months=3 --seed=42`

Measured with `--bills-per-day=140`: 23,823 bills, 50,652 sale lines, 264 returns, 380 voids, 190 GRNs and 278 batches in 35 seconds. The default of 165 bills/day scales that to about 28,000 bills and 60,000 sale lines (estimate).

## Safety rules

- Refuses to run when `NODE_ENV=production`.
- Refuses to run unless `ALLOW_DEV_SEED=yes` is set.
- Refuses to run unless the connected database name is on the allow-list: `pharmacy_pos`, `pharmacy_dev`, `pharmacy_test` by default. Set `DEV_SEED_ALLOWED_DATABASES` (comma-separated) to change it.
- The API refuses to boot in production if the marker row `dev_seed_sales_history` exists in `settings` (`assertNoDevSeedInProduction` in `apps/api/src/db/pool.ts`), so a database with generated history can never serve live trading.
- **Idempotent.** It writes a marker to `settings` (key `dev_seed_sales_history`, with the seed, window and counts) in the same transaction. If the marker exists, it does nothing.
- Refuses to run if any sales already exist in the target date range.
- **One transaction.** Either everything is written or nothing is. Deferred integrity triggers run at commit.
- **Deterministic.** The same seed, end date, months and bills/day produce the same rows, including UUIDs.
- Financial tables are append-only, so it cannot clean up after itself. To regenerate, rebuild the database: `docker compose down -v`, then run the commands above again.
- It does not write `audit_logs` rows for generated history.

## Keep it in sync with the app

The generator re-implements the money and stock rules of these endpoints rather than calling them (calling them would stamp every row with today's date):

| Rule | Source |
| --- | --- |
| FEFO allocation, item and bill discounts, role discount limits, tax, payments, credit limit, bill numbers | `POST /sales` in `apps/api/src/routes/sale.routes.ts` |
| Void: stock restored, credit reversed | `POST /sales/:id/void` |
| Returns: bill-discount allocation, refund methods, balance-due reduction, damaged items | `POST /sales/:id/return` |
| Repayments and receipt numbers | `apps/api/src/routes/customer.routes.ts` |
| GRN unit cost `ROUND(pack_cost / pack_size, 4)` | `apps/api/src/routes/purchase.routes.ts` |
| Supplier payments | `apps/api/src/routes/supplier.routes.ts` |

**When any of these rules change, update `db/seeds/sales-history.ts` and its tests in the same PR.** Otherwise the generated history drifts from what the real app would record and report tests stop reflecting production behaviour.

## What it generates

| Area | Detail |
| --- | --- |
| Catalog | The 5 demo products (by barcode) plus 44 more across 15 categories, including Sinhala and Tamil product names |
| Suppliers and customers | 4 fictional suppliers and 24 fictional credit customers (synthetic `+94 70 555 1xxx` phones) |
| Purchases | Opening GRN on day one, then restocking when sellable stock falls under about 7 days of demand. Pack costs drift between GRNs, so one product has batches at different costs. Unit cost = `ROUND(pack_cost / pack_size, 4)`, as in the purchase route |
| Sales | FEFO across batches (nearest expiry first, expired and not-yet-received batches never sold), `unit_cost_price` and `unit_selling_price` from the batch, item and bill discounts within `role_discount_limits`, tax from `settings.tax_rate`, bill numbers `INV-YYYYMMDD-####` per Colombo date |
| Users | Prescription bills by pharmacist or owner only (with doctor and patient names); other bills mostly by the cashier |
| Payments | Cash (with change), card, bank transfer, split cash and card, partial, full credit (within the customer credit limit) |
| Voids | About 1.5%, same day, stock restored with `void` movements, credit reversed with an `adjustment` ledger entry |
| Returns | About 1.2%, inside the return window. Cash or card refunds for single-method bills, store credit for credit bills. Refunds use the same bill-discount allocation as the returns route. About 25% are damaged and not restocked |
| Repayments | Customers repay every 1 to 3 weeks. Three slow payers rarely pay, so credit ageing has 60+ day balances |
| Supplier payments | On the 10th and 25th, suppliers are paid for purchases older than 30 days. One supplier is paid only 70% |
| Time | Business hours 08:00 to 22:00 with an evening peak and weekday pattern, plus about 1% of bills between 00:00 and 01:00 Colombo time (the previous UTC date) |

## Edge cases built in for reports

| Case | Where |
| --- | --- |
| Dead stock (stock, never sold) | `Orlistat 120mg`, `Knee Support Brace (M)` |
| Expired batch still holding stock | `Hydrocortisone Cream 1% 15g` (first batch expires after 100 days) |
| Expiring in 30/60/90 days | Short-dated products: `Amoxicillin 250mg DT`, `Ciprofloxacin 500mg`, `Insulin Glargine Pen`, `Calamine Lotion` |
| Low stock | `Hand Sanitizer 100ml` (no restock in the last 3 weeks) |
| 1000.00 box of 30 units | `Calcium + Vitamin D3 Tablets (box of 30)`: unit cost 33.3333, 7 units cost 233.33 |
| Colombo midnight boundary | Bills between 00:00 and 01:00 Colombo time |

## Tests

`apps/api/test/sales_history_seed.test.ts` runs the generator on `pharmacy_test` inside rolled-back transactions (with `SET CONSTRAINTS ALL IMMEDIATE` so deferred triggers fire) and checks, with independent SQL:

- batch stock equals the sum of movements, never negative
- no line sold from an expired or not-yet-received batch; cost and price snapshots match the batch
- strict FEFO: no line skips an earlier-expiring sellable batch that had stock at that moment
- customer and supplier ledgers reconcile to balances; credit and void ledger entries match the sales
- gap-free bill numbers on the Colombo date; after-midnight sales land on the Colombo date
- the 1000.00 / 30 / 7 units = 233.33 case
- idempotency, overlap refusal, determinism, option validation, the production guard, the `ALLOW_DEV_SEED` confirmation and the database allow-list

`apps/api/test/dev_seed_guard.test.ts` checks that the API's production boot guard refuses a database holding the marker.
