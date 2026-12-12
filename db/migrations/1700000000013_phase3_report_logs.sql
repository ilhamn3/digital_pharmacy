-- Up Migration

-- 1. Create report_logs table for Phase 3 monthly business reports
CREATE TABLE IF NOT EXISTS report_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    period_month DATE NOT NULL,
    status VARCHAR(20) NOT NULL,
    recipients JSONB NOT NULL DEFAULT '[]'::jsonb,
    recipients_hash VARCHAR(64) NOT NULL,
    llm_model VARCHAR(100),
    validation_passed BOOLEAN,
    fallback_used BOOLEAN NOT NULL DEFAULT FALSE,
    pdf_path_or_hash TEXT,
    error TEXT,
    token_usage JSONB,
    forced BOOLEAN NOT NULL DEFAULT FALSE,
    is_test BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    sent_at TIMESTAMPTZ,
    CONSTRAINT chk_report_logs_period_first_of_month CHECK (EXTRACT(DAY FROM period_month) = 1),
    CONSTRAINT chk_report_logs_status CHECK (status IN ('pending', 'generated', 'sent', 'failed')),
    CONSTRAINT chk_report_logs_recipients_array CHECK (jsonb_typeof(recipients) = 'array')
);

-- Enforce idempotency: at most one non-test sent report per (period_month, recipients_hash)
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_logs_period_recipients_sent
    ON report_logs (period_month, recipients_hash)
    WHERE status = 'sent' AND is_test = FALSE;

-- Lookup index for report history pagination and missed-run checks
CREATE INDEX IF NOT EXISTS idx_report_logs_period_created
    ON report_logs (period_month DESC, created_at DESC);

-- 2. Seed report_recipients setting (empty array by default; owner-editable)
INSERT INTO settings (key, value)
VALUES ('report_recipients', '[]'::jsonb)
ON CONFLICT (key) DO NOTHING;

-- 3. Create restricted pharmacy_agent role (NOLOGIN; login & password configured via setup script)
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_agent') THEN
        CREATE ROLE pharmacy_agent WITH NOLOGIN;
    END IF;
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO pharmacy_agent', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO pharmacy_agent;

-- Explicitly revoke all table/sequence privileges before granting the exact minimal set
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM pharmacy_agent;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM pharmacy_agent;

-- Agent may ONLY read settings and read/insert/update report_logs (no DELETE, no other tables)
GRANT SELECT ON settings TO pharmacy_agent;
GRANT SELECT, INSERT, UPDATE ON report_logs TO pharmacy_agent;

-- Node API (pharmacy_app) only needs SELECT on report_logs (for owner history UI)
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_app') THEN
        REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON report_logs FROM pharmacy_app;
        GRANT SELECT ON report_logs TO pharmacy_app;
    END IF;
END $$;

-- Down Migration

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_agent') THEN
        REVOKE ALL ON report_logs FROM pharmacy_agent;
        REVOKE SELECT ON settings FROM pharmacy_agent;
        REVOKE USAGE ON SCHEMA public FROM pharmacy_agent;
        EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM pharmacy_agent', current_database());
    END IF;
    IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_app') THEN
        REVOKE ALL ON report_logs FROM pharmacy_app;
    END IF;
END $$;

DELETE FROM settings WHERE key = 'report_recipients';

DROP INDEX IF EXISTS idx_report_logs_period_created;
DROP INDEX IF EXISTS uq_report_logs_period_recipients_sent;
DROP TABLE IF EXISTS report_logs;
