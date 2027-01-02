# Pharmacy POS

Monorepo for a Sri Lankan pharmacy point-of-sale and back office.

| Folder | What it is |
| --- | --- |
| `apps/api` | Express + PostgreSQL API |
| `apps/web` | React (Vite) front end |
| `db` | Migrations (node-pg-migrate) and seeds |
| `e2e` | Playwright end-to-end tests |

## Commands

| Command | What it does |
| --- | --- |
| `npm run db:migrate` / `npm run db:migrate:down` | Apply or roll back migrations |
| `npm run test:db:reset` | Rebuild the `pharmacy_test` database and seed the demo catalogue |
| `npm run test:grants` | Rebuild `pharmacy_test` with **only** the migration grants, run every Step 8c flow as `pharmacy_app` (`apps/api/test-grants/`), then rebuild it with the normal test grants |
| `npm test` | Backend tests (run against `pharmacy_test`) |
| `npm run test:web` | Web unit and component tests |
| `npm run test:e2e` | Playwright E2E (builds the web app, then starts the API on :4000 and the built app on :3005) |

More documentation is in `docs/`. The API contracts are in `docs/api-*.md`, and the step guides in `docs/step*.md`. Health endpoints, the 503 answer and the connection pool settings are in [docs/health-and-resilience.md](docs/health-and-resilience.md).

## Business rules (Step 8c)

Step 8c added the shop's own rules. Every rule, setting and rounding choice is explained in **[docs/business-rules.md](docs/business-rules.md)**. All schema changes are in migration `1700000000012_step8c_client_rules.sql`, which has a working Down.

| Rule | In short | Where |
| --- | --- | --- |
| A. Customer returns | 7-day window; day 7 is still inside. A late return (pharmacist or owner, with a reason) gets a full refund but is **not restocked**: it waits in the "Return to Supplier" queue. It is sent to the supplier (no stock movement, no ledger change), and the supplier balance is reduced only when the supplier's confirmed credit is recorded. The owner can write it off instead, including when the supplier refuses it. | POS → Return; **Return to Supplier** page (badge in the sidebar) |
| B. Loose tablets | Products with a pack size above 1 can be sold by the pack or loose. The pack MRP is stored as entered on the GRN, so 12 tablets at Rs. 25.00 sell for exactly 25.00. Loose price = pack price ÷ pack size, rounded **up** to Rs. 0.50, unless the product has its own loose price. | POS cart Pack/Loose toggle; Products form |
| C. VAT | Per-product `is_taxable`, a shop VAT rate, and prices with or without VAT. VAT is worked out per line after the bill discount, refunded on returns, and printed on the receipt with the shop's VAT number. | Settings → Billing, VAT & returns; Products form; `is_taxable` CSV column |
| D. Supplier terms | Credit days and credit limit (owner only), a due date on each GRN, and a warning or block when a GRN goes over the limit. Open invoices are listed oldest first and marked overdue or due soon. | Suppliers → Dues; Purchases; Dashboard "Supplier dues" |
| E. Customer opening balances | Owner CSV import with a dry run first, then a commit with the same file. All or nothing, and importing the same file twice changes nothing. | **Opening Balances** page |

New settings, all owner-only and audited:
- `customer_return_window_days`
- `loose_price_rounding`
- `prices_include_tax`
- `block_over_supplier_limit`
- `shop_details.vat_registration_no`

The existing `tax_rate` and `receipt_settings.footer` are now edited in the same form.

**CSV templates** in [`docs/templates/`](docs/templates/):

| File | Used by |
| --- | --- |
| `products.csv` | Product import, including `is_taxable` |
| `opening_stock.csv` | Opening stock import: `pack_mrp` (MRP per pack, preferred) or `mrp` (per base unit) |
| `customer_opening_balances.csv` | Customer opening balance import |
| `supplier_terms.csv` | A sheet for collecting each supplier's credit days and limit. There is no import for it: the owner enters terms on the Suppliers page. |

Report changes are in [docs/api-reports.md](docs/api-reports.md):
- the new `supplier-invoices-due` report;
- `overdueAmount` and `dueIn7DaysAmount` on supplier dues and in the internal monthly report;
- `taxRefunded` and `netTaxCollected` on the summary;
- `awaitingSupplierReturn` and `awaitingSupplierCredit` on stock valuation.
