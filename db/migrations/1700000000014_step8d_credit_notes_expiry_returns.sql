-- Up Migration
-- Migration: 1700000000014_step8d_credit_notes_expiry_returns.sql
-- Step 8d:
--   A. One supplier credit note covering several returned shipments; returns made from stock wait for
--      the supplier's credit too (two stages), instead of posting to the ledger when created
--   B. Near-expiry supplier-return window (settings + optional per-supplier override)
-- Migrations 001-013 are frozen; every schema change of this step lives here.

SET timezone TO 'Asia/Colombo';

-- ============================================================================
-- PART A: supplier credit notes
-- ============================================================================

-- A0. When a return reduces what we owe the supplier.
--   'immediate'    legacy: the return posted its own return_debit when it was created. Never credited again.
--   'await_credit' the ledger is posted only when the supplier's credit is recorded, for that amount.
-- Every return made from stock so far posted immediately. Shipments from the late-return queue
-- (source 'pending_queue') never did: they have always waited for a credit, so they keep waiting.
ALTER TABLE supplier_returns ADD COLUMN credit_mode VARCHAR(20) NOT NULL DEFAULT 'immediate'
    CHECK (credit_mode IN ('immediate', 'await_credit'));
UPDATE supplier_returns SET credit_mode = 'await_credit' WHERE source = 'pending_queue';
ALTER TABLE supplier_returns ALTER COLUMN credit_mode SET DEFAULT 'await_credit';
ALTER TABLE supplier_returns ADD CONSTRAINT chk_supplier_returns_queue_awaits_credit
    CHECK (source <> 'pending_queue' OR credit_mode = 'await_credit');

CREATE OR REPLACE FUNCTION protect_supplier_return_credit_mode()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.credit_mode IS DISTINCT FROM OLD.credit_mode OR NEW.source IS DISTINCT FROM OLD.source THEN
        RAISE EXCEPTION 'The credit mode and source of supplier return % cannot change', OLD.id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_returns_credit_mode
    BEFORE UPDATE ON supplier_returns
    FOR EACH ROW EXECUTE FUNCTION protect_supplier_return_credit_mode();

-- The ledger refuses a posting at creation for a return that waits for its credit. This also stops
-- an API build from before this migration: its return fails instead of being credited twice later.
CREATE OR REPLACE FUNCTION refuse_ledger_for_awaiting_return()
RETURNS TRIGGER AS $$
BEGIN
    IF EXISTS (SELECT 1 FROM supplier_returns WHERE id = NEW.ref_id AND credit_mode = 'await_credit') THEN
        RAISE EXCEPTION 'Supplier return % posts to the ledger only when the supplier credit is recorded', NEW.ref_id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_ledger_awaiting_return
    BEFORE INSERT ON supplier_ledger
    FOR EACH ROW WHEN (NEW.ref_type = 'supplier_return')
    EXECUTE FUNCTION refuse_ledger_for_awaiting_return();

-- A0b. A return from stock the supplier refused to credit, closed by the owner (append-only). No
-- ledger entry: nothing was credited, so the payable stays. Queue shipments are written off per item
-- in pending_supplier_returns instead.
CREATE TABLE supplier_return_write_offs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    supplier_return_id UUID NOT NULL UNIQUE REFERENCES supplier_returns(id) ON DELETE RESTRICT,
    value_at_cost NUMERIC(12,2) NOT NULL CHECK (value_at_cost >= 0),
    reason TEXT NOT NULL CHECK (btrim(reason) <> ''),
    business_date DATE NOT NULL,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TRIGGER trg_supplier_return_write_offs_immutable
    BEFORE UPDATE OR DELETE ON supplier_return_write_offs
    FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
CREATE TRIGGER trg_no_trunc_supplier_return_write_offs
    BEFORE TRUNCATE ON supplier_return_write_offs
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_truncate_on_ledger();

-- A return ends once: credited or written off, never both, and never for a legacy 'immediate' one.
-- Locking the return makes a credit and a write-off racing each other queue up here.
CREATE OR REPLACE FUNCTION check_supplier_return_resolution()
RETURNS TRIGGER AS $$
DECLARE
    v_ret supplier_returns%ROWTYPE;
