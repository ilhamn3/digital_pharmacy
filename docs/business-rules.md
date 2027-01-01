# Business rules (Steps 8c and 8d)

This page lists the shop's business rules as the system enforces them: what each rule does, where it is set, and which rounding or edge-case choice was made. The Step 8c schema changes are in migration `1700000000012_step8c_client_rules.sql`; the Step 8d ones (supplier credit notes, near-expiry returns) are in `1700000000014_step8d_credit_notes_expiry_returns.sql`.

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
| `supplier_return_window_start_days` | `{ "days": n }` | `90` | G. Near-expiry returns |
| `supplier_return_urgent_days` | `{ "days": n }` | `70` | G. Near-expiry returns |
| `supplier_return_deadline_days` | `{ "days": n }` | `60` | G. Near-expiry returns |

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

**Step 2, "Supplier credited"** (`POST /supplier-returns/pending/credit`; owner or pharmacist). Since Step 8d it also takes returns made from stock (part F).
- **Request:** `{ supplierReturnId, amount, reference, notes?, idempotencyKey }`.
  - `amount` is the amount on the supplier's credit note: greater than 0, at most 2 dp. It may differ from the value at cost.
  - `reference` (the credit note number) is required.
- **What it writes, in one transaction:**
  - One `supplier_return_credits` row (append-only, one per shipment; `credit_note_id` is NULL on this path, see part F), holding the amount, the value at cost of the items credited, the reference and the business date.
  - The shipment's `sent_to_supplier` items move to `supplier_credited`.
  - One supplier ledger `return_debit` of **−amount** (`ref_type = 'supplier_return_credit'`), which reduces what the shop owes. Ageing and supplier-invoice allocation apply it FIFO like any other return credit.
  - The `SUPPLIER_RETURN_CREDITED` audit, with amount, value at cost and the difference.
- **Items written off** from the shipment before the credit are not part of it. The value at cost covers only the items still sent.
- **Errors:**
  - A legacy return that already reduced the balance: `422 ALREADY_POSTED_AT_RETURN`.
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

## F. Supplier credit notes (Step 8d)

Goods go back to a supplier in two ways: late customer returns (part A) and returns made straight from stock, including near-expiry stock (part G). Both now work in two stages, and one credit note can cover several returns of either kind. Pages: **Return to Supplier → Returns from stock** and **→ Credit notes** (owner and pharmacist; a cashier gets `403`).

### Returns from stock: two stages
1. **Creating the return** (`POST /supplier-returns`) takes the units out of stock at once (`supplier_return` movement). It writes **no** supplier ledger entry, so the supplier balance does not change.
2. **Recording the credit**, as a credit note or a single credit, reduces the balance by the amount the supplier **confirmed**. The value at cost and the difference are stored and shown.

| Status | Meaning | Supplier ledger |
| --- | --- | --- |
| `awaiting_credit` | The stock has left; the supplier has not confirmed a credit | no entry |
| `credited` | Covered by a note or a single credit; final | one entry, for the confirmed amount |
| `written_off` | The supplier will not credit it; final | no entry |
| `credited_at_return` | Legacy return (see below); final | posted when the return was created |

- **Legacy returns.** Returns made from stock before Step 8d reduced the balance when they were created. Migration 014 marks them `supplier_returns.credit_mode = 'immediate'`; they can never be credited or written off (`422 ALREADY_POSTED_AT_RETURN`). New returns are `'await_credit'`.
- **Late-return shipments sent before Step 8d** are `'await_credit'`, not `'immediate'`: they never posted to the ledger, so their credit must still be recorded.
- **Write-off** (`POST /supplier-returns/:id/write-off`, **owner only**, reason of at least 3 characters, audited as `SUPPLIER_RETURN_WRITTEN_OFF`).
  - It posts **nothing** to the supplier ledger. The ledger holds what we owe the supplier, and a refused credit does not change that. The cost of the goods is the shop's loss.
  - It applies to the whole return and cannot be undone. The stock does not come back; if the supplier physically sends the goods back, add them with a stock adjustment.
- **Awaiting credit** is shown next to the payable on the Suppliers page and in the supplier ledger: the value at cost of returns of both kinds that are not credited yet. It is **not** deducted from the payable, the credit limit check, the dues or the ageing. It is not in the monthly report.

### Which returns a note can cover
- Late-return shipments (`source = 'pending_queue'`) with at least one item still `sent_to_supplier`.
- Returns from stock (`source = 'stock'`) that are `awaiting_credit`.
- One note can mix both kinds. It can never cover a legacy `'immediate'` return, or one that is already credited or written off.
- Items written off from a shipment before the note are not part of it. The value at cost covers only the items still sent.

### Rules
- **Total.** The amounts per return must add up to the note total exactly, otherwise `422 ALLOCATION_SUM_MISMATCH`. The total may differ from the value at cost; the difference is shown and stored in the audit.
- **One supplier.** Every return must have gone to the note's supplier, otherwise `422 SUPPLIER_MISMATCH`.
- **Number.** Unique per supplier, ignoring upper/lower case and surrounding spaces: `409 DUPLICATE_CREDIT_NOTE`. Two suppliers may use the same number.
- **Date.** The date on the note cannot be in the future (`422 CREDIT_NOTE_DATE_IN_FUTURE`). The ledger entry belongs to today's business date, whatever date is on the note. A closed business day gives `400 DAY_CLOSED`.
- **A return is credited in full, once.** One note may cover many returns, but one return cannot be split over several notes.
- **No edits.** A saved note cannot be changed or deleted, and there is no reversal yet.

