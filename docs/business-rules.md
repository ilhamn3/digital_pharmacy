# Business rules (Step 8c)

This page lists the shop's business rules as the system enforces them: what each rule does, where it is set, and which rounding or edge-case choice was made. All schema changes are in migration `1700000000012_step8c_client_rules.sql`. Migrations 001–011 are unchanged.

The general rules still apply everywhere:
- Money is `NUMERIC` in the database, 2-decimal strings in the API, and `decimal.js` in code.
- Stock moves only through append-only `stock_movements`, and balances only through the ledgers.
- FEFO, no hard deletes, and the audit row is written in the same transaction.
- Idempotency keys, Asia/Colombo business dates, and the least-privilege `pharmacy_app` role (proved by `npm run test:grants`, see "Privileges" below).
- Cashiers never see cost, margin or supplier data.

## Settings (owner only, every change audited)

| Key | Value | Default | Used by |
| --- | --- | --- | --- |
| `customer_return_window_days` | `{ "days": 0–365 }` | `7` (copied from the old `sales_settings.return_window_days` if present) | A. Returns |
| `loose_price_rounding` | `{ "step": > 0, ≤ 2 dp }` | `0.50` | B. Loose tablets |
| `tax_rate` | `{ "rate": 0–100, ≤ 2 dp }` | existing value (`0`) | C. VAT |
| `prices_include_tax` | `{ "enabled": bool }` | `false` | C. VAT |
| `shop_details` | `name`, `address`, `phone`, `email`, `registration_no`, `vat_registration_no` | existing value | C. Receipt header |
| `receipt_settings.footer` | text ≤ 300 | existing value | C. Receipt footer |
| `block_over_supplier_limit` | `{ "enabled": bool }` | `false` | D. Supplier limit |

- **Editing:** the owner changes these in **Settings → Billing, VAT & returns**. Each changed key is one `PUT /api/v1/settings/:key` with its own `SETTING_UPDATED` audit, written in the same transaction as the change. Invalid values get `400 VALIDATION_ERROR`.
- **Reading at the till:** `GET /api/v1/settings/pos-config` gives every role the VAT rate and mode, the loose rounding step, the return window, the shop header and the footer. It contains no cost data.

---

## A. Customer returns

### Return window
- Days since the bill = Colombo business date today − Colombo business date of the sale.
- A return on **day 7 is inside** the window: `days ≤ customer_return_window_days`.
- `GET /api/v1/sales/:id/return-eligibility` returns `{ saleBusinessDate, todayBusinessDate, daysSinceSale, windowDays, isLateReturn, lateReturnAllowedForRole }`.
- The return dialog always shows "Bill made N days ago (return window W days)".

### Inside the window (unchanged)
- An item that is not damaged goes back into stock on its original batch (`disposition = 'restocked'`).
- A damaged item stays out of stock (`disposition = 'damaged'`).

### Late return (after the window)
- **Who may do it.** Only a pharmacist or the owner. A cashier gets `403 LATE_RETURN_REQUIRES_PHARMACIST`; in the UI the warning turns red and the confirm button is disabled.
- **Reason.** A reason is required (`lateReturnReason`; the old `ownerOverrideReason` name is still accepted). Without one the API returns `400 LATE_RETURN_REASON_REQUIRED`.
- **Refund.** The customer gets a **full refund**, calculated the same way as an in-window return, including the VAT (part C).
- **No restock.** No stock movement is written. Each returned line becomes one row in the append-only `pending_supplier_returns` table (`status = 'pending'`) with the batch, quantity and unit cost. The return line is stored with `disposition = 'pending_supplier_return'`.
- **COGS is not reversed.** The cost of the original sale stays in COGS, just as for damaged returns.
- **What is recorded.** `sales_returns.is_late_return` and `days_since_sale`, plus a `SALES_RETURN` audit carrying `lateReturnReason` and `pendingSupplierReturnCount`.

### Statuses of a late-returned item

