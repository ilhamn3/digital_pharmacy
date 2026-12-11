-- Up Migration
-- Migration: 1700000000012_step8c_client_rules.sql
-- Step 8c: client business rules
--   A. Late customer returns go to an append-only supplier-return queue (no restock)
--   B. Loose tablets (sell by pack or by single base unit)
--   C. VAT per line (taxable / exempt products, tax-inclusive or tax-exclusive prices)
--   D. Supplier credit terms and purchase due dates
--   E. Customer opening balances (ledger entry type + import tracking)
-- Migrations 001-011 are frozen; every schema change of this step lives here.

SET timezone TO 'Asia/Colombo';

-- ============================================================================
-- PART A: late returns -> pending supplier return queue
-- ============================================================================

-- A1. What happened to each returned unit. 'restocked' = back to sellable stock (is_restocked),
--     'damaged' = kept out of stock (pre-8c damaged returns), 'pending_supplier_return' = late
--     return held for the supplier (never sellable).
ALTER TABLE sales_return_items ADD COLUMN disposition VARCHAR(30);

-- sales_return_items is append-only (trg_no_mutate_sales_return_items). The backfill below is a
-- one-off schema migration run by the table owner, so the guard is lifted for this statement only.
ALTER TABLE sales_return_items DISABLE TRIGGER trg_no_mutate_sales_return_items;
UPDATE sales_return_items SET disposition = CASE WHEN is_restocked THEN 'restocked' ELSE 'damaged' END;
ALTER TABLE sales_return_items ENABLE TRIGGER trg_no_mutate_sales_return_items;
ALTER TABLE sales_return_items ALTER COLUMN disposition SET NOT NULL;

-- Inserts that do not name a disposition get the one implied by is_restocked.
CREATE OR REPLACE FUNCTION default_sales_return_item_disposition()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.disposition IS NULL THEN
        NEW.disposition := CASE WHEN NEW.is_restocked THEN 'restocked' ELSE 'damaged' END;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_sales_return_items_default_disposition
    BEFORE INSERT ON sales_return_items
    FOR EACH ROW EXECUTE FUNCTION default_sales_return_item_disposition();

ALTER TABLE sales_return_items ADD CONSTRAINT chk_sales_return_items_disposition
    CHECK (disposition IN ('restocked', 'damaged', 'pending_supplier_return'));
ALTER TABLE sales_return_items ADD CONSTRAINT chk_sales_return_items_disposition_restock
    CHECK ((disposition = 'restocked') = is_restocked);

-- Part C: VAT refunded with this return line (line_total stays tax-exclusive, as Phase 2 reports expect).
ALTER TABLE sales_return_items ADD COLUMN tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00
    CHECK (tax_amount >= 0);

ALTER TABLE sales_returns ADD COLUMN is_late_return BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE sales_returns ADD COLUMN days_since_sale INT CHECK (days_since_sale IS NULL OR days_since_sale >= 0);

-- A2. Supplier returns created from the pending queue do not touch batch stock.
ALTER TABLE supplier_returns ADD COLUMN source VARCHAR(20) NOT NULL DEFAULT 'stock'
    CHECK (source IN ('stock', 'pending_queue'));