### What one note writes, in one transaction
- One `supplier_credit_notes` row and one `supplier_credit_note_allocations` row per return.
- One `supplier_return_credits` row per return, with `credit_note_id` set. The queue page reads this row.
- Late-return items move from `sent_to_supplier` to `supplier_credited`.
- **One** supplier ledger `return_debit` of −total (`ref_type = 'supplier_credit_note'`), whatever the number of returns.
- One `SUPPLIER_CREDIT_NOTE_CREATED` audit with the amounts per return and the balance before and after.

### How it works alongside the single credit
"Record supplier credit" for one shipment (part A, step 2) still works.

| Path | `supplier_return_credits.credit_note_id` | Supplier ledger entry |
| --- | --- | --- |
| Single credit | NULL | one per shipment, `ref_type = 'supplier_return_credit'` |
| Credit note | the note | one per note, `ref_type = 'supplier_credit_note'` |

Both paths insert into `supplier_return_credits`, where `supplier_return_id` is unique. So a return credited by either path is refused by the other with `409 ALREADY_CREDITED`, including when two people save at the same moment. Credits recorded before Step 8d keep their own ledger entry and are not converted.

**Database checks**
- At commit, a trigger checks that a note's allocations add up to its total, that every return is an `'await_credit'` return of the same supplier with a matching credit row, and that the note has exactly one ledger entry. A unique index stops a second one.
- A return ends once: a trigger refuses a credit for a legacy or written-off return, and a write-off for a credited one.
- The ledger refuses a posting at creation for an `'await_credit'` return. An API build from before Step 8d therefore fails to create stock returns on the new schema, so **deploy the API together with migration 014**.
- `credit_mode` and `source` of a return cannot change. The note and write-off tables are append-only.
- Migration 014 refuses to roll back once a new stock return or a credit note exists, because the old schema could not tell which returns had already reduced the balance.

---

## G. Near-expiry supplier returns: 90 / 70 / 60 (Step 8d)

Suppliers take stock back only until some days before it expires. The system lists what to send back and when. Page: **Return to Supplier → Expiring soon** (owner and pharmacist).

### Groups
Days left = expiry date − today's Asia/Colombo date. With the default settings:

| Group | Days left | Meaning |
| --- | --- | --- |
| (not listed) | more than 90 | Nothing to do yet |
| Return window | 71 to 90 | The supplier accepts it |
| Urgent | 60 to 70 | Few days left; day 60 is the last day to return it |
| Past return deadline | 1 to 59 | The supplier no longer accepts it: sell first or write off |
| Expired | 0 or less | Write off in Stock & Expiry |

- Only active batches with stock are listed.
- **Selling is not affected** by the return window. Only the last group, Expired, cannot be sold (part H).
- **The expiry date itself (day 0)** counts as expired here, at the till and in every report: they all use the rule in part H.

### Settings
- The owner sets the three numbers in **Settings**. They must satisfy start > urgent ≥ deadline ≥ 1, otherwise `400 INVALID_RETURN_WINDOW`. Each change is audited.
- Each number is saved on its own, and every step must be valid. The page saves them in an order that works. A client that calls the API directly must do the same.

### Supplier override
- The owner can set a supplier's own deadline and window start (`returnDeadlineDays`, `returnWindowStartDays`) on the supplier form. An empty field uses the global setting. Anyone else who sends them gets `403 FORBIDDEN`.
- The start must be greater than the deadline after the global values fill the empty fields, otherwise `400 INVALID_RETURN_WINDOW`.
- There is no separate urgent number per supplier. It keeps the global gap: urgent = supplier deadline + (global urgent − global deadline), and never more than start − 1. Example: with the defaults, a supplier deadline of 30 gives urgent from 40.
- If a later change to the global settings would leave a supplier's start at or below its deadline, the start is treated as deadline + 1.
- A batch without a supplier (opening stock) uses the global settings and is marked "supplier missing".

### Returning a batch from the list
- **Create supplier return** makes a return from stock (part F): the stock leaves now, and the supplier balance goes down when the credit note is recorded. The dialog says so.
- A batch shows a marker while units from it are in a return that is not finished: in the late-return queue, or returned from stock and awaiting credit.

### Alerts
- **Badge** on **Return to Supplier** ("n exp"): batches in the return window plus urgent ones.
- **Banner** after login when there are urgent batches. It can be dismissed until the next login, and comes back earlier if more batches become urgent.
- **Stock valuation** has `expiryReturnWindow`. Those units are still in stock and in the totals.
- **Weekly email (not built).** The data is ready at `GET /api/internal/reports/expiry-alerts`; see `docs/phase-3-expiry-alerts-contract.md`.

---

## H. What may be sold (expiry)

