---
title: "Phase 3: AI Agent, PDF Report and Email"
subtitle: "Digital Pharmacy POS | Spec for Teammate B"
date: "14 November 2026"
---

# 1. Goal

Every month, automatically produce a **business analysis report** for the pharmacy owner and partners: how much was sold, how much profit was made, what is selling, what is stuck, and what to do about it. Deliver it by **email** as a short HTML summary plus a PDF attachment.

The key design rule: **numbers come from code and SQL, the language model only writes the explanation.** A pharmacy owner must never receive a hallucinated figure.

# 2. Prerequisites

- Phase 1 Steps 1 to 4 merged (done). Step 5 (sales) is needed for real data.
- **Phase 2 report service functions** (`apps/api/src/services/reports/*`) are the data source. Teammate B should **not** write new financial SQL. If a number is missing, ask Teammate A to add it to the report services.
- Until Phase 2 is merged, develop against interface stubs and the generated sales history seed (see `00-project-summary.md`, section 9).
- Read `00-project-summary.md` first.

# 2a. Dependency note

Phase 3 depends on Phase 2's function signatures. Agree the **TypeScript types for report outputs** with Teammate A in the first days, then work in parallel against those types.

# 3. In scope

1. Agent service (Python FastAPI) with **read-only tools**
2. LLM-written insights, validated against the computed numbers
3. HTML email body and PDF report generation
4. Email sending with delivery logging and retries
5. Monthly scheduler plus a manual "Send now" action
6. Settings for recipients
7. Fallback report when the LLM is unavailable

# 4. Out of scope

- Any write to sales, stock, purchase, ledger or customer tables
- New dashboards (Phase 2)
- WhatsApp or SMS delivery
- Sending customer personal data anywhere
- Forecasting or purchase auto-ordering (future work)

# 5. Architecture

```
Scheduler (1st of month, 06:00 Asia/Colombo)
        |
        v
Report job  --->  Report services (Phase 2, SQL)  ---> structured numbers (JSON)
        |
        v
Agent (Claude API, tool use, read-only tools) ---> draft insights (text)
        |
        v
Validator: every number in the text must match the structured numbers
        |
        v
PDF + HTML builder  --->  Email sender  --->  report_logs
```

Two ways to run the agent. **Preferred:** the job first computes the full structured report with the Phase 2 services, then gives the LLM that JSON and asks only for analysis and recommendations. The tool-use loop is optional and only for follow-up questions ("why did margin drop?") that the owner may ask later. Keep v1 simple and deterministic.

# 6. Data tools (read-only)

Implement as typed functions the agent may call, each backed by a Phase 2 service function:

| Tool | Returns |
|---|---|
| `get_sales_summary(period)` | Net sales, COGS, profit, margin, bills |
| `get_top_products(period, by, limit)` | Best sellers by quantity and profit |
| `get_slow_movers(days)` | Stuck stock with value at cost |
| `get_expiry_risk()` | Value expiring in 30/60/90 days, expired stock |
| `get_category_breakdown(period)` | Revenue and profit by category |
| `get_credit_outstanding()` | Aggregated customer credit and ageing (no names or phone numbers) |
| `get_supplier_dues()` | Supplier balances |
| `get_month_comparison(month)` | This month versus last month |

Rules for tools:

- **Read-only.** Use a database role or connection that cannot write.
- Return **aggregated** data. No customer names, phones, doctor or patient names.
- Validate all arguments. Reject date ranges outside allowed bounds.
- Log every tool call (name, arguments, duration) for debugging, without sensitive data.

# 7. Report content

1. **Headline numbers:** net sales, gross profit, margin %, bill count, average bill, versus last month (absolute and %).
2. **Top 10 by quantity and top 10 by profit.**
3. **Dead and slow stock** with total value tied up.
4. **Expiry risk:** value expiring in 30/60/90 days and expired stock.
5. **Category breakdown.**
6. **Money position:** customer credit outstanding with ageing, supplier dues.
7. **Insights and recommendations**, written by the LLM, each tied to a number. Examples: "Product X sells well but margin is low; review the supplier price", "Rs. 85,000 of stock has not sold in 90 days; consider returning or discounting".

# 8. LLM rules

- Provide the model **only the structured JSON** for the period. Use a clear system prompt: write for a pharmacy owner, plain language, no medical advice, no invented figures.
- Ask for output as **structured JSON** (`insights: [{ title, text, referencedMetrics: [...] }]`), not free prose, so it can be validated.
- **Validation step (mandatory):** extract every number in the text. Each must match a value in the input JSON (allowing formatting differences and rounding). If any number does not match, reject the draft, retry up to 2 times, then fall back.
- Never include customer names, phone numbers or patient and doctor names in the prompt.
- Model name and API key come from environment variables. Pin the model in config. Log the model used per report.
- Set timeouts and a token limit. Handle API errors and rate limits with retry and backoff.
- Do not give clinical or prescribing advice. Business insights only.

# 9. Fallback