| Status | Meaning | Supplier ledger |
| --- | --- | --- |
| `pending` | Refunded, waiting to be sent back | no entry |
| `sent_to_supplier` | Physically sent; the supplier has not confirmed a credit yet | **no entry** |
| `supplier_credited` | The supplier confirmed a credit note; final | one `return_debit` of the **confirmed amount** |
| `written_off` | Not recoverable (never sent, or refused by the supplier); final | no entry |

### Awaiting supplier return
- **Stock valuation.** `GET /reports/stock-valuation` has two lines that are **not** part of the stock totals, because the units are not sellable:
  - `awaitingSupplierReturn { itemCount, quantity, valueAtCost }`: status `pending`. CSV row "Awaiting supplier return (not in stock)".
  - `awaitingSupplierCredit { itemCount, quantity, valueAtCost }`: status `sent_to_supplier`. CSV row "Sent to supplier - credit not confirmed (not in stock)".
- **List.** `GET /api/v1/supplier-returns/pending?status=pending|sent_to_supplier|supplier_credited|written_off|open|all` (owner and pharmacist; cashier `403`; `open` = pending + sent). It returns the queue with the value at cost, the days each item has waited, the shipment (`supplierReturnNo`) and, once credited, the credited amount and reference. The response carries `pendingCount` and `awaitingCreditCount`.
- **Nav badge.** `GET /api/v1/supplier-returns/pending/count` returns `{ pendingCount, awaitingCreditCount }`. The badge on **Return to Supplier** shows their sum: items still needing an action.

### Resolving a pending item (page: Return to Supplier)

Sending and crediting are two separate steps, because a supplier may credit less than cost, more than cost, or nothing.

**Step 1, "Sent to supplier"** (`POST /supplier-returns/pending/send`; owner or pharmacist)
- **Request:** `{ pendingIds, supplierId, reason, idempotencyKey }`.
- **What it writes:**
  - One `supplier_returns` row (the shipment) with `source = 'pending_queue'`, and its items linked to the pending rows.
  - The pending rows move to `sent_to_supplier` with `sent_at` and `sent_by`.
  - **No supplier ledger entry** and no change to the supplier balance.
- **No stock is deducted**, because the units were never restocked.
- **Errors:**
  - Items from a different supplier: `400 SUPPLIER_MISMATCH`.
  - An item that is not `pending`: `409 ALREADY_RESOLVED`.
  - The business day is closed: `DAY_CLOSED`.
- **Same transaction:** the status changes and the `SUPPLIER_RETURN` audit (`ledgerPosted: false`).
- **Repeat calls:** the same user and key replay the first response; the same key with a different payload returns `409 IDEMPOTENCY_CONFLICT`.

**Step 2, "Supplier credited"** (`POST /supplier-returns/pending/credit`; owner or pharmacist)
- **Request:** `{ supplierReturnId, amount, reference, notes?, idempotencyKey }`.
  - `amount` is the amount on the supplier's credit note: greater than 0, at most 2 dp. It may differ from the value at cost.
  - `reference` (the credit note number) is required.
- **What it writes, in one transaction:**
  - One `supplier_return_credits` row (append-only, one per shipment), holding the amount, the value at cost of the items credited, the reference and the business date.
  - The shipment's `sent_to_supplier` items move to `supplier_credited`.
  - One supplier ledger `return_debit` of **−amount** (`ref_type = 'supplier_return_credit'`), which reduces what the shop owes. Ageing and supplier-invoice allocation apply it FIFO like any other return credit.
  - The `SUPPLIER_RETURN_CREDITED` audit, with amount, value at cost and the difference.
- **Items written off** from the shipment before the credit are not part of it. The value at cost covers only the items still sent.
- **Errors:**
  - Not a queue shipment: `400 NOT_A_QUEUE_RETURN`.
  - Already credited: `409 ALREADY_CREDITED`.
  - Every item was written off: `409 NOTHING_TO_CREDIT`.
  - Closed business day: `DAY_CLOSED`.
