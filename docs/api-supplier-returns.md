# Supplier returns, credit notes and near-expiry stock API (Step 8d)

Endpoints for returning stock to a supplier, for recording one supplier credit note against several returns, and for listing stock that should go back to the supplier before it expires. The rules behind them are in `docs/business-rules.md`, parts F and G.

All endpoints need an access token and the owner or pharmacist role; a cashier gets `403`. Writing off a return is owner only. Money and quantities are 2-decimal strings (`unitCost` has 4 decimals). Dates are Asia/Colombo `YYYY-MM-DD`.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/api/v1/supplier-returns` | Return stock to a supplier (stage 1) |
| `GET` | `/api/v1/supplier-returns` | List returns with their credit status |
| `POST` | `/api/v1/supplier-returns/:id/write-off` | Close a return from stock the supplier will not credit |
| `POST` | `/api/v1/supplier-returns/pending/credit` | Credit one return on its own (stage 2) |
| `GET` | `/api/v1/supplier-returns/creditable?supplierId=` | Returns waiting for a credit from one supplier |
| `POST` | `/api/v1/supplier-credit-notes` | Record a credit note |
| `GET` | `/api/v1/supplier-credit-notes` | List credit notes |
| `GET` | `/api/v1/supplier-credit-notes/:id` | One credit note |
| `GET` | `/api/v1/supplier-returns/expiring` | Near-expiry and expired batches |
| `GET` | `/api/v1/supplier-returns/expiring/summary` | Counts for the badge and banner |

The values in the examples are illustrative.

## 1. Credit notes

### `GET /supplier-returns/creditable?supplierId=<uuid>`

Returns with no credit yet, oldest first: late-return shipments (`source` `pending_queue`) and returns from stock (`stock`). `supplierId` is required.

```json
{
  "supplierId": "6f0c...",
  "totalValueAtCost": "20.00",
  "returns": [
    {
      "supplierReturnId": "a1b2...", "returnNo": "SRET-20270101-0001", "source": "stock", "sentDate": "2027-01-01",
      "reason": "Late return", "valueAtCost": "10.00",
      "items": [{ "productName": "Panadol 500mg", "batchNo": "B12", "quantity": "2.00", "valueAtCost": "10.00" }]
    }
  ]
}
```

### `POST /supplier-credit-notes`

```json
{
  "supplierId": "6f0c...",
  "creditNoteNumber": "CN-1042",
  "creditNoteDate": "2026-12-30",
  "totalAmount": "18.50",
  "notes": "Optional, up to 500 characters",
  "allocations": [
    { "supplierReturnId": "a1b2...", "amount": "10.00" },
    { "supplierReturnId": "c3d4...", "amount": "8.50" }
  ],
  "idempotencyKey": "one key per form, up to 100 characters"
}
```

Amounts are greater than 0 with at most 2 decimals. A note covers 1 to 200 returns of either kind, each listed once.

Returns `201 { message, creditNote }`. Sending the same key and body again returns `200` with the same note and writes nothing.

```json
{
  "message": "Supplier credit note recorded",
  "creditNote": {
    "id": "9e8d...", "supplierId": "6f0c...", "supplierName": "ABC Pharma",
    "creditNoteNumber": "CN-1042", "creditNoteDate": "2026-12-30",
    "totalAmount": "18.50", "valueAtCost": "20.00", "difference": "-1.50",
    "notes": null, "businessDate": "2027-01-01", "createdBy": "admin", "createdAt": "2027-01-01T05:10:00.000Z",
    "allocations": [
      { "supplierReturnId": "a1b2...", "returnNo": "SRET-20270101-0001", "source": "stock", "returnDate": "2027-01-01",
        "allocatedAmount": "10.00", "valueAtCost": "10.00", "difference": "0.00" },
      { "supplierReturnId": "c3d4...", "returnNo": "SRET-20270101-0002", "source": "pending_queue", "returnDate": "2027-01-01",
        "allocatedAmount": "8.50", "valueAtCost": "10.00", "difference": "-1.50" }
    ]
  }
}
```

| Status | `error` | When |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | Missing or malformed field, or a return listed twice |
| `400` | `DAY_CLOSED` | Today's business day is closed |
| `404` | `NOT_FOUND` | A return does not exist |
| `409` | `IDEMPOTENCY_CONFLICT` | The key was used with a different body |
| `409` | `ALREADY_CREDITED` | A return already has a credit, from a note or a single credit |
| `409` | `NOTHING_TO_CREDIT` | A return, or every item of it, was written off |
| `409` | `DUPLICATE_CREDIT_NOTE` | This supplier already has a note with that number (case and outer spaces ignored) |
| `422` | `ALLOCATION_SUM_MISMATCH` | The amounts do not add up to `totalAmount` |
| `422` | `SUPPLIER_MISMATCH` | A return went to another supplier |
| `422` | `ALREADY_POSTED_AT_RETURN` | A legacy return that reduced the balance when it was created |
| `422` | `CREDIT_NOTE_DATE_IN_FUTURE` | The note date is after today |

Any error leaves nothing written.

### `GET /supplier-credit-notes`

Optional filters: `supplierId`, `from`, `to` (the date on the note, both inclusive), `limit` (1–200, default 50), `offset`. Newest note date first. Returns `{ total, limit, offset, creditNotes: [...] }`, where each note has the shape above.

### `GET /supplier-credit-notes/:id`

Returns `{ creditNote }`, or `404 NOT_FOUND`.

### Changes to existing responses

- The queue items and supplier return details now include `creditNoteId`. It is null when the credit was recorded on its own.
- `GET /supplier-returns/pending/count` also returns `stockReturnsAwaitingCredit`.
- `GET /suppliers`, `/suppliers/:id` and `/suppliers/:id/ledger` include `awaitingCredit: { returnCount, valueAtCost }`: returns the supplier has not credited yet, at cost. `outstandingBalance` does not include it.

## 2. Returns from stock

### `POST /supplier-returns`

The request is unchanged: `{ supplierId, originalPurchaseId?, reason, items: [{ batchId, quantity, unitCost? }], idempotencyKey? }`. The stock leaves at once. **Changed in Step 8d:** the supplier balance does not move until the credit is recorded.

Returns `201 { message, supplierReturn }`. Every supplier return in the API now carries:

| Field | Value |
| --- | --- |
| `source` | `stock` or `pending_queue` |
| `creditMode` | `await_credit`, or `immediate` for legacy returns |
| `creditStatus` | `awaiting_credit`, `credited`, `written_off`, or `credited_at_return` for legacy returns |
| `totalAmount` | Value at cost of what was returned, not the credit |
| `credit` | `{ id, amount, valueAtCost, difference, reference, creditNoteId, notes, businessDate, createdAt }` or null |
| `writeOff` | `{ reason, valueAtCost, businessDate, writtenOffBy }` or null. Returns from stock only. |

### `GET /supplier-returns`

Optional filters: `supplierId`, `source`, `creditStatus`, `limit` (1–200; all when left out), `offset`. Newest first. Returns `{ total, supplierReturns }`.

### `POST /supplier-returns/pending/credit`

Credits **one** return of either kind: `{ supplierReturnId, amount, reference, notes?, idempotencyKey }`. Despite the path it also takes returns from stock. Errors are those of the credit note, except the ones about totals, suppliers, note numbers and note dates.

### `POST /supplier-returns/:id/write-off`

Owner only. Body `{ reason }`, at least 3 characters. Returns `200 { message, supplierReturn }`; repeating it gives the same return. It posts nothing to the supplier ledger.

| Status | `error` | When |
| --- | --- | --- |
| `400` | `REASON_REQUIRED` / `DAY_CLOSED` | No usable reason / today's business day is closed |
| `403` | standard RBAC error | Not the owner |
| `404` | `NOT_FOUND` | No such return |
| `409` | `ALREADY_CREDITED` | The return has a credit |
| `422` | `ALREADY_POSTED_AT_RETURN` | Legacy return |
| `422` | `NOT_A_STOCK_RETURN` | Late-return items are written off one by one (`/supplier-returns/pending/:id/write-off`) |

## 3. Near-expiry stock

### `GET /supplier-returns/expiring`

| Parameter | Detail |
| --- | --- |
| `group` | `return_window`, `urgent`, `past_deadline` or `expired`. Default: all. |
| `supplierId` | A supplier id, or `none` for batches without a supplier |
| `limit`, `offset` | `limit` 1–500, default 100 |

Soonest expiry first. `groups` always covers every group for the chosen supplier; `group` and paging change only `total` and `items`.

```json
{
  "asOf": "2027-01-01",
  "settings": { "startDays": 90, "urgentDays": 70, "deadlineDays": 60 },
  "groups": {
    "return_window": { "batchCount": 1, "quantity": "10.00", "valueAtCost": "50.00" },
    "urgent": { "batchCount": 1, "quantity": "10.00", "valueAtCost": "50.00" },
    "past_deadline": { "batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00" },
    "expired": { "batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00" }
  },
  "total": 2, "limit": 100, "offset": 0,
  "items": [
    {
      "batchId": "b7f1...", "batchNo": "B65", "productId": "d2a9...", "productName": "Panadol 500mg",
      "expiryDate": "2027-03-07", "daysToExpiry": 65, "group": "urgent", "daysToReturnDeadline": 5,
      "quantity": "10.00", "unitCost": "5.0000", "valueAtCost": "50.00",
      "supplierId": "6f0c...", "supplierName": "ABC Pharma", "supplierMissing": false,
      "usesSupplierOverride": false, "window": { "startDays": 90, "urgentDays": 70, "deadlineDays": 60 },
      "supplierReturnOpen": false, "quantityAlreadyReturned": "0.00"
    }
  ]
}
```

- `settings` is the global window; `window` is the one used for that batch.
- `daysToReturnDeadline`: 0 is the last day the supplier accepts it, and it is negative after that.
- `supplierReturnOpen`: units of this batch are in a return that is not finished: in the late-return queue, or returned from stock and awaiting credit.
- `quantityAlreadyReturned`: units already returned straight from this batch's stock.

### `GET /supplier-returns/expiring/summary`

Returns `{ asOf, settings, groups, badgeCount, urgentCount }` with the same `settings` and `groups` as above. `badgeCount` is return window plus urgent.

### Settings

`PUT /api/v1/settings/:key` (owner) with `{ "value": { "days": n } }` for `supplier_return_window_start_days`, `supplier_return_urgent_days` or `supplier_return_deadline_days`. A value that breaks start > urgent ≥ deadline ≥ 1 gets `400 INVALID_RETURN_WINDOW`.