-- A3. Append-only queue of late-returned units awaiting the supplier.
CREATE TABLE pending_supplier_returns (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    sales_return_item_id UUID NOT NULL UNIQUE REFERENCES sales_return_items(id) ON DELETE RESTRICT,
    product_id UUID NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
    batch_id UUID NOT NULL REFERENCES batches(id) ON DELETE RESTRICT,
    -- Supplier of the batch when the item was returned (NULL for opening-stock batches).
    supplier_id UUID REFERENCES suppliers(id) ON DELETE RESTRICT,
    quantity NUMERIC(12,2) NOT NULL CHECK (quantity > 0),
    -- Cost snapshot per base unit (= sale_items.unit_cost_price of the returned line).
    unit_cost NUMERIC(14,4) NOT NULL CHECK (unit_cost >= 0),
    -- pending -> sent_to_supplier -> supplier_credited; pending | sent_to_supplier -> written_off.
    -- Sending posts nothing to the supplier ledger; only the credit the supplier confirms does.
    status VARCHAR(30) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'sent_to_supplier', 'supplier_credited', 'written_off')),
    -- The supplier_returns document the item left the shop on (set when sent).
    supplier_return_id UUID REFERENCES supplier_returns(id) ON DELETE RESTRICT,
    sent_at TIMESTAMPTZ,
    sent_by UUID REFERENCES users(id) ON DELETE RESTRICT,
    -- The supplier's confirmed credit that closed the item (FK added after the credits table).
    supplier_credit_id UUID,
    -- Write-off reason (owner).
    resolution_reason TEXT,
    resolved_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES users(id) ON DELETE RESTRICT,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_pending_supplier_returns_sent CHECK (
        (supplier_return_id IS NULL AND sent_at IS NULL AND sent_by IS NULL)
        OR (supplier_return_id IS NOT NULL AND sent_at IS NOT NULL AND sent_by IS NOT NULL)
    ),
    CONSTRAINT chk_pending_supplier_returns_resolution CHECK (
        (status = 'pending'
            AND supplier_return_id IS NULL AND supplier_credit_id IS NULL
            AND resolved_at IS NULL AND resolved_by IS NULL)
        OR (status = 'sent_to_supplier'
            AND supplier_return_id IS NOT NULL AND supplier_credit_id IS NULL
            AND resolved_at IS NULL AND resolved_by IS NULL)
        OR (status = 'supplier_credited'
            AND supplier_return_id IS NOT NULL AND supplier_credit_id IS NOT NULL
            AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL)
        OR (status = 'written_off'
            AND supplier_credit_id IS NULL
            AND resolved_at IS NOT NULL AND resolved_by IS NOT NULL
            AND resolution_reason IS NOT NULL AND btrim(resolution_reason) <> '')
    )
);

CREATE INDEX idx_pending_supplier_returns_open ON pending_supplier_returns(created_at)
    WHERE status IN ('pending', 'sent_to_supplier');
CREATE INDEX idx_pending_supplier_returns_batch ON pending_supplier_returns(batch_id);
CREATE INDEX idx_pending_supplier_returns_supplier_return ON pending_supplier_returns(supplier_return_id);

-- Status moves forward only:
--   pending -> sent_to_supplier | written_off
--   sent_to_supplier -> supplier_credited | written_off (supplier refused)
-- supplier_credited and written_off are final. Identity/quantity/cost never change, and the send
-- details cannot be changed once set.
CREATE OR REPLACE FUNCTION protect_pending_supplier_return_update()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status IN ('supplier_credited', 'written_off') THEN
        RAISE EXCEPTION 'Pending supplier return % is already resolved (%) and is immutable', OLD.id, OLD.status;
    END IF;
    IF NOT (
        (OLD.status = 'pending' AND NEW.status IN ('sent_to_supplier', 'written_off'))
        OR (OLD.status = 'sent_to_supplier' AND NEW.status IN ('supplier_credited', 'written_off'))
    ) THEN
        RAISE EXCEPTION 'Pending supplier return % cannot move from % to %', OLD.id, OLD.status, NEW.status;
    END IF;
    IF OLD.supplier_return_id IS NOT NULL AND (
           NEW.supplier_return_id IS DISTINCT FROM OLD.supplier_return_id
        OR NEW.sent_at IS DISTINCT FROM OLD.sent_at
        OR NEW.sent_by IS DISTINCT FROM OLD.sent_by)
    THEN
        RAISE EXCEPTION 'The send details of pending supplier return % cannot change', OLD.id;
    END IF;
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.sales_return_item_id IS DISTINCT FROM OLD.sales_return_item_id
       OR NEW.product_id IS DISTINCT FROM OLD.product_id
       OR NEW.batch_id IS DISTINCT FROM OLD.batch_id
       OR NEW.supplier_id IS DISTINCT FROM OLD.supplier_id
       OR NEW.quantity IS DISTINCT FROM OLD.quantity
       OR NEW.unit_cost IS DISTINCT FROM OLD.unit_cost
       OR NEW.created_by IS DISTINCT FROM OLD.created_by
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
        RAISE EXCEPTION 'Only the status and resolution fields of a pending supplier return may change';
    END IF;
    NEW.updated_at := NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_pending_supplier_returns_forward_only
    BEFORE UPDATE ON pending_supplier_returns
    FOR EACH ROW EXECUTE FUNCTION protect_pending_supplier_return_update();
CREATE TRIGGER trg_no_delete_pending_supplier_returns
    BEFORE DELETE ON pending_supplier_returns
    FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
CREATE TRIGGER trg_no_trunc_pending_supplier_returns
    BEFORE TRUNCATE ON pending_supplier_returns
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_truncate_on_ledger();