BEGIN
    SELECT * INTO v_ret FROM supplier_returns WHERE id = NEW.supplier_return_id FOR UPDATE;
    IF v_ret.credit_mode = 'immediate' THEN
        RAISE EXCEPTION 'Supplier return % already reduced the supplier balance when it was created', v_ret.return_no
            USING ERRCODE = 'check_violation';
    END IF;
    IF TG_TABLE_NAME = 'supplier_return_write_offs' THEN
        IF v_ret.source <> 'stock' THEN
            RAISE EXCEPTION 'Supplier return % is written off per item in the late-return queue', v_ret.return_no
                USING ERRCODE = 'check_violation';
        END IF;
        IF EXISTS (SELECT 1 FROM supplier_return_credits WHERE supplier_return_id = v_ret.id) THEN
            RAISE EXCEPTION 'Supplier return % is already credited', v_ret.return_no USING ERRCODE = 'check_violation';
        END IF;
    ELSIF EXISTS (SELECT 1 FROM supplier_return_write_offs WHERE supplier_return_id = v_ret.id) THEN
        RAISE EXCEPTION 'Supplier return % is written off', v_ret.return_no USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_return_credits_resolution
    BEFORE INSERT ON supplier_return_credits
    FOR EACH ROW EXECUTE FUNCTION check_supplier_return_resolution();
CREATE TRIGGER trg_supplier_return_write_offs_resolution
    BEFORE INSERT ON supplier_return_write_offs
    FOR EACH ROW EXECUTE FUNCTION check_supplier_return_resolution();

-- A1. The note as printed by the supplier (append-only).
CREATE TABLE supplier_credit_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    credit_note_number VARCHAR(100) NOT NULL CHECK (btrim(credit_note_number) <> ''),
    -- The date printed on the supplier's note (business_date is the day it was recorded here).
    credit_note_date DATE NOT NULL,
    total_amount NUMERIC(12,2) NOT NULL CHECK (total_amount > 0),
    notes TEXT,
    business_date DATE NOT NULL,
    idempotency_key VARCHAR(100) NOT NULL,
    idempotency_hash VARCHAR(64) NOT NULL,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_supplier_credit_notes_idempotency UNIQUE (created_by, idempotency_key)
);
-- The same note cannot be entered twice for a supplier. Case and outer spaces are ignored
-- ("cn-12" = "CN-12 "), like the duplicate-invoice rule on purchases.
CREATE UNIQUE INDEX uq_supplier_credit_notes_number
    ON supplier_credit_notes (supplier_id, lower(btrim(credit_note_number)));
CREATE INDEX idx_supplier_credit_notes_date ON supplier_credit_notes (credit_note_date DESC, created_at DESC);

-- A2. Which returns the note covers, and how much of it belongs to each (append-only).
CREATE TABLE supplier_credit_note_allocations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    credit_note_id UUID NOT NULL REFERENCES supplier_credit_notes(id) ON DELETE RESTRICT,
    -- UNIQUE: a return can be covered by only one note.
    supplier_return_id UUID NOT NULL UNIQUE REFERENCES supplier_returns(id) ON DELETE RESTRICT,
    allocated_amount NUMERIC(12,2) NOT NULL CHECK (allocated_amount > 0),
    -- Value at cost of the items credited, kept to show the difference to what was confirmed.
    value_at_cost NUMERIC(12,2) NOT NULL CHECK (value_at_cost >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_supplier_credit_note_allocations_note_return UNIQUE (credit_note_id, supplier_return_id)
);

CREATE TRIGGER trg_supplier_credit_notes_immutable
    BEFORE UPDATE OR DELETE ON supplier_credit_notes
    FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
CREATE TRIGGER trg_no_trunc_supplier_credit_notes
    BEFORE TRUNCATE ON supplier_credit_notes
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_truncate_on_ledger();
CREATE TRIGGER trg_supplier_credit_note_allocations_immutable
    BEFORE UPDATE OR DELETE ON supplier_credit_note_allocations
    FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
CREATE TRIGGER trg_no_trunc_supplier_credit_note_allocations
    BEFORE TRUNCATE ON supplier_credit_note_allocations
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_truncate_on_ledger();