- **Repeat calls:** the same user and key replay the first response; a different payload with that key returns `409 IDEMPOTENCY_CONFLICT`.
- **Page.** Filter "Sent, awaiting credit". Each shipment has **Record supplier credit**: the amount is prefilled with the value at cost, and the page shows "Below/Above cost by Rs. x" as the amount changes.

**"Written off"** (`POST /supplier-returns/pending/:id/write-off`; **owner only**)
- Allowed from `pending` (never sent) and from `sent_to_supplier` (the supplier refused it).
- A reason of at least 3 characters is required, otherwise `400 REASON_REQUIRED`. For sent items the page suggests "Supplier refused".
- No money moves: the refund and the original COGS stay as they are, and the supplier balance is unchanged.
- Writes the `PENDING_SUPPLIER_RETURN_WRITTEN_OFF` audit, with `refusedBySupplier` set when the item had been sent.
- Idempotent: writing off an item that is already written off returns `200` with the item unchanged. A credited item returns `409 ALREADY_RESOLVED`.

**Locking (database trigger).**
- The status only moves forward: `pending → sent_to_supplier | written_off`, and `sent_to_supplier → supplier_credited | written_off`.
- `supplier_credited` and `written_off` are final. The send details, the identity columns and the quantity and cost columns cannot be changed.
- Rows cannot be deleted or truncated.
- `pharmacy_app` may UPDATE only the workflow columns. `supplier_return_credits` is append-only: `pharmacy_app` has no UPDATE or DELETE, and triggers block them for every role.
- CHECK constraints tie each status to its fields. For example, `supplier_credited` needs a credit, and `written_off` needs a reason.

---

## B. Loose tablets

- **Pack price is the source of truth.** Each batch stores the MRP of one pack exactly as entered: `batches.pack_price NUMERIC(12,2)`, together with the `batches.pack_size` it refers to. **12 tablets at Rs. 25.00 sell for exactly 25.00**, not 12 × 2.08 = 24.96.
  - `batches.mrp` (per base unit, 2 dp) is still stored. It is derived (pack price ÷ pack size, half-up) and used for display, stock valuation at MRP and legacy lines only.
  - Pack price used at the till = `batches.pack_price` when the batch's pack size equals the product's current pack size. Otherwise (the pack size was changed later) it is MRP × pack size, rounded to 2 dp.
  - Existing batches were backfilled with `pack_price = ROUND(mrp × product pack size, 2)`, so their prices did not change. A batch inserted without a pack price gets the same default from a trigger.
  - Loose price = pack price ÷ pack size, **rounded up** to the next multiple of `loose_price_rounding` (0.50). Example: 25.00 ÷ 12 = 2.0833 gives a loose tablet at **2.50**; 23.40 ÷ 10 = 2.34 gives **2.50**; 20.00 ÷ 10 stays 2.00.
  - The owner can set `products.loose_price` for a product. That price is used as is, with no rounding.
  - Products with pack size 1 have no loose option: setting a loose price on one returns `400 LOOSE_NOT_AVAILABLE`, and changing a product's pack size to 1 clears its loose price.
- **Checkout.** Each line can carry `sellMode: 'pack' | 'loose'`, and `quantity` is in that unit.
  - The server converts to base units (packs × pack size) and allocates FEFO in base units.
  - Pack lines must be whole packs, otherwise `400 FRACTIONAL_PACK_NOT_ALLOWED`.
  - A sale line stores `sell_mode`, `pack_size_snapshot`, `entered_quantity` and `line_no`. `quantity` stays in base units, so stock, COGS, returns and the reports are unchanged.
  - **Exact line amount.** For each cart line the server adds up the exact amount of each FEFO slice (packs × pack price, or loose units × loose price) and rounds **once** per line to 2 dp. Each slice row gets its rounded share, and the last slice takes the remainder. So one 25.00 pack split 5 + 7 over two batches is stored as 10.42 + 14.58 = 25.00.
  - **Stored per sale row:**
    - `gross_amount NUMERIC(12,2)`: the exact amount before discount;
    - `entered_unit_price NUMERIC(12,2)`: the price per pack or per loose unit;
    - `unit_selling_price`, now `NUMERIC(14,4)`: the informational price per base unit (gross ÷ quantity, e.g. 2.0833).
  - **Constraint.** `chk_sale_items_line_total` checks `line_total = gross_amount − discount_amount`. Older rows, where `gross_amount` is NULL, keep `line_total = ROUND(quantity × unit_selling_price − discount, 2)`.
  - **Bill discount and VAT** work on the line totals as before, so they apply to the exact pack price.
  - **Returns** refund from the line totals: proportional, and a return that completes a line refunds the exact remainder. Returning a whole 25.00 pack refunds 25.00.