-- Supplier return lines that resolved a queue entry.
ALTER TABLE supplier_return_items ADD COLUMN pending_supplier_return_id UUID UNIQUE
    REFERENCES pending_supplier_returns(id) ON DELETE RESTRICT;

-- A3b. The credit the supplier actually confirmed for a shipment sent from the queue (append-only).
-- One credit per supplier_returns document; it is the only thing that posts to the supplier ledger.
CREATE TABLE supplier_return_credits (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    supplier_return_id UUID NOT NULL UNIQUE REFERENCES supplier_returns(id) ON DELETE RESTRICT,
    supplier_id UUID NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
    amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
    -- Value at cost of the items credited, kept to show the difference to what was confirmed.
    value_at_cost NUMERIC(12,2) NOT NULL CHECK (value_at_cost >= 0),
    reference VARCHAR(100) NOT NULL CHECK (btrim(reference) <> ''),
    notes TEXT,
    business_date DATE NOT NULL,
    idempotency_key VARCHAR(100) NOT NULL,
    idempotency_hash VARCHAR(64) NOT NULL,
    created_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_supplier_return_credits_idempotency UNIQUE (created_by, idempotency_key)
);
CREATE TRIGGER trg_supplier_return_credits_immutable
    BEFORE UPDATE OR DELETE ON supplier_return_credits
    FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
CREATE TRIGGER trg_no_trunc_supplier_return_credits
    BEFORE TRUNCATE ON supplier_return_credits
    FOR EACH STATEMENT EXECUTE FUNCTION prevent_truncate_on_ledger();

ALTER TABLE pending_supplier_returns ADD CONSTRAINT fk_pending_supplier_returns_credit
    FOREIGN KEY (supplier_credit_id) REFERENCES supplier_return_credits(id) ON DELETE RESTRICT;

-- A4. Return window setting (replaces sales_settings.return_window_days).
INSERT INTO settings (key, value, description)
SELECT 'customer_return_window_days',
       jsonb_build_object('days', COALESCE((SELECT (value->>'return_window_days')::int FROM settings WHERE key = 'sales_settings'), 7)),
       'Customer returns within this many days of the bill date are restocked; later returns go to the supplier-return queue'
ON CONFLICT (key) DO NOTHING;
UPDATE settings SET value = value - 'return_window_days', updated_at = NOW() WHERE key = 'sales_settings';

-- ============================================================================
-- PART B: loose tablets
-- ============================================================================

-- Optional explicit price for one loose base unit (overrides the rounded pack price / pack size).
ALTER TABLE products ADD COLUMN loose_price NUMERIC(12,2) CHECK (loose_price IS NULL OR loose_price > 0);

-- B0. The pack price (MRP of one pack, as printed and entered) is the selling-price source of truth.
-- batches.mrp stays the MRP per base unit (2 dp) for per-unit displays and valuation; it cannot hold
-- 25.00 / 12 exactly, so a pack is never priced from it when pack_price applies.
-- pack_size is the pack the price refers to (the pack size when the batch was received).
ALTER TABLE batches ADD COLUMN pack_size INT;
ALTER TABLE batches ADD COLUMN pack_price NUMERIC(12,2);
UPDATE batches b
SET pack_size = GREATEST(p.pack_size, 1),
    pack_price = ROUND(b.mrp * GREATEST(p.pack_size, 1), 2)
FROM products p
WHERE p.id = b.product_id;

-- Inserts that do not give a pack price (older code paths, direct SQL) get the per-unit MRP x pack size.
CREATE OR REPLACE FUNCTION default_batch_pack_price()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.pack_size IS NULL THEN
        SELECT GREATEST(pack_size, 1) INTO NEW.pack_size FROM products WHERE id = NEW.product_id;
    END IF;
    IF NEW.pack_price IS NULL THEN
        NEW.pack_price := ROUND(NEW.mrp * NEW.pack_size, 2);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_batches_default_pack_price
    BEFORE INSERT ON batches
    FOR EACH ROW EXECUTE FUNCTION default_batch_pack_price();

ALTER TABLE batches ALTER COLUMN pack_size SET NOT NULL;
ALTER TABLE batches ALTER COLUMN pack_price SET NOT NULL;
ALTER TABLE batches ADD CONSTRAINT chk_batches_pack_size CHECK (pack_size > 0);
ALTER TABLE batches ADD CONSTRAINT chk_batches_pack_price CHECK (pack_price >= 0);