-- A3. Each covered return still gets its one supplier_return_credits row, now pointing at the note.
-- supplier_return_credits.supplier_return_id is UNIQUE, so the single-credit path and the note path
-- meet on the same constraint: a return can never be credited twice.
-- NULL credit_note_id = single credit (that row posts its own ledger entry, ref_type
-- 'supplier_return_credit'). Set = covered by a note (the NOTE posts the ledger entry).
ALTER TABLE supplier_return_credits ADD COLUMN credit_note_id UUID;
ALTER TABLE supplier_return_credits ADD CONSTRAINT fk_supplier_return_credits_note_allocation
    FOREIGN KEY (credit_note_id, supplier_return_id)
    REFERENCES supplier_credit_note_allocations (credit_note_id, supplier_return_id) ON DELETE RESTRICT;
CREATE INDEX idx_supplier_return_credits_note ON supplier_return_credits (credit_note_id)
    WHERE credit_note_id IS NOT NULL;

-- A4. A note posts to the supplier ledger once.
CREATE UNIQUE INDEX uq_supplier_ledger_credit_note
    ON supplier_ledger (ref_id) WHERE ref_type = 'supplier_credit_note';

-- A5. Checked at COMMIT, for the note and for every allocation ever added to it: the allocations add
-- up to the total, each covers a return of the same supplier that awaits its credit and has its matching credit row,
-- and the ledger holds exactly one return_debit of -total.
CREATE OR REPLACE FUNCTION check_supplier_credit_note_balanced()
RETURNS TRIGGER AS $$
DECLARE
    v_note_id UUID;
    v_note supplier_credit_notes%ROWTYPE;
    v_sum NUMERIC(14,2);
    v_bad INT;
    v_ledger INT;
BEGIN
    IF TG_TABLE_NAME = 'supplier_credit_notes' THEN
        v_note_id := NEW.id;
    ELSE
        v_note_id := NEW.credit_note_id;
    END IF;
    SELECT * INTO v_note FROM supplier_credit_notes WHERE id = v_note_id;

    SELECT COALESCE(SUM(allocated_amount), 0) INTO v_sum
    FROM supplier_credit_note_allocations WHERE credit_note_id = v_note_id;
    IF v_sum <> v_note.total_amount THEN
        RAISE EXCEPTION 'Supplier credit note %: allocations (%) do not equal the total (%)',
            v_note_id, v_sum, v_note.total_amount USING ERRCODE = 'check_violation';
    END IF;

    SELECT COUNT(*) INTO v_bad
    FROM supplier_credit_note_allocations a
    JOIN supplier_returns r ON r.id = a.supplier_return_id
    LEFT JOIN supplier_return_credits c
        ON c.credit_note_id = a.credit_note_id AND c.supplier_return_id = a.supplier_return_id
    WHERE a.credit_note_id = v_note_id
      AND (r.supplier_id <> v_note.supplier_id
           OR r.credit_mode <> 'await_credit'
           OR c.id IS NULL
           OR c.supplier_id <> v_note.supplier_id
           OR c.amount <> a.allocated_amount);
    IF v_bad > 0 THEN
        RAISE EXCEPTION 'Supplier credit note %: % allocation(s) do not match a creditable return of this supplier',
            v_note_id, v_bad USING ERRCODE = 'check_violation';
    END IF;

    SELECT COUNT(*) INTO v_ledger
    FROM supplier_ledger
    WHERE ref_type = 'supplier_credit_note' AND ref_id = v_note_id
      AND entry_type = 'return_debit' AND supplier_id = v_note.supplier_id AND amount = -v_note.total_amount;
    IF v_ledger <> 1 THEN
        RAISE EXCEPTION 'Supplier credit note % must have exactly one matching supplier ledger entry', v_note_id
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER trg_supplier_credit_notes_balanced
    AFTER INSERT ON supplier_credit_notes DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_supplier_credit_note_balanced();
CREATE CONSTRAINT TRIGGER trg_supplier_credit_note_allocations_balanced
    AFTER INSERT ON supplier_credit_note_allocations DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION check_supplier_credit_note_balanced();

-- ============================================================================
-- PART B: near-expiry supplier-return window
-- ============================================================================

