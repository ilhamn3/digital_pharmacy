# Step 8: Back-Office UI (`apps/web`)

This document describes the Step 8 AppShell, role-based route registry, back-office screens, and API gaps identified against the frozen backend (migrations `001`–`010`).

---

## 1. Architecture: AppShell & Single Route Registry

- **Route Registry**: `apps/web/src/routes/registry.ts` (`ROUTE_REGISTRY`)
  - Every screen is registered as `{ path, label, roles, group, element (lazy), shortcut? }`.
  - Existing Step 6/7 screens (`POS Billing`, `Sales History`, `Day-End Close`) were moved into `ROUTE_REGISTRY`.
  - Teammates can add `/dashboard` and `/reports` solely by adding entries to `ROUTE_REGISTRY`.
- **AppShell**: `apps/web/src/components/AppShell.tsx`
  - Collapsible sidebar for full-screen POS friendliness on `1366×768`.
  - Renders navigation strictly filtered by `user.role`.
  - Frontend route guard renders **403 — Access Denied** for unauthorized routes and **404 — Page Not Found** for unknown routes (`RouteStatusPages.tsx`).
  - Session expiry returns the user to `LoginView` via `AuthContext` while preserving the POS cart in `sessionStorage`.
- **Precision & Error Handling**:
  - All monetary and quantity math uses `decimal.js` (`cartMath.ts`, `purchaseMath.ts`) and displays `Rs. 1,234.50` (4 decimal places for unit costs).
  - API error codes are mapped to clear human messages via `getFriendlyErrorMessage()` (`apps/web/src/utils/errors.ts`) without exposing raw `error.details`.

---

## 2. Screen List & Role Matrix

| Route | Screen | Owner | Pharmacist | Cashier |
| :--- | :--- | :---: | :---: | :---: |
| `/pos` | POS Billing (`PosBillingView`) | Yes | Yes | Yes |
| `/sales` | Sales History & Returns (`SalesHistoryView`) | Yes | Yes | Yes |
| `/day-end` | Day-End Close (`DayEndCloseView`) | Yes | Yes | **403** |
| `/products` | Products & Batches (`ProductsPage`) | Yes | Yes | **403** |
| `/suppliers` | Suppliers, Ledger & Payments (`SuppliersPage`) | Yes | Yes | **403** |
| `/customers` | Customers, Credit Limit, Ledger & Repayment (`CustomersPage`) | Yes | Yes | **403** |
| `/purchases` | Purchases / GRN Create, Detail & Void (`PurchasesPage`) | Yes | Yes | **403** |
| `/stock` | Low Stock, Expiring, Expired, Adjustments & Reconcile (`StockPage`) | Yes | Yes | **403** |
| `/users` | Staff Users, Roles & Password Reset (`UsersPage`) | Yes | **403** | **403** |
| `/settings` | System & Pharmacy Settings (`SettingsPage`) | Yes | **403** | **403** |
| `/audit-logs` | Audit Log Viewer (`AuditLogsPage`) | Yes | **403** | **403** |

---

## 3. API Gaps Found (Backend Frozen — Not Modified)

1. **`POST /api/v1/purchases` server-side idempotency**: `createPurchaseSchema` in `apps/api/src/routes/purchase.routes.ts` does not accept or persist an `idempotencyKey`. The UI prevents double-submission with an `isSubmitting` lock and attaches a client-generated `idempotencyKey`, but server-side retry deduplication is not yet implemented on `purchases`.
2. **Product default prices**: `createProductSchema` and `updateProductSchema` in `apps/api/src/routes/product.routes.ts` do not support default cost or selling price fields because pricing is strictly batch-level (`batches.cost_price`, `batches.mrp`).
3. **Customers list pagination**: `GET /api/v1/customers` returns `{ customers }` without `total`/`limit`/`offset` pagination metadata.
4. **Supplier ledger pagination**: `GET /api/v1/suppliers/:id` returns `recentLedger` capped at 20 rows rather than a dedicated paginated `GET /api/v1/suppliers/:id/ledger` endpoint.

---

## 4. Screenshots

- `docs/step8/products_page.png`
- `docs/step8/product_batches_modal.png`
- `docs/step8/purchase_grn_modal.png`
- `docs/step8/stock_page.png`