### The rule
- **A batch is not sold on its expiry date.** Its last selling day is the day before. This holds for every role; there is no override.
- Stock may be sold or dispensed only when the batch is active, has stock, and `expiry date ≥ today + max(1, minimum shelf life)`.
- "Today" is the Asia/Colombo date, whatever the server's time zone. The change happens at Colombo midnight.
- The minimum shelf life is `inventory_settings.min_sellable_shelf_life_days` (default 0). For example, 30 means a batch needs at least 30 days left.
- The rule is written once, in `apps/api/src/services/sellable-stock.service.ts`. Do not write an expiry comparison anywhere else. It is used by:
  - sales and quotes, by the pack and loose;
  - held bills, when held and when resumed;
  - the stock shown as available: product list, product page, catalogue export, low stock, and the expiring and expired lists;
  - the slow-mover, inventory-risk and stock-valuation reports, and the near-expiry list (part G);
  - the development sales-history seed.

### What the till shows
- **FEFO skips a batch:** the cart and the payment dialog name the skipped batch and the later batch used instead.
- **Only refused stock is left:** the till names the batch and why it cannot be sold, and adds nothing to the cart. The API returns `400 INSUFFICIENT_STOCK` with `skippedBatches`.
- No cost or supplier data is in these messages, so a cashier may see them.

### Stock counts and value
- `totalStock` is what can be sold. `expiredQuantity` and `shortShelfLifeQuantity` (not expired, but under the minimum shelf life) are separate and never overlap with it.
- Expired stock **stays in the stock value** until it is written off. Stock valuation shows it as `expiredValueAtCost`.
- An **expired write-off** is accepted from the expiry date itself, so no batch is stuck unsellable and unwritable. Before that date it gets `400 BATCH_NOT_EXPIRED`.

### Month-only expiry (EXP 12/2026)
- A month is stored as its **last day**: 12/2026 becomes 2026-12-31.
- So the **last selling day of a month-only batch is the day before the stored date**: 30 December 2026 in this example. This is an intentional safety margin, decided by the owner. The system does not record which batches were entered as a month.
- The GRN screen, the GRN API, the product CSV and the opening-stock CSV all follow the same rule:

| Accepted | Refused, with an error on that row |
| --- | --- |
| `2026-12-31` | `12/26`, `Dec 26` (two-digit year) |
| `12/2026`, `12-2026`, `2026-12` | `01/12/2026`, `31/12/2026` (day and month order unclear) |
| `Dec 2026`, `December 2026` | `2026-02-30`, `13/2026`, and anything else |

- Years must be between 2000 and 2099. Nothing is guessed.
- Before this rule the product CSV import guessed unknown formats: `12/26` became a date in 2001, and on a server set to Colombo time `Dec 2026` became 30 November 2026. Batches imported then may hold a wrong expiry date.

---

## Privileges (`pharmacy_app`)

- Migration 012 grants only:
  - `pending_supplier_returns`: SELECT, INSERT, and UPDATE on the workflow columns only (`status`, `supplier_return_id`, `sent_at`, `sent_by`, `supplier_credit_id`, `resolution_reason`, `resolved_at`, `resolved_by`);
  - `supplier_return_credits` and `customer_opening_balance_imports`: SELECT and INSERT.
  New columns on existing tables (`batches.pack_price`, `sale_items.gross_amount`, …) are covered by those tables' existing grants.
- Migration 014 grants SELECT and INSERT on `supplier_credit_notes`, `supplier_credit_note_allocations` and `supplier_return_write_offs`, and nothing else. Its new columns on `suppliers`, `supplier_returns` and `supplier_return_credits` are covered by those tables' existing grants.
- **Proof.** `npm run test:grants` resets `pharmacy_test` with **only** the migration grants, without the broad grants that the normal test reset adds.
  - It runs `apps/api/test-grants/` as `pharmacy_app`, covering every Step 8c flow: settings update, product and CSV import with `is_taxable`, supplier terms, GRN with pack MRP and due date, opening-stock import with `pack_mrp`, a loose + pack sale with bill discount and VAT, a hold bill, an in-window return, late returns, the pending list and count, send, credit, write-off (pending and refused), the opening-balance dry run and commit, supplier dues and the reports. For Step 8d it also covers a credit note, a return from stock with its credit and write-off, and the near-expiry endpoints.
  - It checks that `pharmacy_app` cannot UPDATE or DELETE the append-only tables.
  - At the end it resets `pharmacy_test` again with the usual grants.
- **Append-only protection, as measured by that test:**
  - DELETE is refused by privilege on every append-only table: stock movements, both ledgers, audit logs, payments, return items, supplier return credits, supplier credit notes and their allocations, supplier return write-offs, and opening-balance imports.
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
5. **Supplier credits.** Several shipments on one note: done in Step 8d (part F). Still open: does a supplier ever settle **one** shipment with several credit notes? That is not supported.
6. ~~**Near-expiry returns.**~~ Resolved: returns from stock wait for the supplier's credit, like late customer returns (part F).
7. ~~**Selling on the expiry date.**~~ Resolved: a batch is not sold on its expiry date (part H).