-- B0b. Exact sale-line amounts. A pack of 12 at 25.00 is 25.00; no per-unit price at 2 dp can
-- express that (12 x 2.08 = 24.96). New lines store the exact gross of the slice and the price per
-- entered unit (pack price or loose price); unit_selling_price becomes the informational per-base-unit
-- price at 4 dp. Lines from before this migration keep the old rule (gross_amount IS NULL).
ALTER TABLE sale_items ALTER COLUMN unit_selling_price TYPE NUMERIC(14,4);
ALTER TABLE sale_items ADD COLUMN gross_amount NUMERIC(12,2) CHECK (gross_amount IS NULL OR gross_amount >= 0);
ALTER TABLE sale_items ADD COLUMN entered_unit_price NUMERIC(12,2) CHECK (entered_unit_price IS NULL OR entered_unit_price >= 0);
ALTER TABLE sale_items DROP CONSTRAINT IF EXISTS chk_sale_items_line_total;
ALTER TABLE sale_items ADD CONSTRAINT chk_sale_items_line_total CHECK (
    (gross_amount IS NULL AND line_total = ROUND((quantity * unit_selling_price) - discount_amount, 2))
    OR (gross_amount IS NOT NULL AND line_total = gross_amount - discount_amount)
);

-- Sale lines: how the line was entered. quantity stays in base units (stock unit).
-- entered_quantity = quantity / pack_size_snapshot for 'pack', = quantity for 'loose'
-- (per FEFO slice, so a pack split across two batches shows fractional packs per slice).
-- line_no groups the FEFO slices of one cart line. Lines sold before 8c have pack_size_snapshot 1,
-- sell_mode 'pack' and NULL entered_quantity / line_no: they were sold by the base unit.
ALTER TABLE sale_items ADD COLUMN sell_mode VARCHAR(10) NOT NULL DEFAULT 'pack' CHECK (sell_mode IN ('pack', 'loose'));
ALTER TABLE sale_items ADD COLUMN pack_size_snapshot INT NOT NULL DEFAULT 1 CHECK (pack_size_snapshot > 0);
ALTER TABLE sale_items ADD COLUMN entered_quantity NUMERIC(14,4) CHECK (entered_quantity IS NULL OR entered_quantity > 0);
ALTER TABLE sale_items ADD COLUMN line_no INT CHECK (line_no IS NULL OR line_no > 0);
ALTER TABLE sale_items ADD CONSTRAINT chk_sale_items_loose_pack_size CHECK (sell_mode = 'pack' OR pack_size_snapshot > 1);

-- Held bills keep the mode of each line (quantity is in the entered unit, as before).
ALTER TABLE hold_bill_items ADD COLUMN sell_mode VARCHAR(10) NOT NULL DEFAULT 'pack' CHECK (sell_mode IN ('pack', 'loose'));
-- Bills held before 8c stored base-unit quantities. For multi-unit packs that is a loose quantity.
UPDATE hold_bill_items hbi SET sell_mode = 'loose'
FROM products p, hold_bills hb
WHERE p.id = hbi.product_id AND hb.id = hbi.hold_bill_id AND hb.status = 'held' AND p.pack_size > 1;

INSERT INTO settings (key, value, description)
VALUES ('loose_price_rounding', '{"step": 0.50}'::jsonb,
        'Loose unit price = pack price / pack size, rounded UP to a multiple of this step (LKR)')
ON CONFLICT (key) DO NOTHING;

-- ============================================================================
-- PART C: VAT
-- ============================================================================

ALTER TABLE products ADD COLUMN is_taxable BOOLEAN NOT NULL DEFAULT true;

