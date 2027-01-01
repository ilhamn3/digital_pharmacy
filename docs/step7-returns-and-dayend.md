# Step 7: Returns, Customer Repayments & Day-End Close

This document covers the architecture, API contracts, financial formulas, database triggers, and UI workflows implemented in Step 7.

---

## 1. Database Schema & Immutability (`1700000000009_step7_returns_repayments_dayend.sql`)

All changes were added via migration `009` while keeping migrations `001`–`008` frozen:

- **`sales_returns`**: Added `idempotency_key`, `idempotency_hash`, and `business_date` (defaulting to `(NOW() AT TIME ZONE 'Asia/Colombo')::date`), with unique index `uq_sales_returns_user_idempotency` on `(processed_by, idempotency_key) WHERE idempotency_key IS NOT NULL`.
- **`sales_return_items`**: Added `unit_cost_price NUMERIC(14,4)` (for cost snapshot / Phase 2 profit netting), `is_damaged BOOLEAN`, and `is_restocked BOOLEAN`.
- **`supplier_returns`**: Added `idempotency_key`, `idempotency_hash`, and `business_date`, with unique index `uq_supplier_returns_user_idempotency`.
- **`customer_payments`**: Added `payment_no`, `idempotency_key`, `idempotency_hash`, `allow_overpayment BOOLEAN`, and `business_date`, with unique index `uq_customer_payments_user_idempotency`. Dropped the non-negative `credit_balance` / `balance_after` constraints to support overpayments (prepaid store credit).
- **`day_end_closes`**: Added `opening_float`, `expected_cash`, `counted_cash`, `cash_variance`, `transfer_sales`, `cash_refunds`, `card_refunds`, `total_refunds`, `customer_repayments`, `supplier_payouts`, `total_discounts`, `voids_total`, and `voids_count`.
- **Immutability & Closed-Day Guards**:
  - `trg_day_end_closes_immutable` (`prevent_closed_day_end_mutation()`): Blocks `UPDATE` or `DELETE` on any `day_end_closes` row where `status = 'closed'`.
  - `trg_sales_closed_day`, `trg_returns_closed_day`, `trg_cust_payments_closed_day`, `trg_supp_returns_closed_day` (`check_business_date_not_closed()`): Blocks inserting or voiding transactions on any `Asia/Colombo` business date that has already been closed.
- **Role Privileges**: Granted `SELECT, INSERT, UPDATE` on all Step 7 tables to the non-owner `pharmacy_app` role.

---

## 2. Backend API Endpoints

### A. Sales Returns (`apps/api/src/routes/sale.routes.ts`)
- **`POST /api/v1/sales/:id/returns`**
  - Supports partial or full item returns by `saleItemId` and `quantity`.
  - Enforces `returned_qty <= original_qty - already_returned_qty`.
  - **Restocking**: Restocks to the **original batch** via `stock_movements` (`movement_type = 'sales_return'`). If `isDamaged = true`, financial refund is issued without restocking (`is_restocked = false`, no `sales_return` movement).
  - **RBAC & Policy**:
    - Rx items (`is_rx_required = true`) can only be returned by `owner` or `pharmacist` (cashier receives `403`).
    - Return window (default `7` days from `sales_settings.return_window_days`) is enforced; `owner` can override with `overrideReturnWindow: true` and `overrideReason`.
  - **Idempotency**: Requires `idempotencyKey` (per-user scope); matching payload returns the cached response (`200`), mismatched payload returns `409 IDEMPOTENCY_CONFLICT`.
  - **Refund Math (Decimal.js)**:
    $$\text{Line Discount Share} = \frac{\text{sale\_item.line\_total}}{\text{sale.subtotal}} \times \text{sale.discount\_amount}$$
    $$\text{Net Line Total} = \text{sale\_item.line\_total} - \text{Line Discount Share}$$
    $$\text{Refund Unit Price} = \frac{\text{Net Line Total}}{\text{original\_quantity}}$$
    $$\text{Item Refund Total} = \text{ROUND}(\text{Refund Unit Price} \times \text{return\_quantity}, 2)$$
  - **Refund Methods**: `cash`, `card`, or `credit` (writes `customer_ledger` entry `credit_note` reducing `customers.credit_balance`).
  - **Audit & Cost Isolation**: Logs `SALE_RETURN_PROCESSED` in `audit_logs` within the same transaction; cashier responses never expose `unit_cost_price` or cost snapshots.
- **`GET /api/v1/sales/:id/returns`**: Lists processed returns and items for a sale.

### B. Customer Credit Repayments (`apps/api/src/routes/customer.routes.ts`)
- **`POST /api/v1/customers/:id/payments`**
  - Records repayments (`cash`, `card`, `bank_transfer`, `cheque`) with `idempotencyKey` and `business_date` closed-day guard.
  - Rejects payments exceeding `credit_balance` unless `allowOverpayment: true`.
  - Atomically inserts into `customer_payments` and `customer_ledger` (`entry_type = 'payment'`), updating `customers.credit_balance` exclusively via ledger trigger.
- **`GET /api/v1/customers/:id/payments`** & **`GET /api/v1/customers/:id/ledger`**: Retrieve customer payment history and ledger entries.

### C. Supplier Returns (`apps/api/src/routes/supplier-return.routes.ts`)
- **`POST /api/v1/supplier-returns`** (Restricted to `owner` and `pharmacist`)
  - Deducts stock from specified batches via `stock_movements` (`movement_type = 'supplier_return'`).
  - Does not touch the supplier balance. Since Step 8d the `supplier_ledger` entry (`return_debit`) is posted when the supplier credit is recorded, for the confirmed amount (see `docs/business-rules.md`, part F).
  - Supports `idempotencyKey` and `business_date` closed-day guard.
- **`GET /api/v1/supplier-returns`**: Lists supplier returns.

### D. Day-End Close (`apps/api/src/routes/day-end.routes.ts`)
- **`GET /api/v1/day-end/report?date=YYYY-MM-DD`**
  - Computes real-time financial summary for the `Asia/Colombo` business date (`openingFloat` optional query param).
  - **Expected Cash Formula**:
    $$\text{Expected Cash} = \text{Opening Float} + \text{Cash Sales} - \text{Cash Refunds} + \text{Customer Cash Repayments} - \text{Supplier Cash Payouts}$$
- **`POST /api/v1/day-end/close`** (Restricted to `owner` and `pharmacist`)
  - Accepts `businessDate`, `openingFloat`, `countedCash`, and `notes`.
  - Computes `cash_variance = countedCash - expectedCash`, persists an immutable `closed` row in `day_end_closes`, and logs `DAY_END_CLOSED` in `audit_logs`.

---

## 3. Frontend Workflows & Screenshots

### Process Sales Return Modal (`ReturnModal.tsx`)
![Return Modal](./step7/return_modal.png)

### Customer Credit Repayment Dialog (`CustomerRepaymentDialog.tsx`)
![Customer Repayment Dialog](./step7/repayment_dialog.png)

### Day-End Cash Reconciliation & Close (`DayEndCloseView.tsx`)
![Day-End Close Screen](./step7/day_end_close_screen.png)

### Printable Day-End Summaries (`DayEndSummaryModal.tsx`)
**80mm Thermal Slip:**
![80mm Day-End Slip](./step7/day_end_80mm_slip.png)

**A4 Reconciliation Report:**
![A4 Day-End Summary](./step7/day_end_a4_summary.png)
