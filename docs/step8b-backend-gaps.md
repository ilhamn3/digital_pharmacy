# Step 8b: Backend Gaps & Opening Stock Import

This document covers the Step 8b backend additions (migration `011`), API contracts, and frontend integrations.

---

## 1. Migration `1700000000011_step8b_backend_gaps.sql`
- **`purchases`**: Added `idempotency_key UUID`, `idempotency_hash VARCHAR(64)`, and unique index `uq_purchases_user_idempotency` on `(created_by, idempotency_key) WHERE idempotency_key IS NOT NULL`.
- **`opening_stock_imports`**: Added batch import tracking table (`id`, `file_hash`, `filename`, `row_count`, `total_units`, `total_cost_value`, `imported_by`, `created_at`) with unique index `uq_opening_stock_imports_file_hash` and `SELECT, INSERT` grants to `pharmacy_app`.

---

## 2. Backend Endpoints

1. **`POST /api/v1/purchases` (`apps/api/src/routes/purchase.routes.ts`)**
   - `idempotencyKey` (UUID) is now required in `createPurchaseSchema`.
   - Computes canonical SHA-256 `idempotencyHash` of `{ supplierId, invoiceNo, purchaseDate, notes, items }`.
   - Re-submitting with the same `(created_by, idempotencyKey)` and matching payload returns `200` with the original purchase; a different payload returns `409 IDEMPOTENCY_CONFLICT`.
   - Catches PostgreSQL `23505` on `uq_purchases_user_idempotency` to return the cached response safely under concurrent retries.

2. **`GET /api/v1/customers` & `GET /api/v1/customers/:id/ledger` (`apps/api/src/routes/customer.routes.ts`)**
   - `GET /api/v1/customers` supports `limit`, `offset`, `search`, `isActive` and returns `{ total, limit, offset, customers }`.
   - `GET /api/v1/customers/:id/ledger` now supports `limit`, `offset`, `startDate`, `endDate` and returns `{ total, limit, offset, ledger }`.

3. **`GET /api/v1/suppliers/:id/ledger` (`apps/api/src/routes/supplier.routes.ts`)**
   - Restricted to `owner` and `pharmacist` (`403` for `cashier`).
   - Supports `limit`, `offset`, `startDate`, `endDate` and returns `{ total, limit, offset, ledger }`.

4. **`POST /api/v1/stock/opening-import` (`apps/api/src/routes/stock.routes.ts`)**
   - Restricted to `owner` only (`403` for `pharmacist` and `cashier`).
   - Accepts `multipart/form-data`, `text/csv`, or JSON (`{ csvContent }` / `{ rows }`), up to `5 MB` / `5,000` rows.
   - `dry_run=true`: validates unknown/inactive products, calendar `expiry_date`, expired batch warnings, fractional quantity on integer products, `cost_price` or `pack_cost + pack_size`, and `mrp < cost` warnings without writing to DB; escapes formula-injection characters (`=`, `+`, `-`, `@`) in error reports.
   - Real run: executes inside one `BEGIN ... COMMIT` transaction, records `opening_stock_imports` (blocking duplicate `file_hash` with `409 DUPLICATE_IMPORT_FILE`), creates `batches` (`current_quantity = 0.00`) + `stock_movements` (`opening_stock`), and logs `OPENING_STOCK_IMPORT` in `audit_logs`.

---

## 3. Frontend Updates
- **`StockPage.tsx`**: Added owner-only **Opening Stock Import** tab (upload/paste CSV, dry-run preview with row errors and warnings, confirm import).
- **`CustomersPage.tsx` & `SuppliersPage.tsx`**: Updated ledger modals to use paginated `/customers/:id/ledger` and `/suppliers/:id/ledger` endpoints with Prev/Next controls and totals.
- **`PurchasesPage.tsx`**: Preserves the `idempotencyKey` across failed/retried submissions until a purchase succeeds or a new GRN form is opened.