- **Cost (COGS).** Unit cost was already `NUMERIC(14,4)` everywhere (`batches.cost_price`, `purchase_items.cost_price`, `sale_items.unit_cost_price`, `supplier_return_items.unit_cost`), so no change was needed.
  - COGS is still `ROUND(SUM(quantity × unit_cost_price), 2)`, aggregated once. Example: 15 tablets at 2.0833 = 31.2495 → 31.25.
  - Known limit: 4 dp per unit can drift a cent from the pack cost on large quantities. For example, 12 × 1.6667 = 20.0004 for a 20.00 pack; it rounds back at 2 dp, but 1,000 packs would differ by 0.48.
- **Older clients.** A line **without** `sellMode` keeps the old meaning: the quantity is in base units at the MRP per unit, stored as a pack of 1. Held bills saved before 8c are read as loose lines when the pack size is above 1.
- **GRN.** Goods are still received in packs (packs received × pack size = base units).
  - The GRN form asks for the **MRP per pack** (`packMrp`). The server stores it as `pack_price` and derives `mrp` = pack MRP ÷ pack size (half-up, 2 dp). It warns when the pack MRP is below the pack cost.
  - Older clients may still send `mrp` per unit. Then pack price = mrp × pack size.
  - One of the two is required.
  - The opening-stock import accepts an optional `pack_mrp` column with the same meaning (template `docs/templates/opening_stock.csv`).
- **Purchase maths** (`purchase.routes.ts`) uses `decimal.js` only, with the same rounding as before:
  - quantity = packs × pack size (2 dp);
  - unit cost = pack cost ÷ pack size (half-up, 4 dp);
  - line total = packs × pack cost (half-up, 2 dp);
  - the totals and the supplier balance in 2 dp.
  The API response shape is unchanged (numbers where there were numbers). The only possible difference is where binary floats were wrong. Example: a pack cost of 1.005 × 1 now rounds to 1.01; the float version gave 1.00.
- **POS.**
  - A product with a pack size above 1 shows a **Pack / Loose** toggle in the cart.
  - New lines start as a pack, or as loose when less than one pack is in stock.
  - The "+" button and the stock checks count base units.
- **Receipt.** Lines print as "3 loose" or "1 pack" / "2 packs". The price column shows `enteredUnitPrice`, the exact price per pack or per loose unit that was charged.

---

## C. VAT

- **Product flag.** `products.is_taxable` defaults to `true`. It is a checkbox on the product form and an `is_taxable` CSV column (`true/false/yes/no/1/0`; anything else is a row error) on import and export.
- **Per-line tax.**
  1. The bill discount is shared across lines in proportion to the line totals (the existing rule; the last line takes the remainder).
  2. Tax is worked out on each line **after** its share of the bill discount and rounded half-up to 2 dp **per line**. Exempt lines get 0.
- **Exclusive prices** (`prices_include_tax = false`): line tax = base × rate ÷ 100, and **total = subtotal − discount + tax**.
- **Inclusive prices** (`prices_include_tax = true`): line tax = base × rate ÷ (100 + rate), and **total = subtotal − discount**, because the VAT is already inside the price.
- **What is stored.** The rate and mode in force are saved on the bill (`sales.tax_rate`, `sales.tax_inclusive`), together with the tax per line (`sale_items.tax_amount`) and per bill (`sales.tax_amount`).
- **Totals check.** The `chk_sales_total_calc` constraint checks both formulas.
- **Quote.** `POST /sales/quote` prices the bill on the server. The payment dialog charges that total and shows the VAT line.
- **Returns.**
  - A return refunds the matching VAT. `sales_return_items.line_total` stays **tax-exclusive**, so the Phase 2 reports are unchanged, and the refunded VAT is stored in `sales_return_items.tax_amount`.
  - Refund = line_total + tax_amount.
  - A return that completes a line refunds the exact remainder, so the bill's VAT is refunded to the cent.