INSERT INTO settings (key, value, description)
VALUES ('supplier_return_window_start_days', '{"days": 90}'::jsonb,
        'Stock expiring within this many days is listed for return to the supplier'),
       ('supplier_return_urgent_days', '{"days": 70}'::jsonb,
        'Returnable stock with this many days or fewer to expiry is urgent'),
       ('supplier_return_deadline_days', '{"days": 60}'::jsonb,
        'Suppliers do not accept stock with fewer than this many days to expiry')
ON CONFLICT (key) DO NOTHING;

-- Per-supplier override; NULL = use the settings above.
ALTER TABLE suppliers ADD COLUMN return_deadline_days INT
    CHECK (return_deadline_days IS NULL OR return_deadline_days BETWEEN 1 AND 730);
ALTER TABLE suppliers ADD COLUMN return_window_start_days INT
    CHECK (return_window_start_days IS NULL OR return_window_start_days BETWEEN 2 AND 730);
ALTER TABLE suppliers ADD CONSTRAINT chk_suppliers_return_window CHECK (
    return_deadline_days IS NULL OR return_window_start_days IS NULL
    OR return_window_start_days > return_deadline_days
);

-- ============================================================================
-- Privileges for pharmacy_app (least privilege; default privileges would grant UPDATE)
-- The new columns on supplier_returns, supplier_return_credits and suppliers are covered by those tables' grants.
-- ============================================================================
REVOKE ALL ON supplier_credit_notes FROM pharmacy_app;
GRANT SELECT, INSERT ON supplier_credit_notes TO pharmacy_app;
REVOKE ALL ON supplier_credit_note_allocations FROM pharmacy_app;
GRANT SELECT, INSERT ON supplier_credit_note_allocations TO pharmacy_app;
REVOKE ALL ON supplier_return_write_offs FROM pharmacy_app;
GRANT SELECT, INSERT ON supplier_return_write_offs TO pharmacy_app;


-- Down Migration

-- Without credit_mode, a return still waiting for its credit looks like one that already posted to the
-- ledger, and a note's header would be lost. Refuse rather than corrupt the supplier balances.
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM supplier_returns WHERE source = 'stock' AND credit_mode = 'await_credit')
       OR EXISTS (SELECT 1 FROM supplier_credit_notes) THEN
        RAISE EXCEPTION 'Cannot roll back migration 014: two-stage supplier returns or credit notes already exist';
    END IF;
END $$;

ALTER TABLE suppliers DROP CONSTRAINT IF EXISTS chk_suppliers_return_window;
ALTER TABLE suppliers DROP COLUMN IF EXISTS return_window_start_days;
ALTER TABLE suppliers DROP COLUMN IF EXISTS return_deadline_days;
DELETE FROM settings WHERE key IN
    ('supplier_return_window_start_days', 'supplier_return_urgent_days', 'supplier_return_deadline_days');

DROP INDEX IF EXISTS uq_supplier_ledger_credit_note;
DROP INDEX IF EXISTS idx_supplier_return_credits_note;
ALTER TABLE supplier_return_credits DROP CONSTRAINT IF EXISTS fk_supplier_return_credits_note_allocation;
ALTER TABLE supplier_return_credits DROP COLUMN IF EXISTS credit_note_id;
DROP TABLE IF EXISTS supplier_credit_note_allocations CASCADE;
DROP TABLE IF EXISTS supplier_credit_notes CASCADE;
DROP FUNCTION IF EXISTS check_supplier_credit_note_balanced();

DROP TRIGGER IF EXISTS trg_supplier_return_credits_resolution ON supplier_return_credits;
DROP TABLE IF EXISTS supplier_return_write_offs CASCADE;
DROP FUNCTION IF EXISTS check_supplier_return_resolution();
DROP TRIGGER IF EXISTS trg_supplier_ledger_awaiting_return ON supplier_ledger;
DROP FUNCTION IF EXISTS refuse_ledger_for_awaiting_return();
DROP TRIGGER IF EXISTS trg_supplier_returns_credit_mode ON supplier_returns;
DROP FUNCTION IF EXISTS protect_supplier_return_credit_mode();
ALTER TABLE supplier_returns DROP CONSTRAINT IF EXISTS chk_supplier_returns_queue_awaits_credit;
ALTER TABLE supplier_returns DROP COLUMN IF EXISTS credit_mode;