-- Per-line tax (after the line's bill-discount share, rounded per line to 2 decimals).
ALTER TABLE sale_items ADD COLUMN tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0.00 CHECK (tax_amount >= 0);
ALTER TABLE sale_items ADD COLUMN is_taxable BOOLEAN NOT NULL DEFAULT true;

-- Rate and mode in force when the bill was made.
ALTER TABLE sales ADD COLUMN tax_rate NUMERIC(5,2) NOT NULL DEFAULT 0.00 CHECK (tax_rate >= 0 AND tax_rate <= 100);
ALTER TABLE sales ADD COLUMN tax_inclusive BOOLEAN NOT NULL DEFAULT false;

-- Tax-inclusive prices: the tax is already inside subtotal, so it is not added again.
ALTER TABLE sales DROP CONSTRAINT chk_sales_total_calc;
ALTER TABLE sales ADD CONSTRAINT chk_sales_total_calc CHECK (
    total_amount = (subtotal - discount_amount + CASE WHEN tax_inclusive THEN 0 ELSE tax_amount END)
);

-- Keep the sales immutability trigger in step with the new financial columns.
CREATE OR REPLACE FUNCTION protect_sales_update()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status = 'voided' THEN
        RAISE EXCEPTION 'Cannot modify a voided sale';
    END IF;

    IF NEW.status = 'voided' THEN
        IF NEW.void_reason IS NULL OR TRIM(NEW.void_reason) = '' THEN
            RAISE EXCEPTION 'Void reason is mandatory when voiding a sale';
        END IF;
        IF NEW.voided_by IS NULL THEN
            RAISE EXCEPTION 'voided_by is mandatory when voiding a sale';
        END IF;
        IF NEW.voided_at IS NULL THEN
            RAISE EXCEPTION 'voided_at is mandatory when voiding a sale';
        END IF;

        IF NEW.id IS DISTINCT FROM OLD.id OR
           NEW.bill_no IS DISTINCT FROM OLD.bill_no OR
           NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR
           NEW.idempotency_hash IS DISTINCT FROM OLD.idempotency_hash OR
           NEW.customer_id IS DISTINCT FROM OLD.customer_id OR
           NEW.has_rx_items IS DISTINCT FROM OLD.has_rx_items OR
           NEW.subtotal IS DISTINCT FROM OLD.subtotal OR
           NEW.discount_amount IS DISTINCT FROM OLD.discount_amount OR
           NEW.discount_percent IS DISTINCT FROM OLD.discount_percent OR
           NEW.tax_amount IS DISTINCT FROM OLD.tax_amount OR
           NEW.tax_rate IS DISTINCT FROM OLD.tax_rate OR
           NEW.tax_inclusive IS DISTINCT FROM OLD.tax_inclusive OR
           NEW.total_amount IS DISTINCT FROM OLD.total_amount OR
           NEW.paid_amount IS DISTINCT FROM OLD.paid_amount OR
           NEW.tendered_amount IS DISTINCT FROM OLD.tendered_amount OR
           NEW.change_amount IS DISTINCT FROM OLD.change_amount OR
           NEW.balance_due IS DISTINCT FROM OLD.balance_due OR
           NEW.payment_status IS DISTINCT FROM OLD.payment_status OR
           NEW.doctor_name IS DISTINCT FROM OLD.doctor_name OR
           NEW.patient_name IS DISTINCT FROM OLD.patient_name OR
           NEW.notes IS DISTINCT FROM OLD.notes OR
           NEW.cashier_id IS DISTINCT FROM OLD.cashier_id OR
           NEW.created_at IS DISTINCT FROM OLD.created_at
        THEN
            RAISE EXCEPTION 'Direct update of sales records is prohibited except for voiding with reason, voided_by, and voided_at';
        END IF;

        NEW.updated_at := NOW();
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Direct update of sales records is prohibited except for voiding with reason, voided_by, and voided_at';
END;
$$ LANGUAGE plpgsql;

INSERT INTO settings (key, value, description)
VALUES ('prices_include_tax', '{"enabled": false}'::jsonb,
        'false = VAT is added on top of shelf prices; true = shelf prices already include VAT')
ON CONFLICT (key) DO NOTHING;

-- Receipt header/footer reuse the existing shop_details and receipt_settings keys (seeded by the
-- reference seed but not printed before 8c). Blank fields are not printed.
INSERT INTO settings (key, value, description)
VALUES ('shop_details', '{"name": "", "address": "", "phone": "", "vat_registration_no": ""}'::jsonb,
        'Pharmacy name, address, phone and VAT registration number printed on receipts'),
       ('receipt_settings', '{"footer": ""}'::jsonb,
        'Receipt footer text (for example the return policy)')
ON CONFLICT (key) DO NOTHING;
UPDATE settings SET value = '{"vat_registration_no": ""}'::jsonb || value, updated_at = NOW()
WHERE key = 'shop_details' AND NOT (value ? 'vat_registration_no');

-- ============================================================================
-- PART D: supplier credit terms and due dates
-- ============================================================================

ALTER TABLE suppliers ADD COLUMN credit_days INT NOT NULL DEFAULT 0 CHECK (credit_days >= 0);
ALTER TABLE suppliers ADD COLUMN credit_limit NUMERIC(12,2) CHECK (credit_limit IS NULL OR credit_limit >= 0);

ALTER TABLE purchases ADD COLUMN due_date DATE;

-- Backfill: purchase date + the supplier's credit days (0 for every existing supplier => due on
-- the purchase date). purchases has a voided-row immutability trigger and updated_at/closed-day
-- triggers; the one-off backfill bypasses user triggers so voided rows and updated_at stay as they were.
ALTER TABLE purchases DISABLE TRIGGER USER;
UPDATE purchases p
SET due_date = p.purchase_date + s.credit_days
FROM suppliers s
WHERE s.id = p.supplier_id AND p.due_date IS NULL;
ALTER TABLE purchases ENABLE TRIGGER USER;

