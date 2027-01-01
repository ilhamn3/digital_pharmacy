# Expiry alerts data contract (Step 8d)

> **Status:** the API endpoint exists. Nothing in `apps/agent` calls it yet: the weekly email and its Pydantic schemas are still to be built.
> **Scope:** `GET /api/internal/reports/expiry-alerts`. The monthly contract (`docs/phase-3-report-contract.md`) is unchanged.

## 1. Endpoint

- **Request:** `GET /api/internal/reports/expiry-alerts` with `Authorization: Bearer <AGENT_SERVICE_TOKEN>`. It takes **no** query parameters; any parameter gets `400 VALIDATION_ERROR`.
- **Access:** the same token, private-network check and rate limit (30 requests a minute, shared with the monthly report) as `docs/api-reports.md` section 8.1.
- **Audit:** every successful call writes `INTERNAL_REPORT_ACCESSED` with entity id `expiry-alerts`. If the audit write fails, the request fails.
- **Caching:** `Cache-Control: no-store`.

| Status | `error` |
| --- | --- |
| `400` | `VALIDATION_ERROR` |
| `401` | `UNAUTHORIZED` |
| `403` | `FORBIDDEN` (not loopback or a private network) |
| `429` | `RATE_LIMIT_EXCEEDED` |
| `500` | `INTERNAL_ERROR` |
| `503` | `INTERNAL_API_DISABLED` (token not configured) |

## 2. Response

Every field is always present. Names are camelCase, except the values of `items[].group`. Money and quantities are 2-decimal strings; counts and days are integers.

| Field | Type | Notes |
| --- | --- | --- |
| `asOf` | date string | Today in Asia/Colombo |
| `currency` | `"LKR"` | |
| `timezone` | `"Asia/Colombo"` | |
| `settings` | `{ startDays, urgentDays, deadlineDays }` | The global window (default 90 / 70 / 60). A supplier can have its own, so do not recompute groups from these. |
| `groups` | `{ returnWindow, urgent, pastDeadline, expired }` | Each `{ batchCount, quantity, valueAtCost }`. Covers **all** batches, including those not in `items`. |
| `itemLimit` | integer | Always 50 |
| `totalItems` | integer | Number of batches in all groups. When it is above `itemLimit`, say in the email that the list is cut. |
| `items` | array, at most 50 | See below |

`items[]`:

| Field | Type | Notes |
| --- | --- | --- |
| `group` | `"urgent"`, `"return_window"`, `"past_deadline"` or `"expired"` | |
| `productName`, `batchNo` | string | |
| `expiryDate` | date string | |
| `daysToExpiry` | integer | 0 or negative when expired |
| `daysToReturnDeadline` | integer | 0 = last day to return; negative once past |
| `quantity`, `valueAtCost` | decimal string | |
| `supplierName` | string or null | Null for opening stock without a supplier |
| `supplierReturnOpen` | boolean | Units of this batch are in a supplier return that is not finished (late-return queue, or returned from stock and awaiting credit) |

**Order:** urgent, return window, past deadline, expired. The first two are sorted by days left to the supplier's deadline, the others by days to expiry. So old expired stock never pushes returnable stock off the list.

**Privacy.** No customer data and no patient or doctor names. Supplier **names** are included, because the alert has to say where the stock goes; supplier ids, phones and balances are not. The monthly report still contains no supplier rows.

## 3. Example

Illustrative values.

```json
{
  "asOf": "2027-01-01",
  "currency": "LKR",
  "timezone": "Asia/Colombo",
  "settings": { "startDays": 90, "urgentDays": 70, "deadlineDays": 60 },
  "groups": {
    "returnWindow": { "batchCount": 1, "quantity": "10.00", "valueAtCost": "50.00" },
    "urgent": { "batchCount": 1, "quantity": "10.00", "valueAtCost": "50.00" },
    "pastDeadline": { "batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00" },
    "expired": { "batchCount": 0, "quantity": "0.00", "valueAtCost": "0.00" }
  },
  "itemLimit": 50,
  "totalItems": 2,
  "items": [
    { "group": "urgent", "productName": "Panadol 500mg", "batchNo": "B65", "expiryDate": "2027-03-07",
      "daysToExpiry": 65, "daysToReturnDeadline": 5, "quantity": "10.00", "valueAtCost": "50.00",
      "supplierName": "ABC Pharma", "supplierReturnOpen": false },
    { "group": "return_window", "productName": "Amoxil 250mg", "batchNo": "B85", "expiryDate": "2027-03-27",
      "daysToExpiry": 85, "daysToReturnDeadline": 25, "quantity": "10.00", "valueAtCost": "50.00",
      "supplierName": null, "supplierReturnOpen": false }
  ]
}
```

## 4. For whoever builds the email

- Mirror the schema with `extra="forbid"` as the monthly schemas do. Any later field is then a coordinated change on both sides.
- The endpoint only reads. It does not record that an alert was sent, so sending twice has to be prevented in the agent.
- The groups and their edge cases are in `docs/business-rules.md`, part G.
