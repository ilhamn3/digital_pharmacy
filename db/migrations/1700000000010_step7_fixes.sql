-- Up Migration
-- Migration: 1700000000010_step7_fixes.sql
-- Step 7 Fixes: balance_due_reduction, owner_override_reason, day_end snapshot fields, supplier_payments closed-day guard

-- 1. Sales Returns enhancements
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS balance_due_reduction NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS owner_override_reason TEXT;

-- 2. Day-End Closes enhancements (snapshot completeness & float override audit)
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS opening_float_override_reason TEXT;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS credit_refunds NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS sales_count INT NOT NULL DEFAULT 0;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS returns_count INT NOT NULL DEFAULT 0;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS repayments_count INT NOT NULL DEFAULT 0;

-- 3. Supplier Payments business_date + closed-day trigger guard
ALTER TABLE supplier_payments ADD COLUMN IF NOT EXISTS business_date DATE;
UPDATE supplier_payments SET business_date = (created_at AT TIME ZONE 'Asia/Colombo')::date WHERE business_date IS NULL;
ALTER TABLE supplier_payments ALTER COLUMN business_date SET NOT NULL;
ALTER TABLE supplier_payments ALTER COLUMN business_date SET DEFAULT ((NOW() AT TIME ZONE 'Asia/Colombo')::date);

CREATE OR REPLACE FUNCTION check_business_date_not_closed()
RETURNS TRIGGER AS $$
DECLARE
    v_target_date DATE;
    v_is_closed BOOLEAN;
BEGIN
    IF TG_TABLE_NAME = 'sales' THEN
        v_target_date := (NEW.created_at AT TIME ZONE 'Asia/Colombo')::date;
        IF TG_OP = 'UPDATE' AND OLD.status <> 'voided' AND NEW.status = 'voided' THEN
            v_target_date := (OLD.created_at AT TIME ZONE 'Asia/Colombo')::date;
        END IF;
    ELSIF TG_TABLE_NAME IN ('sales_returns', 'customer_payments', 'supplier_returns', 'supplier_payments') THEN
        v_target_date := NEW.business_date;
    ELSE
        v_target_date := (NEW.created_at AT TIME ZONE 'Asia/Colombo')::date;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM day_end_closes
        WHERE business_date = v_target_date AND status = 'closed'
    ) INTO v_is_closed;

    IF v_is_closed THEN
        RAISE EXCEPTION 'Cannot record or modify transaction: Business day % has already been finalized and closed.', v_target_date;
    END IF;

    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_supp_payments_closed_day ON supplier_payments;
CREATE TRIGGER trg_supp_payments_closed_day
    BEFORE INSERT ON supplier_payments
    FOR EACH ROW
    EXECUTE FUNCTION check_business_date_not_closed();

-- 4. Settings: ensure cashier_can_return and cashier_return_max_amount defaults exist
INSERT INTO settings (key, value, description, updated_at)
VALUES (
    'sales_settings',
    '{"return_window_days": 7, "sale_void_same_day_only": true, "cashier_can_return": false, "cashier_return_max_amount": 0}',
    'Sales return and void policy settings',
    NOW()
)
ON CONFLICT (key) DO UPDATE
SET value = '{"cashier_can_return": false, "cashier_return_max_amount": 0}'::jsonb || COALESCE(settings.value::jsonb, '{}'::jsonb),
    updated_at = NOW();

-- Down Migration

DROP TRIGGER IF EXISTS trg_supp_payments_closed_day ON supplier_payments;
ALTER TABLE supplier_payments DROP COLUMN IF EXISTS business_date;

ALTER TABLE day_end_closes DROP COLUMN IF EXISTS repayments_count;
ALTER TABLE day_end_closes DROP COLUMN IF EXISTS returns_count;
ALTER TABLE day_end_closes DROP COLUMN IF EXISTS sales_count;
ALTER TABLE day_end_closes DROP COLUMN IF EXISTS credit_refunds;
ALTER TABLE day_end_closes DROP COLUMN IF EXISTS opening_float_override_reason;

ALTER TABLE sales_returns DROP COLUMN IF EXISTS owner_override_reason;
ALTER TABLE sales_returns DROP COLUMN IF EXISTS balance_due_reduction;