-- New purchases without an explicit due date (owner override) get purchase date + credit days.
CREATE OR REPLACE FUNCTION default_purchase_due_date()
RETURNS TRIGGER AS $$
BEGIN
    IF NEW.due_date IS NULL THEN
        SELECT NEW.purchase_date + s.credit_days INTO NEW.due_date
        FROM suppliers s WHERE s.id = NEW.supplier_id;
        NEW.due_date := COALESCE(NEW.due_date, NEW.purchase_date);
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_purchases_default_due_date
    BEFORE INSERT ON purchases
    FOR EACH ROW EXECUTE FUNCTION default_purchase_due_date();

ALTER TABLE purchases ALTER COLUMN due_date SET NOT NULL;
ALTER TABLE purchases ADD CONSTRAINT chk_purchases_due_date CHECK (due_date >= purchase_date);
CREATE INDEX idx_purchases_due_date ON purchases(due_date) WHERE status = 'received';

INSERT INTO settings (key, value, description)
VALUES ('block_over_supplier_limit', '{"enabled": false}'::jsonb,
        'true = reject a purchase that takes a supplier over its credit limit; false = warn only')
ON CONFLICT (key) DO NOTHING;

-- ============================================================================
-- PART E: customer opening balances
-- ============================================================================

ALTER TABLE customer_ledger DROP CONSTRAINT IF EXISTS customer_ledger_entry_type_check;
ALTER TABLE customer_ledger ADD CONSTRAINT customer_ledger_entry_type_check
    CHECK (entry_type IN ('credit_sale', 'payment', 'return_refund', 'adjustment', 'opening_balance'));

-- Business date the entry belongs to when it differs from created_at (opening balances: as_of_date).
ALTER TABLE customer_ledger ADD COLUMN effective_date DATE;
ALTER TABLE customer_ledger ADD CONSTRAINT chk_customer_ledger_opening CHECK (
    entry_type <> 'opening_balance' OR (effective_date IS NOT NULL AND amount > 0)
);
CREATE UNIQUE INDEX uq_customer_ledger_one_opening
    ON customer_ledger(customer_id) WHERE entry_type = 'opening_balance';

CREATE TABLE customer_opening_balance_imports (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    file_hash VARCHAR(64) NOT NULL UNIQUE,
    filename VARCHAR(255),
    row_count INT NOT NULL CHECK (row_count > 0),
    customers_created INT NOT NULL DEFAULT 0 CHECK (customers_created >= 0),
    total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount > 0),
    imported_by UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_customer_opening_balance_imports_immutable
    BEFORE UPDATE OR DELETE ON customer_opening_balance_imports
    FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

-- ============================================================================
-- Privileges for pharmacy_app (least privilege; default privileges would grant UPDATE)
-- ============================================================================
REVOKE ALL ON pending_supplier_returns FROM pharmacy_app;
GRANT SELECT, INSERT ON pending_supplier_returns TO pharmacy_app;
GRANT UPDATE (status, supplier_return_id, sent_at, sent_by, supplier_credit_id,
              resolution_reason, resolved_at, resolved_by)
    ON pending_supplier_returns TO pharmacy_app;

REVOKE ALL ON supplier_return_credits FROM pharmacy_app;
GRANT SELECT, INSERT ON supplier_return_credits TO pharmacy_app;

REVOKE ALL ON customer_opening_balance_imports FROM pharmacy_app;
GRANT SELECT, INSERT ON customer_opening_balance_imports TO pharmacy_app;


-- Down Migration

REVOKE ALL ON customer_opening_balance_imports FROM pharmacy_app;
DROP TABLE IF EXISTS customer_opening_balance_imports CASCADE;