If the LLM fails or validation fails after retries, still send the report with **numbers and tables only** and a note: "Automated insights were unavailable this month." A missing narrative must never block the report.

# 10. PDF and email

PDF:

- Generate server-side (for example WeasyPrint or ReportLab in the Python service, or a headless browser).
- Layout: shop name and period on top, headline KPIs, tables, simple charts, insights section, footer with generated date and "Figures computed from POS data".
- Must render correctly with **Sinhala and Tamil** product names (embed a suitable font such as Noto Sans Sinhala and Noto Sans Tamil).
- Must open correctly on a phone.

Email:

- HTML body: headline numbers and 3 to 5 top insights, then "full report attached".
- PDF attached. Keep the attachment under 5 MB.
- Provider: Resend, Brevo or SendGrid. Set up **SPF and DKIM** for the sending domain so mail does not land in spam.
- Recipients come from `settings` (key `report_recipients`, list of emails, owner-editable). Validate addresses. Send individually or with To and CC as agreed.
- Subject example: `Monthly Business Report, October 2026, <Shop name>`.
- Never include customer personal data.

# 11. Scheduler and operations

- Schedule: **1st of each month, 06:00 Asia/Colombo**, for the **previous calendar month** (Colombo dates).
- Use a scheduler that survives restarts (cron container, APScheduler with persistent job store, or an OS-level cron calling an endpoint). Document the choice.
- **Idempotency:** one report per (month, recipient set). If a report for that month was already sent, the job does nothing unless forced.
- **Manual "Send now"** (owner only) for any past month, and a "Send test to me" option.
- **Retry:** on email failure retry 3 times with backoff; after that mark failed and show a warning in the app for the owner.
- Missed run (server was down): on startup, detect a missing report for the last completed month and run it.
- Table `report_logs` (new migration): `id`, `period_month`, `status` (pending, generated, sent, failed), `recipients`, `llm_model`, `validation_passed`, `fallback_used`, `pdf_path_or_hash`, `error`, `created_at`, `sent_at`.
- Settings page (owner): edit recipients, view report history, download past PDFs, press Send now.

# 12. Security and privacy

- Agent and report job use **read-only** access.
- Secrets (LLM key, email key) only in environment variables. Never in code, logs or the repository.
- No customer or patient personal data in prompts, emails or PDFs.
- Audit log entries: `REPORT_GENERATED`, `REPORT_SENT`, `REPORT_SEND_FAILED`, `REPORT_RECIPIENTS_CHANGED`.
- Rate-limit the manual "Send now" endpoint. Owner only.
- Prompt injection: product names and category text come from the database. Treat them as data, never as instructions; strip or escape control text before including in the prompt.

# 13. Acceptance criteria

1. Running the job for a seeded month produces a PDF and email whose headline numbers **match the Phase 2 services exactly**.
2. A deliberately corrupted LLM output (a wrong number) is **rejected** by the validator, and the fallback report is sent.
3. With the LLM disabled, the report still sends with numbers only.
4. No customer, patient or doctor personal data appears in any prompt, PDF or email (test by scanning outputs for seeded personal strings).
5. Re-running the scheduler for the same month does not send duplicates.
6. A failed email is retried, logged, and visible to the owner.
7. Sinhala and Tamil product names render correctly in the PDF.
8. Cashier and pharmacist cannot trigger Send now or edit recipients (owner only).
9. Emails pass SPF and DKIM checks for the configured domain (verify with a test inbox).

# 14. Required tests

- Validator unit tests: matching numbers pass; altered, missing and extra numbers fail.
- End-to-end test with a mocked LLM and a mocked email provider.
- Idempotency and missed-run tests.
- Privacy test scanning prompt, email and PDF for personal data.
- Tool functions return aggregated data only and refuse invalid ranges.
- RBAC tests for settings and Send now.
- LLM failure, timeout and rate-limit handling.

# 15. Deliverables

1. Agent and report service (Python FastAPI), Dockerfile, and docker-compose entry.
2. Tools layer over Phase 2 services.
3. Validator, PDF builder, email sender.
4. Scheduler and `report_logs` migration.
5. Owner settings UI: recipients, history, Send now.
6. `docs/phase-3-runbook.md`: how it runs, environment variables, how to rotate keys, how to rerun a failed month.
7. Tests and a PR description with how to run and verify.

# 16. Suggested task breakdown

1. Agree report output types with Teammate A.
2. Structured report builder (calls Phase 2 services) plus tests.
3. LLM insights call, JSON schema, validator, fallback.
4. PDF builder with Sinhala and Tamil fonts.
5. Email sender, SPF and DKIM, retries, `report_logs`.
6. Scheduler, idempotency, missed-run handling.
7. Owner settings UI and Send now.
8. Privacy and security tests, runbook, final PR.

# 17. Cost note

One report per month is a few thousand tokens, well under 1 USD per month. Email on a free tier is enough. Record per-run token usage in `report_logs` or logs.

# 18. Done means

All acceptance criteria met, all tests green, runbook written, PR reviewed and merged by Ilham.