- **Reports.**
  - Revenue always **excludes** tax: for inclusive bills the VAT inside the price is subtracted in summary, trend and product reports.
  - The summary adds `taxRefunded` (by return date) and `netTaxCollected = taxCollected − taxRefunded`.
- **Receipt.**
  - Totals: subtotal, discount, VAT (or "VAT x% (incl.)" plus "Total before VAT" when prices include VAT), then the total.
  - Header: shop name, address, phone and "VAT Reg No" come only from `shop_details`; blank fields are not printed.
  - Footer: from `receipt_settings.footer`.

---

## D. Suppliers: credit terms and dues

- **Terms.** `suppliers.credit_days` (default 0) and `suppliers.credit_limit` (NULL = no limit).
  - Only the owner can set them; anyone else gets `403 FORBIDDEN`.
  - A change is audited as `SUPPLIER_TERMS_UPDATED` in the same transaction.
- **Due date.** `purchases.due_date` = purchase date + the supplier's credit days, set by a trigger when it is not given.
  - The owner can send `dueDate` to override it. Another role gets `403`; a date before the purchase date gets `400 INVALID_DUE_DATE`.
  - Existing purchases were backfilled with the purchase date + 0 days.
- **Credit limit at GRN.** If the supplier's balance after the GRN would be over `credit_limit`:
  - `block_over_supplier_limit = false`: the GRN is saved and the response carries `creditLimitWarning` and a `warnings[]` line, which the page shows.
  - `block_over_supplier_limit = true`: `400 SUPPLIER_CREDIT_LIMIT_EXCEEDED`, and nothing is saved.
- **Open invoices (FIFO).**
  - Payments and returns are applied to the oldest invoice first. This is the same allocation as ageing (`allocateLedger`).
  - A supplier opening balance with no ledger row counts as one invoice dated on the supplier's creation date.
- **Status of an open invoice** (Colombo dates, where daysToDue = due date − today):

  | Status | When |
  | --- | --- |
  | `overdue` | daysToDue < 0 |
  | `due_soon` | 0 ≤ daysToDue ≤ 7 |
  | `not_due` | otherwise |

- **Endpoints.**
  - `GET /api/v1/suppliers/:id/dues`: one supplier, used by the **Dues** button.
  - `GET /api/v1/reports/supplier-invoices-due` and `/export.csv`: all suppliers. The CSV export is audited as `REPORT_EXPORTED`. Owner and pharmacist only.
  - `supplier-dues` and the internal monthly report now include `overdueAmount` and `dueIn7DaysAmount`. The dashboard's Supplier dues card shows both totals.

---

## E. Customer opening balances

- **Endpoint.** `POST /api/v1/customers/import-opening-balances` (owner only) accepts JSON `{ csvContent, filename, dryRun, fileHash }` or `text/csv`. Page: **Opening Balances**.
- **Columns:**

  | Column | Required | Rules |
  | --- | --- | --- |
  | `customer_name` | yes | at most 200 characters |
  | `phone` | yes | 6–15 digits, optional `+`; spaces and dashes are removed. It identifies the customer. |
  | `opening_balance` | yes | greater than 0, at most 2 dp |
  | `as_of_date` | yes | a real `YYYY-MM-DD` date, not in the future, not a closed day |
  | `credit_limit` | no | used only when the import creates the customer |

  Template: `docs/templates/customer_opening_balances.csv`.
