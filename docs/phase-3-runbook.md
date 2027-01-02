# Phase 3 Runbook: AI Reporting Agent, PDF Reports, and Monthly Email

> **Spec reference:** `docs/phase-3-agent-email.md` (§11, §12, §13, §15, §17)
> **Related docs:** `docs/phase-3-report-contract.md`, `docs/phase-3-expiry-alerts-contract.md`, `docs/phase-3-email-dns.md`
> **Business defaults:** Currency `LKR`, Timezone `Asia/Colombo`, Monthly schedule `days 1–5 at 06:00 Asia/Colombo` (retry until sent), Weekly expiry alert `Mondays at 08:00 Asia/Colombo`

---

## 1. Architecture Overview

Phase 3 runs as a dedicated Python FastAPI service (`apps/agent`) alongside the Node/Express API (`apps/api`), React frontend (`apps/web`), and PostgreSQL 16 (`db/migrations`).

**Core invariant:** All financial and inventory figures are computed by Phase 2 SQL services in `apps/api`. Python never executes financial SQL. The configured LLM (`gemini` | `anthropic` | `openai_compatible`) receives only sanitized, aggregated JSON and writes business commentary that is strictly validated against the source numbers (capped at 3 attempts per report) before delivery.

**Accounting & stock semantics (Step 8d / #26):** Supplier dues fall when a supplier credit note is recorded, not when goods are returned; stock that expires today counts as expired; expired stock is excluded from available stock but included in stock value.

```text
APScheduler (Monthly: days 1–5, 06:00 Asia/Colombo + startup missed-run check) ──┐
APScheduler (Weekly Expiry Alerts: Mondays, 08:00 Asia/Colombo, no LLM) ─────────┤
Owner UI (/monthly-reports)                                                      │
  └─► Node /api/v1/report-jobs/* (owner-only JWT + rate limit + audit) ──────────┤
                                                                                 ▼
                                 apps/agent (FastAPI, internal Docker network only)
                                 ├─ POST /jobs/monthly | POST /jobs/test | GET /reports/{id}/pdf
                                 ├─ POST /jobs/expiry-alerts | POST /jobs/expiry-alerts/test
                                 │
                                 ├─► HttpReportDataSource / HttpExpiryAlertsDataSource (Bearer AGENT_SERVICE_TOKEN)
                                 │     └─► Node GET /api/internal/reports/monthly & /expiry-alerts
                                 │
                                 ├─► InsightGenerator (gemini | anthropic | openai_compatible, max 3 attempts)
                                 │     └─► Numeric Validator (exact/rounded/scaled + direction check) ─► Fallback
                                 │
                                 ├─► ReportPdfGenerator (WeasyPrint + Jinja2 + inline SVG + Noto Sans/Sinhala/Tamil)
                                 │     └─► Page footer on every page (AI disclaimer vs no-AI-insights fallback)
                                 │     └─► Persisted to /data/reports/YYYY-MM/<id>.pdf (< 5 MB, SHA-256)
                                 │
                                 ├─► EmailDeliveryService (Resend API + Idempotency-Key + 3× retry backoff)
                                 │     └─► Monthly report, Day-5 failure notice, Weekly expiry alert (skips if 0 items)
                                 │
                                 ├─► HttpAuditClient (Bearer AGENT_SERVICE_TOKEN)
                                 │     └─► Node POST /api/internal/audit (REPORT_GENERATED/SENT/SEND_FAILED)
                                 │
                                 └─► PostgresReportLogRepository (role: pharmacy_agent)
                                       ├─ SELECT on settings (shop name, report_recipients)
                                       ├─ SELECT/INSERT/UPDATE on report_logs
                                       └─ pg_try_advisory_lock (per month & per ISO week)
```

### Scheduler Persistence, Retries & Missed-Run Recovery
- **Monthly report (`day="1-5", hour=6, minute=0, timezone="Asia/Colombo"`):** Runs on the 1st of each month at 06:00 Colombo time. If a run fails, it automatically retries daily at 06:00 on days 2–5 using the same PostgreSQL advisory lock and idempotency check (once sent, remaining days skip with `skipped_already_sent`). If the final retry on day 5 still fails, the agent emails a short failure notice to `report_recipients` with the redacted error and instructions to retry from `/monthly-reports`.
- **Weekly expiry alerts (`day_of_week="mon", hour=8, minute=0, timezone="Asia/Colombo"`):** Consumes `GET /api/internal/reports/expiry-alerts` (no LLM; numbers & table only), uses a weekly PostgreSQL advisory lock and durable file-backed idempotency marker on `/data/reports/expiry-alerts/`, and sends **no email** when there are zero batches across `return_window`, `urgent`, `past_deadline`, and `expired`.
- **Missed-run recovery:** On startup (when `SCHEDULER_ENABLED=true`), if the current `Asia/Colombo` time is on or after the 1st at `06:00` and no non-test `sent` row exists in `report_logs` for the previous completed Colombo calendar month, the agent automatically triggers that missed month.
- **Concurrency safety:** Every monthly and weekly run acquires a non-blocking PostgreSQL session advisory lock (`pg_try_advisory_lock`), preventing overlapping runs if the scheduler and a manual owner trigger fire simultaneously.

---

## 2. Environment Variables & Production Go-Live

Never commit real secrets to Git. Inject secrets only through environment variables or a secret manager. See `.env.production.example` for the production template.

### Agent Service (`apps/agent`)

| Variable | Required | Default | Description |
|---|---|---|---|
| `APP_ENV` | No | `development` | `development`, `test`, or `production`. |
| `SHOP_TZ` | No | `Asia/Colombo` | Calendar timezone for monthly/weekly boundaries and scheduler triggers. |
| `NODE_API_INTERNAL_URL` | **Yes** | *(empty)* | Internal URL of Node API (e.g. `http://api:4000` in Docker). |
| `AGENT_SERVICE_TOKEN` | **Yes** | *(empty)* | Shared bearer token (min 32 chars) matching `apps/api`. Generate with `openssl rand -hex 32`. |
| `AGENT_DATABASE_URL` | **Yes** | *(empty)* | Postgres DSN using the restricted `pharmacy_agent` role (`postgres://pharmacy_agent:<pw>@postgres:5432/pharmacy_pos`). |
| `LLM_ENABLED` | No | `true` | Set to `false` to disable all external LLM calls and always send numbers-only reports. |
| `LLM_PROVIDER` | No | `gemini` | Active LLM backend: `gemini`, `anthropic`, or `openai_compatible` (NVIDIA NIM, Groq, OpenRouter, self-hosted). |
| `LLM_ALLOW_FREE_TIER_DATA` | **Production** | `false` | Safety gate: in `APP_ENV=production` with `LLM_ENABLED=true`, the agent **refuses to start** while `false`. Confirm a paid, billed key is used and set `true` (or set `LLM_ENABLED=false`). |
| `LLM_BASE_URL` | `openai_compatible` | *(empty)* | Base URL for OpenAI-compatible `/chat/completions` endpoints (e.g. `https://integrate.api.nvidia.com/v1`, `https://api.groq.com/openai/v1`, `https://openrouter.ai/api/v1`). |
| `LLM_API_KEY` | Provider key | *(empty)* | Generic API key (required for `openai_compatible`; optional override for `gemini`/`anthropic`). |
| `LLM_MODEL` | Provider model | *(empty)* | Pinned model name (required for `openai_compatible`; optional override for `gemini`/`anthropic`). Logged on every `report_logs` row. |
| `GEMINI_API_KEY` / `GEMINI_MODEL` | `gemini` | `gemini-3.5-flash-lite` | Google Gemini API key and default pinned model. |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` | `anthropic` | `claude-sonnet-4-20250514` | Anthropic API key and default pinned model. |
| `LLM_TIMEOUT_S` | No | `60` | Per-request timeout in seconds (`>0` and `<=600`). Retries are strictly capped at **3 total attempts per report**. |
| `LLM_MAX_TOKENS` | No | `4096` | Maximum output tokens per LLM call (`256`–`64000`). |
| `EMAIL_PROVIDER_KEY` | **Yes** | *(empty)* | Resend API key (`re_...`). |
| `EMAIL_FROM` | **Yes** | *(empty)* | Verified sender address, e.g. `Colombo Care Pharmacy <reports@reports.pharmacy.lk>`. |
| `EMAIL_SEND_MODE` | No | `individual` | `individual` (one email per recipient; partial failures do not block others) or `to_cc`. |
| `REPORTS_DIR` | No | `/data/reports` | Mounted persistent Docker volume (`report_data:/data/reports`) for generated PDFs and weekly expiry-alert idempotency markers. |
| `SCHEDULER_ENABLED` | No | `false` in `.env*.example` & `docker-compose.yml` | Must remain `false` in production until the go-live checklist below is completed. |

> **Data Privacy & Paid-Key Policy (`LLM_ALLOW_FREE_TIER_DATA`):**
> Free or trial LLM tiers (such as unpaid Google AI Studio or free-tier OpenRouter/Groq endpoints) may review/train on submitted prompts or forbid production use. Only **paid, billed API keys** are permitted for real pharmacy data. In `APP_ENV=production` with `LLM_ENABLED=true`, the agent refuses to boot unless `LLM_ALLOW_FREE_TIER_DATA=true` explicitly acknowledges that a paid production key is configured (otherwise set `LLM_ENABLED=false` for numbers-only reports).

### Production Go-Live Steps for the Scheduler
1. Deploy with `APP_ENV=production` and **`SCHEDULER_ENABLED=false`** (the default in `.env.production.example` and `docker-compose.yml`).
2. Confirm `LLM_ENABLED=false` OR a paid LLM key is configured with `LLM_ALLOW_FREE_TIER_DATA=true`, and verify `/ready` returns `200 ready`.
3. Sign in as an **Owner**, open `/monthly-reports`, add and **Save Recipients** (`report_recipients`).
4. Run a test monthly report via **Send Test to Me** (or `POST /jobs/test`) and a test expiry alert via **Send Expiry Test to Me** (or `POST /jobs/expiry-alerts/test`). Verify in a real inbox that SPF, DKIM, and DMARC pass, Sinhala/Tamil product names render cleanly on a phone, and the PDF page footer shows the expected AI or no-AI disclaimer on every page.
5. Set **`SCHEDULER_ENABLED=true`** in the production `.env` and restart the agent container:
   ```bash
   docker compose up -d --no-deps agent
   ```

### Node API (`apps/api`) — Phase 3 Additions

| Variable | Required | Default | Description |
|---|---|---|---|
| `AGENT_SERVICE_TOKEN` | **Yes** | *(empty)* | Must match `apps/agent`'s `AGENT_SERVICE_TOKEN` (min 32 chars). If empty or < 32 chars, `/api/internal/*` returns HTTP `503 INTERNAL_API_DISABLED`. |
| `AGENT_INTERNAL_URL` | **Yes** | `http://localhost:8000` | Internal URL of the agent container (`http://agent:8000` in Docker Compose). Used by `/api/v1/report-jobs/*` proxy routes. |
| `INTERNAL_API_ALLOW_PUBLIC` | No | `false` | Leave `false` in production so `/api/internal/*` only accepts loopback and RFC-1918/ULA private network IPs. |
| `AGENT_DB_PASSWORD` | Setup only | `pharmacy_agent_pass` | Used by `db/scripts/setup-app-role.ts` to configure the `pharmacy_agent` PostgreSQL role password. |

---

## 3. Database Role & Least-Privilege Security

Migration `db/migrations/1700000000013_phase3_report_logs.sql` creates:
- Table `report_logs` with columns `id`, `period_month`, `status` (`pending` | `generated` | `sent` | `failed`), `recipients`, `recipients_hash`, `llm_model`, `validation_passed`, `fallback_used`, `pdf_path_or_hash`, `error`, `token_usage`, `forced`, `is_test`, `created_at`, `sent_at`.
- Partial unique index `uq_report_logs_period_recipients_sent` on `(period_month, recipients_hash) WHERE status = 'sent' AND is_test = FALSE`.
- Setting `report_recipients` initialized to `[]` in `settings`.
- Database role **`pharmacy_agent`** with strictly minimal grants:
  - `SELECT` on `settings`
  - `SELECT, INSERT, UPDATE` on `report_logs`
  - **No access** to `sales`, `sale_items`, `batches`, `stock_movements`, `customers`, `customer_ledger`, `suppliers`, `supplier_ledger`, `users`, or `audit_logs`.
- Role `pharmacy_app` has `SELECT` only on `report_logs` (for the owner UI history table); it cannot forge or mutate report delivery rows.

Configure or rotate role passwords via:

```bash
MIGRATION_DATABASE_URL="postgres://postgres:<admin_pw>@<host>:<port>/pharmacy_pos" \
APP_DB_PASSWORD="<strong_app_pw>" \
AGENT_DB_PASSWORD="<strong_agent_pw>" \
npx tsx db/scripts/setup-app-role.ts
```

---

## 4. Rotating Keys and Secrets

Every secret can be rotated without data loss or schema changes. Never paste secrets into chat, tickets, or logs.

### A. Rotate `GEMINI_API_KEY`
1. Create a new paid API key in Google AI Studio / Google Cloud Console.
2. Update `GEMINI_API_KEY` in your deployment `.env` / secret store.
3. Restart only the `agent` service:
   ```bash
   docker compose up -d --no-deps agent
   ```
4. Verify readiness (`llmConfigured: true`):
   ```bash
   docker compose exec agent python -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8000/ready').read().decode())"
   ```
5. Click **Send Test to Me** in the Owner UI (`/monthly-reports`) to confirm validated insights succeed, then revoke the old Gemini key.

### B. Rotate `EMAIL_PROVIDER_KEY` (Resend)
1. Generate a new **Sending access** API key scoped to your verified sending domain in **Resend Dashboard → API Keys**.
2. Update `EMAIL_PROVIDER_KEY` in your deployment `.env` / secret store.
3. Restart the `agent` service (`docker compose up -d --no-deps agent`).
4. Trigger **Send Test to Me** from `/monthly-reports` and confirm delivery in your inbox.
5. Revoke the old key in Resend.

### C. Rotate `AGENT_SERVICE_TOKEN`
Because both `api` and `agent` validate this shared secret, update both together:
1. Generate a new 64-character hex token:
   ```bash
   openssl rand -hex 32
   ```
2. Update `AGENT_SERVICE_TOKEN` in your deployment `.env` / secret store so both `api` and `agent` read the new value.
3. Recreate both containers together:
   ```bash
   docker compose up -d --no-deps api agent
   ```
4. Confirm `agent` `/ready` shows `"nodeApiConfigured": true` and trigger **Send Test to Me** from `/monthly-reports`.

### D. Rotate `AGENT_DB_PASSWORD` / `AGENT_DATABASE_URL`
1. Update the PostgreSQL role password as the DB admin:
   ```sql
   ALTER ROLE pharmacy_agent WITH LOGIN PASSWORD '<new_strong_password>';
   ```
   (Or run `npx tsx db/scripts/setup-app-role.ts` with the new `AGENT_DB_PASSWORD`.)
2. Update `AGENT_DATABASE_URL` with the new password and restart `agent`:
   ```bash
   docker compose up -d --no-deps agent
   ```

---

## 5. Rerunning a Failed Month & Manual Triggers

### Option 1: Owner UI (Recommended)
1. Log in as an **Owner** and open **Monthly Reports** (`/monthly-reports`).
2. If the latest run failed, a red failure banner appears at the top showing the failed month and redacted error summary.
3. Click **Retry \<YYYY-MM\>** in the banner — or select the target month in the **Send Monthly Report** card, check **Force resend (even if already sent)** if a prior `sent` row exists, and click **Send Now**.
   - Note: `POST /api/v1/report-jobs/send-now` is owner-only and rate-limited to **3 requests per 10 minutes per user**.
4. To verify formatting, Sinhala/Tamil PDF rendering, or inbox deliverability without affecting monthly idempotency, click **Send Test to Me** (sends to the logged-in owner's email with `is_test=true`).
5. Download any generated PDF from the **Report History** table (`GET /api/v1/report-jobs/report-logs/:id/pdf`).

### Option 2: Direct Internal Trigger (Operations / CLI)
Run from inside the Docker network (the agent port `8000` is intentionally not published to the public internet):

```bash
# Re-run a failed month (or force resend an already-sent month)
docker compose exec api node -e '
fetch("http://agent:8000/jobs/monthly", {
  method: "POST",
  headers: {
    "Authorization": "Bearer " + process.env.AGENT_SERVICE_TOKEN,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ month: "2026-10", force: true })
}).then(r => r.text()).then(console.log);
'
```

### Inspecting Delivery History & Audit Trail in PostgreSQL

```sql
-- Recent report runs (status, fallback flag, model, token usage, redacted errors)
SELECT id, to_char(period_month, 'YYYY-MM') AS month, status,
       validation_passed, fallback_used, llm_model, token_usage,
       forced, is_test, error, created_at, sent_at
FROM report_logs
ORDER BY created_at DESC
LIMIT 20;

-- Related audit log entries
SELECT user_id, action, entity, entity_id, after_state, created_at
FROM audit_logs
WHERE action IN (
  'REPORT_GENERATED',
  'REPORT_SENT',
  'REPORT_SEND_FAILED',
  'REPORT_RECIPIENTS_CHANGED',
  'REPORT_SEND_NOW_TRIGGERED',
  'REPORT_SEND_TEST_TRIGGERED'
)
ORDER BY created_at DESC
LIMIT 20;
```

---

## 6. Email Deliverability: SPF, DKIM, and DMARC

Full setup instructions live in [`docs/phase-3-email-dns.md`](phase-3-email-dns.md). Summary of required DNS records for your sending subdomain (e.g. `reports.pharmacy.lk`):

| Record Type | Host / Name | Purpose |
|---|---|---|
| `TXT` (DKIM) | `resend._domainkey.reports` | Cryptographic DKIM signature provided by Resend. |
| `MX` (Return-Path) | `send.reports` | Bounce/complaint routing (`feedback-smtp.<region>.amazonses.com`, priority `10`). |
| `TXT` (SPF) | `send.reports` | `v=spf1 include:amazonses.com ~all` |
| `TXT` (DMARC) | `_dmarc.reports` | `v=DMARC1; p=quarantine; adkim=r; aspf=r; pct=100` (start with `p=none` during initial verification). |

**Verification (Acceptance Criterion #9):** Send a test report via **Send Test to Me** to a Gmail or Outlook inbox, open **Show original / View message source**, and confirm `Authentication-Results` reports `spf=pass`, `dkim=pass`, and `dmarc=pass`.

---

## 7. Token Usage & Cost Monitoring

- Each report sends one compact, aggregated JSON payload (~1,200–2,000 input tokens) and receives 3–5 structured insights (~250–600 output tokens), or up to 3 attempts if validation retries occur.
- At 1 scheduled run per month (plus occasional manual/test runs) on `gemini-3.5-flash-lite`, monthly LLM cost is **well under \$1 USD/month**, and Resend's free tier (3,000 emails/month) easily covers owner/partner delivery.
- Every run records `llm_model` and `token_usage` (`{"input_tokens": ..., "output_tokens": ..., "total_tokens": ..., "calls": ...}`) in `report_logs`.

Query cumulative token usage by month:

```sql
SELECT to_char(period_month, 'YYYY-MM') AS month,
       COUNT(*) AS runs,
       SUM(COALESCE((token_usage->>'input_tokens')::int, 0)) AS input_tokens,
       SUM(COALESCE((token_usage->>'output_tokens')::int, 0)) AS output_tokens,
       SUM(COALESCE((token_usage->>'total_tokens')::int, 0)) AS total_tokens
FROM report_logs
GROUP BY period_month
ORDER BY period_month DESC;
```

---

## 8. Troubleshooting

| Symptom | Likely Cause | Fix |
|---|---|---|
| `INTERNAL_API_DISABLED` (HTTP 503) | `AGENT_SERVICE_TOKEN` is unset or shorter than 32 characters in `apps/api`. | Set a matching 32+ char token in both `api` and `agent` and restart both. |
| `skipped_already_sent` | A non-test `sent` row already exists in `report_logs` for `(period_month, recipients_hash)`. | Expected idempotency guard. Use **Force resend** (`force: true`) if you intentionally want to re-deliver. |
| `skipped_locked` | Another run currently holds the PostgreSQL advisory lock for that month. | Wait a few seconds and refresh Report History. |
| `fallback_used = true` on a `sent` report | `LLM_ENABLED=false`, Gemini timeout/429/5xx, or the validator rejected hallucinated figures after 2 retries. | The report was still delivered with exact POS numbers and tables. Check `agent` container logs for validation/API warnings. |
| `status = 'failed'` with Resend 429 (`daily_quota_exceeded` / `monthly_quota_exceeded`) | Resend account quota exhausted (intentionally not retried in a loop). | Upgrade or wait for Resend quota reset, then retry from `/monthly-reports`. |
| PDF download returns 404 | `REPORTS_DIR` volume was wiped or not mounted persistently across container recreations. | Ensure `report_data:/data/reports` is mounted in `docker-compose.yml` and re-run the month with `force: true`. |
| Windows host skips WeasyPrint test | Native GTK/Pango/HarfBuzz DLLs are not installed on Windows hosts. | Run pytest inside the Linux `agent` Docker container or rely on GitHub Actions Linux CI (`.github/workflows/agent-tests.yml`). |

---

## 9. Verification & Acceptance Criteria Checklist

### Automated Test Commands

```bash
# 1. Reset test DB and seed 3 months of synthetic sales history (with Sinhala/Tamil items & synthetic PII)
npm run test:db:reset
ALLOW_DEV_SEED=yes npm run db:seed:sales-history -- --months=3

# 2. API tests (DB role isolation, internal reports, internal audit, owner RBAC & rate limits)
npx vitest run apps/api/test/phase3_agent_role.test.ts \
               apps/api/test/internal_reports_routes.test.ts \
               apps/api/test/internal_audit_routes.test.ts \
               apps/api/test/report_jobs_routes.test.ts

# 3. Web UI tests (owner-only MonthlyReportsPage, recipients editor, Send Now / Send Test, failure banner)
npm --workspace=apps/web run test -- src/test/monthlyReports.test.tsx

# 4. Python Agent suite (tools, validator, LLM fallback, PDF/Sinhala/Tamil, email retries, scheduler, E2E, privacy)
cd apps/agent && pytest -v
```

### Acceptance Criteria Mapping (`docs/phase-3-agent-email.md` §13)

| # | Acceptance Criterion | Automated / Manual Verification |
|---|---|---|
| **1** | Seeded month PDF & email headline numbers match Phase 2 services verbatim | `apps/agent/tests/test_e2e_and_privacy.py::test_e2e_seeded_month_headline_numbers_match_source_exactly`, `apps/api/test/internal_reports_routes.test.ts` |
| **2** | Corrupted LLM output (wrong number) rejected by validator & fallback sent | `apps/agent/tests/test_e2e_and_privacy.py::test_e2e_corrupted_llm_output_rejected_and_fallback_sent`, `apps/agent/tests/test_validator.py` |
| **3** | With LLM disabled, numbers-only report still sends | `apps/agent/tests/test_e2e_and_privacy.py::test_e2e_llm_disabled_sends_numbers_only_report` |
| **4** | Zero customer, patient, doctor, or supplier PII in prompts, PDF, or email | `apps/agent/tests/test_e2e_and_privacy.py::test_privacy_no_seeded_pii_in_prompt_email_or_pdf` + `test_privacy_contract_rejects_leaked_pii_fields_from_upstream` |
| **5** | Re-running scheduler for the same month does not send duplicates | `apps/agent/tests/test_scheduler_and_jobs.py::test_idempotency_running_twice_sends_one_email_and_force_resends`, `test_e2e_seeded_month_headline_numbers_match_source_exactly` |
| **6** | Failed email is retried, logged, and visible to the owner | `apps/agent/tests/test_e2e_and_privacy.py::test_e2e_failed_email_retried_logged_and_recoverable_by_owner`, `apps/api/test/report_jobs_routes.test.ts`, `apps/web/src/test/monthlyReports.test.tsx` |
| **7** | Sinhala and Tamil product names render correctly in the PDF | `apps/agent/tests/test_pdf_and_email.py::test_weasyprint_pdf_roundtrips_sinhala_tamil_headline_numbers_and_size_limit`, `test_e2e_seeded_month_headline_numbers_match_source_exactly` (Linux/Docker WeasyPrint + `pdfminer.six`) |
| **8** | Cashier and pharmacist cannot trigger Send now or edit recipients (owner only) | `apps/api/test/report_jobs_routes.test.ts` (403 on every route), `apps/web/src/test/monthlyReports.test.tsx` (AppShell owner-only nav & route guard) |
| **9** | Emails pass SPF, DKIM, and DMARC for configured sending domain | Manual inbox check using `docs/phase-3-email-dns.md` + **Send Test to Me** in `/monthly-reports` |