DROP INDEX IF EXISTS uq_customer_ledger_one_opening;
ALTER TABLE customer_ledger DROP CONSTRAINT IF EXISTS chk_customer_ledger_opening;
ALTER TABLE customer_ledger DROP COLUMN IF EXISTS effective_date;
-- Opening-balance rows cannot be expressed in the old schema; Down fails loudly if any exist.
ALTER TABLE customer_ledger DROP CONSTRAINT IF EXISTS customer_ledger_entry_type_check;
ALTER TABLE customer_ledger ADD CONSTRAINT customer_ledger_entry_type_check
    CHECK (entry_type IN ('credit_sale', 'payment', 'return_refund', 'adjustment'));

DELETE FROM settings WHERE key IN ('block_over_supplier_limit', 'prices_include_tax', 'loose_price_rounding');
-- shop_details / receipt_settings predate 8c (reference seed); only the added field is removed.
UPDATE settings SET value = value - 'vat_registration_no', updated_at = NOW() WHERE key = 'shop_details';

DROP INDEX IF EXISTS idx_purchases_due_date;
DROP TRIGGER IF EXISTS trg_purchases_default_due_date ON purchases;
DROP FUNCTION IF EXISTS default_purchase_due_date();
ALTER TABLE purchases DROP CONSTRAINT IF EXISTS chk_purchases_due_date;
ALTER TABLE purchases DROP COLUMN IF EXISTS due_date;
ALTER TABLE suppliers DROP COLUMN IF EXISTS credit_limit;
ALTER TABLE suppliers DROP COLUMN IF EXISTS credit_days;

-- Restore the step 5 sales immutability trigger and total check.
CREATE OR REPLACE FUNCTION protect_sales_update()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status = 'voided' THEN
        RAISE EXCEPTION 'Cannot modify a voided sale';
    END IF;

    IF NEW.status = 'voided' THEN
        IF NEW.void_reason IS NULL OR TRIM(NEW.void_reason) = '' THEN
            RAISE EXCEPTION 'Void reason is mandatory when voiding a sale';
        END IF;
        IF NEW.voided_by IS NULL THEN
            RAISE EXCEPTION 'voided_by is mandatory when voiding a sale';
        END IF;
        IF NEW.voided_at IS NULL THEN
            RAISE EXCEPTION 'voided_at is mandatory when voiding a sale';
        END IF;

        IF NEW.id IS DISTINCT FROM OLD.id OR
           NEW.bill_no IS DISTINCT FROM OLD.bill_no OR
           NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key OR
           NEW.idempotency_hash IS DISTINCT FROM OLD.idempotency_hash OR
           NEW.customer_id IS DISTINCT FROM OLD.customer_id OR
           NEW.has_rx_items IS DISTINCT FROM OLD.has_rx_items OR
           NEW.subtotal IS DISTINCT FROM OLD.subtotal OR
           NEW.discount_amount IS DISTINCT FROM OLD.discount_amount OR
           NEW.discount_percent IS DISTINCT FROM OLD.discount_percent OR
           NEW.tax_amount IS DISTINCT FROM OLD.tax_amount OR
           NEW.total_amount IS DISTINCT FROM OLD.total_amount OR
           NEW.paid_amount IS DISTINCT FROM OLD.paid_amount OR
           NEW.tendered_amount IS DISTINCT FROM OLD.tendered_amount OR
           NEW.change_amount IS DISTINCT FROM OLD.change_amount OR
           NEW.balance_due IS DISTINCT FROM OLD.balance_due OR
           NEW.payment_status IS DISTINCT FROM OLD.payment_status OR
           NEW.doctor_name IS DISTINCT FROM OLD.doctor_name OR
           NEW.patient_name IS DISTINCT FROM OLD.patient_name OR
           NEW.notes IS DISTINCT FROM OLD.notes OR
           NEW.cashier_id IS DISTINCT FROM OLD.cashier_id OR
           NEW.created_at IS DISTINCT FROM OLD.created_at
        THEN
            RAISE EXCEPTION 'Direct update of sales records is prohibited except for voiding with reason, voided_by, and voided_at';
        END IF;

        NEW.updated_at := NOW();
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'Direct update of sales records is prohibited except for voiding with reason, voided_by, and voided_at';
END;
$$ LANGUAGE plpgsql;