- **Step 1, dry run.** Returns a preview with the rows, errors by line number and field, warnings, how many customers will be created, the total, and `fileHash`.
- **Step 2, commit.** Send the same file with that `fileHash`.
  - A different file: `409 FILE_CHANGED`.
  - No hash: `400 FILE_HASH_REQUIRED`.
  - A file that was already imported: `200 alreadyImported`, with nothing written again.
- **All or nothing.** On commit the rows are validated again inside the transaction, under an advisory lock. Any error means `422 IMPORT_VALIDATION_FAILED` and nothing is written.
- **Effects:**
  - An unknown phone creates the customer (`CUSTOMER_CREATE` audit). A known phone adds the balance to that customer, with a warning if the names differ.
  - Each customer gets **one** customer-ledger `opening_balance` entry, with `effective_date = as_of_date`. A second one is a row error: "already has an opening balance".
  - One `CUSTOMER_OPENING_BALANCE_CREATED` audit per customer and one `CUSTOMER_OPENING_BALANCES_IMPORTED` audit per file.
- **Ageing** starts from `as_of_date`: customer ageing dates each entry by `COALESCE(effective_date, created date)`.
- **Warnings** do not block the import:
  - The name differs for a known phone.
  - `credit_limit` is ignored for an existing customer.
  - The balance is over the credit limit. A new customer without `credit_limit` gets a limit of 0, so this warning appears.
- **Limits:** 2,000 rows and 5 MB per file.

---

## Privileges (`pharmacy_app`)

- Migration 012 grants only:
  - `pending_supplier_returns`: SELECT, INSERT, and UPDATE on the workflow columns only (`status`, `supplier_return_id`, `sent_at`, `sent_by`, `supplier_credit_id`, `resolution_reason`, `resolved_at`, `resolved_by`);
  - `supplier_return_credits` and `customer_opening_balance_imports`: SELECT and INSERT.
  New columns on existing tables (`batches.pack_price`, `sale_items.gross_amount`, …) are covered by those tables' existing grants.
- **Proof.** `npm run test:grants` resets `pharmacy_test` with **only** the migration grants, without the broad grants that the normal test reset adds.
  - It runs `apps/api/test-grants/` as `pharmacy_app`, covering every Step 8c flow: settings update, product and CSV import with `is_taxable`, supplier terms, GRN with pack MRP and due date, opening-stock import with `pack_mrp`, a loose + pack sale with bill discount and VAT, a hold bill, an in-window return, late returns, the pending list and count, send, credit, write-off (pending and refused), the opening-balance dry run and commit, supplier dues and the reports.
  - It checks that `pharmacy_app` cannot UPDATE or DELETE the append-only tables.
  - At the end it resets `pharmacy_test` again with the usual grants.
- **Append-only protection, as measured by that test:**
  - DELETE is refused by privilege on every append-only table: stock movements, both ledgers, audit logs, payments, return items, supplier return credits and opening-balance imports.
  - UPDATE is refused:
    - by privilege on the Step 8c tables (`supplier_return_credits`, `customer_opening_balance_imports`, and the non-workflow columns of `pending_supplier_returns`);
    - by the existing immutability triggers on the older tables, where migrations 004/005 granted table-wide UPDATE.
  - No DELETE on sales, sale items, batches, purchases, products, customers, suppliers or either returns table.

---

## Open questions for the client

1. **VAT rate and exempt list.** The default rate is 0, and every product is taxable until it is unticked. Which rate applies, and which products are exempt (most medicines in Sri Lanka)? Should shelf prices include VAT?
2. **Loose rounding.** Is "round up to the next Rs. 0.50" right, or should it be Rs. 1.00, or no rounding? Should it apply to every product, or are some loose prices set by hand?
3. **Late returns.** Will suppliers accept returned medicines that a customer has had for over 7 days? If not, those items will mostly be written off.
4. ~~**MRP per tablet has 2 decimals.**~~ Resolved in the fix pass: the pack MRP is stored as entered, so 12 tablets at Rs. 25.00 sell for 25.00.
5. **Supplier credits.** One credit note per shipment is assumed. Does a supplier ever settle one shipment with several credit notes, or several shipments with one note?
