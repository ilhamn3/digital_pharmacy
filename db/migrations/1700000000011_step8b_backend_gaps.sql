-- Up Migration
-- Migration: 1700000000011_step8b_backend_gaps.sql
-- Step 8b: Purchases idempotencyKey + Opening Stock Import batch tracking

-- 1. Purchases idempotency support
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS idempotency_key UUID;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS idempotency_hash VARCHAR(64);

CREATE UNIQUE INDEX IF NOT EXISTS uq_purchases_user_idempotency
    ON purchases(created_by, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- 2. Opening Stock Imports batch tracking (prevents duplicate file imports)
CREATE TABLE IF NOT EXISTS opening_stock_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    file_hash VARCHAR(64) NOT NULL,
    filename VARCHAR(255),
    row_count INT NOT NULL CHECK (row_count > 0),
    total_units NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    total_cost_value NUMERIC(14,2) NOT NULL DEFAULT 0.00,
    imported_by UUID NOT NULL REFERENCES users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_opening_stock_imports_file_hash
    ON opening_stock_imports(file_hash);

GRANT SELECT, INSERT ON opening_stock_imports TO pharmacy_app;

-- Down Migration

DROP TABLE IF EXISTS opening_stock_imports CASCADE;
DROP INDEX IF EXISTS uq_purchases_user_idempotency;
ALTER TABLE purchases DROP COLUMN IF EXISTS idempotency_hash;
ALTER TABLE purchases DROP COLUMN IF EXISTS idempotency_key;