-- Fails if a tax-inclusive sale exists (its total no longer satisfies the old check).
ALTER TABLE sales DROP CONSTRAINT IF EXISTS chk_sales_total_calc;
ALTER TABLE sales ADD CONSTRAINT chk_sales_total_calc CHECK (
    total_amount = (subtotal - discount_amount + tax_amount)
);
ALTER TABLE sales DROP COLUMN IF EXISTS tax_inclusive;
ALTER TABLE sales DROP COLUMN IF EXISTS tax_rate;
ALTER TABLE sale_items DROP COLUMN IF EXISTS is_taxable;
ALTER TABLE sale_items DROP COLUMN IF EXISTS tax_amount;
ALTER TABLE products DROP COLUMN IF EXISTS is_taxable;

ALTER TABLE hold_bill_items DROP COLUMN IF EXISTS sell_mode;
ALTER TABLE sale_items DROP CONSTRAINT IF EXISTS chk_sale_items_loose_pack_size;
ALTER TABLE sale_items DROP COLUMN IF EXISTS line_no;
ALTER TABLE sale_items DROP COLUMN IF EXISTS entered_quantity;
ALTER TABLE sale_items DROP COLUMN IF EXISTS pack_size_snapshot;
ALTER TABLE sale_items DROP COLUMN IF EXISTS sell_mode;
-- Sale lines priced from pack prices keep their exact totals; the old per-unit rule is restored for
-- new rows only (NOT VALID), since those totals cannot be re-expressed at 2-dp unit prices.
ALTER TABLE sale_items DROP CONSTRAINT IF EXISTS chk_sale_items_line_total;
ALTER TABLE sale_items DROP COLUMN IF EXISTS entered_unit_price;
ALTER TABLE sale_items DROP COLUMN IF EXISTS gross_amount;
ALTER TABLE sale_items ALTER COLUMN unit_selling_price TYPE NUMERIC(12,2);
ALTER TABLE sale_items ADD CONSTRAINT chk_sale_items_line_total
    CHECK (line_total = ROUND((quantity * unit_selling_price) - discount_amount, 2)) NOT VALID;
DROP TRIGGER IF EXISTS trg_batches_default_pack_price ON batches;
DROP FUNCTION IF EXISTS default_batch_pack_price();
ALTER TABLE batches DROP CONSTRAINT IF EXISTS chk_batches_pack_price;
ALTER TABLE batches DROP CONSTRAINT IF EXISTS chk_batches_pack_size;
ALTER TABLE batches DROP COLUMN IF EXISTS pack_price;
ALTER TABLE batches DROP COLUMN IF EXISTS pack_size;
ALTER TABLE products DROP COLUMN IF EXISTS loose_price;

-- Restore sales_settings.return_window_days from the dedicated setting.
UPDATE settings
SET value = value || jsonb_build_object(
        'return_window_days',
        COALESCE((SELECT (value->>'days')::int FROM settings WHERE key = 'customer_return_window_days'), 7)),
    updated_at = NOW()
WHERE key = 'sales_settings';
DELETE FROM settings WHERE key = 'customer_return_window_days';

ALTER TABLE supplier_return_items DROP COLUMN IF EXISTS pending_supplier_return_id;
ALTER TABLE pending_supplier_returns DROP CONSTRAINT IF EXISTS fk_pending_supplier_returns_credit;
REVOKE ALL ON supplier_return_credits FROM pharmacy_app;
DROP TABLE IF EXISTS supplier_return_credits CASCADE;
DROP TABLE IF EXISTS pending_supplier_returns CASCADE;
DROP FUNCTION IF EXISTS protect_pending_supplier_return_update();
ALTER TABLE supplier_returns DROP COLUMN IF EXISTS source;

ALTER TABLE sales_returns DROP COLUMN IF EXISTS days_since_sale;
ALTER TABLE sales_returns DROP COLUMN IF EXISTS is_late_return;
ALTER TABLE sales_return_items DROP COLUMN IF EXISTS tax_amount;
ALTER TABLE sales_return_items DROP CONSTRAINT IF EXISTS chk_sales_return_items_disposition_restock;
ALTER TABLE sales_return_items DROP CONSTRAINT IF EXISTS chk_sales_return_items_disposition;
DROP TRIGGER IF EXISTS trg_sales_return_items_default_disposition ON sales_return_items;
DROP FUNCTION IF EXISTS default_sales_return_item_disposition();
ALTER TABLE sales_return_items DROP COLUMN IF EXISTS disposition;
