# Phase 3 Email Deliverability: SPF, DKIM, and DMARC (Resend)

> **Spec reference:** `docs/phase-3-agent-email.md` §10 & §13 (Acceptance Criterion #9)
> **Provider:** Resend (`https://resend.com`)

To prevent monthly pharmacy business reports from landing in spam folders, configure DNS authentication records for the sending domain (recommended dedicated subdomain: `reports.<pharmacy-domain>`, e.g. `EMAIL_FROM="Colombo Care Pharmacy <reports@reports.pharmacy.lk>"`).

---

## 1. Required DNS Records

Add the domain in the **Resend Dashboard → Domains → Add Domain**, then publish the exact records Resend provides in your DNS provider:

| Record Type | Host / Name | Value / Target | Purpose |
|---|---|---|---|
| **TXT (DKIM)** | `resend._domainkey.reports` | `p=<public-key-from-resend>` | Cryptographically signs every outgoing report email (DKIM). |
| **MX (SPF bounce / Return-Path)** | `send.reports` | `feedback-smtp.<region>.amazonses.com` (priority `10`) | Routes bounces/complaints through Resend's managed sender. |
| **TXT (SPF)** | `send.reports` | `v=spf1 include:amazonses.com ~all` | Authorizes Resend's mail servers to send for your Return-Path domain (SPF). |
| **TXT (DMARC)** | `_dmarc.reports` | `v=DMARC1; p=quarantine; adkim=r; aspf=r; pct=100` | Tells receiving mail servers how to handle unauthenticated mail (start with `p=none` during initial testing, then move to `p=quarantine` or `p=reject`). |

Wait for the domain status in Resend to show **Verified** (usually 5–15 minutes after DNS propagation).

---

## 2. Environment Variables

Set these in the production environment (never commit real keys):

```env
EMAIL_PROVIDER_KEY=re_<your_resend_api_key>
EMAIL_FROM=Colombo Care Pharmacy <reports@reports.pharmacy.lk>
```

---

## 3. Verifying Acceptance Criterion #9 (Manual Test Inbox Check)

1. Trigger a test email to a real inbox (Gmail or Outlook) once Chapter 7/8's **"Send test"** action is wired up (or using `ResendProvider` with a test address).
2. Open the received message → **Show original** (Gmail) or **View message source** (Outlook).
3. Confirm the `Authentication-Results` header shows:
   - **`spf=pass`**
   - **`dkim=pass`** (signed by your verified sending domain)
   - **`dmarc=pass`**
4. Confirm the attached PDF opens cleanly on a mobile phone and renders Sinhala and Tamil product names without missing glyphs.
