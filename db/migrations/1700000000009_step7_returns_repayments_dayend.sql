-- Up Migration
-- Migration: 1700000000009_step7_returns_repayments_dayend.sql
-- Step 7: Returns, customer repayments, day-end close, closed-day immutability

-- 1. Sales Returns Table Enhancements
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS idempotency_hash VARCHAR(64);
ALTER TABLE sales_returns ADD COLUMN IF NOT EXISTS business_date DATE;

UPDATE sales_returns SET business_date = (created_at AT TIME ZONE 'Asia/Colombo')::date WHERE business_date IS NULL;
ALTER TABLE sales_returns ALTER COLUMN business_date SET NOT NULL;
ALTER TABLE sales_returns ALTER COLUMN business_date SET DEFAULT ((NOW() AT TIME ZONE 'Asia/Colombo')::date);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sales_returns_user_idempotency 
    ON sales_returns(processed_by, idempotency_key) 
    WHERE idempotency_key IS NOT NULL;

-- 2. Sales Return Items Enhancements
ALTER TABLE sales_return_items ADD COLUMN IF NOT EXISTS unit_cost_price NUMERIC(14,4) NOT NULL DEFAULT 0.0000;
ALTER TABLE sales_return_items ADD COLUMN IF NOT EXISTS is_damaged BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE sales_return_items ADD COLUMN IF NOT EXISTS is_restocked BOOLEAN NOT NULL DEFAULT true;

-- 3. Supplier Returns Enhancements
ALTER TABLE supplier_returns ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);
ALTER TABLE supplier_returns ADD COLUMN IF NOT EXISTS idempotency_hash VARCHAR(64);
ALTER TABLE supplier_returns ADD COLUMN IF NOT EXISTS business_date DATE;

UPDATE supplier_returns SET business_date = (created_at AT TIME ZONE 'Asia/Colombo')::date WHERE business_date IS NULL;
ALTER TABLE supplier_returns ALTER COLUMN business_date SET NOT NULL;
ALTER TABLE supplier_returns ALTER COLUMN business_date SET DEFAULT ((NOW() AT TIME ZONE 'Asia/Colombo')::date);

CREATE UNIQUE INDEX IF NOT EXISTS uq_supplier_returns_user_idempotency 
    ON supplier_returns(processed_by, idempotency_key) 
    WHERE idempotency_key IS NOT NULL;

-- 4. Customer Payments Enhancements (Repayment of Credit)
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS payment_no VARCHAR(50);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS idempotency_hash VARCHAR(64);
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS allow_overpayment BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE customer_payments ADD COLUMN IF NOT EXISTS business_date DATE;

UPDATE customer_payments SET business_date = (created_at AT TIME ZONE 'Asia/Colombo')::date WHERE business_date IS NULL;
ALTER TABLE customer_payments ALTER COLUMN business_date SET NOT NULL;
ALTER TABLE customer_payments ALTER COLUMN business_date SET DEFAULT ((NOW() AT TIME ZONE 'Asia/Colombo')::date);

CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_payments_user_idempotency 
    ON customer_payments(received_by, idempotency_key) 
    WHERE idempotency_key IS NOT NULL;

-- Drop constraints restricting credit_balance to non-negative to allow overpayments (store credit)
ALTER TABLE customers DROP CONSTRAINT IF EXISTS customers_credit_balance_check;
ALTER TABLE customer_ledger DROP CONSTRAINT IF EXISTS customer_ledger_balance_after_check;

-- 5. Day-End Closes Table Enhancements
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS opening_float NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS expected_cash NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS counted_cash NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS cash_variance NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS transfer_sales NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS cash_refunds NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS card_refunds NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS total_refunds NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS customer_repayments NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS supplier_payouts NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS total_discounts NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS voids_total NUMERIC(12,2) NOT NULL DEFAULT 0.00;
ALTER TABLE day_end_closes ADD COLUMN IF NOT EXISTS voids_count INT NOT NULL DEFAULT 0;

-- 6. Trigger: Closed Day-End Immutability
CREATE OR REPLACE FUNCTION prevent_closed_day_end_mutation()
RETURNS TRIGGER AS $$
BEGIN
    IF OLD.status = 'closed' THEN
        RAISE EXCEPTION 'Day-end close record for date % is closed and immutable. Modifications and deletions are strictly prohibited.', OLD.business_date;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_day_end_closes_immutable ON day_end_closes;
CREATE TRIGGER trg_day_end_closes_immutable
    BEFORE UPDATE OR DELETE ON day_end_closes
    FOR EACH ROW
    EXECUTE FUNCTION prevent_closed_day_end_mutation();

-- 7. Trigger: Prevent Sales/Returns/Customer Payments on a Closed Day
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
    ELSIF TG_TABLE_NAME = 'sales_returns' THEN
        v_target_date := NEW.business_date;
    ELSIF TG_TABLE_NAME = 'customer_payments' THEN
        v_target_date := NEW.business_date;
    ELSIF TG_TABLE_NAME = 'supplier_returns' THEN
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

DROP TRIGGER IF EXISTS trg_sales_closed_day ON sales;
CREATE TRIGGER trg_sales_closed_day
    BEFORE INSERT OR UPDATE ON sales
    FOR EACH ROW
    EXECUTE FUNCTION check_business_date_not_closed();

DROP TRIGGER IF EXISTS trg_returns_closed_day ON sales_returns;
CREATE TRIGGER trg_returns_closed_day
    BEFORE INSERT ON sales_returns
    FOR EACH ROW
    EXECUTE FUNCTION check_business_date_not_closed();

DROP TRIGGER IF EXISTS trg_cust_payments_closed_day ON customer_payments;
CREATE TRIGGER trg_cust_payments_closed_day
    BEFORE INSERT ON customer_payments
    FOR EACH ROW
    EXECUTE FUNCTION check_business_date_not_closed();

DROP TRIGGER IF EXISTS trg_supp_returns_closed_day ON supplier_returns;
CREATE TRIGGER trg_supp_returns_closed_day
    BEFORE INSERT ON supplier_returns
    FOR EACH ROW
    EXECUTE FUNCTION check_business_date_not_closed();

-- 8. Settings: Ensure return_window_days setting exists
INSERT INTO settings (key, value, description, updated_at)
VALUES (
    'sales_settings',
    '{"return_window_days": 7, "sale_void_same_day_only": true}',
    'Sales return and void policy settings',
    NOW()
)
ON CONFLICT (key) DO UPDATE 
SET value = jsonb_set(
    COALESCE(settings.value::jsonb, '{}'::jsonb),
    '{return_window_days}',
    '7'::jsonb,
    true
),
updated_at = NOW();

-- 9. Permissions
GRANT SELECT, INSERT, UPDATE ON sales_returns, sales_return_items, supplier_returns, supplier_return_items, day_end_closes, customer_payments TO pharmacy_app;


-- Down Migration

DROP TRIGGER IF EXISTS trg_supp_returns_closed_day ON supplier_returns;
DROP TRIGGER IF EXISTS trg_cust_payments_closed_day ON customer_payments;
DROP TRIGGER IF EXISTS trg_returns_closed_day ON sales_returns;
DROP TRIGGER IF EXISTS trg_sales_closed_day ON sales;
DROP FUNCTION IF EXISTS check_business_date_not_closed();

DROP TRIGGER IF EXISTS trg_day_end_closes_immutable ON day_end_closes;
DROP FUNCTION IF EXISTS prevent_closed_day_end_mutation();

DROP INDEX IF EXISTS uq_customer_payments_user_idempotency;
ALTER TABLE customer_payments DROP COLUMN IF EXISTS business_date;
ALTER TABLE customer_payments DROP COLUMN IF EXISTS allow_overpayment;
ALTER TABLE customer_payments DROP COLUMN IF EXISTS idempotency_hash;
ALTER TABLE customer_payments DROP COLUMN IF EXISTS idempotency_key;
ALTER TABLE customer_payments DROP COLUMN IF EXISTS payment_no;

DROP INDEX IF EXISTS uq_supplier_returns_user_idempotency;
ALTER TABLE supplier_returns DROP COLUMN IF EXISTS business_date;
ALTER TABLE supplier_returns DROP COLUMN IF EXISTS idempotency_hash;
ALTER TABLE supplier_returns DROP COLUMN IF EXISTS idempotency_key;

ALTER TABLE sales_return_items DROP COLUMN IF EXISTS is_restocked;
ALTER TABLE sales_return_items DROP COLUMN IF EXISTS is_damaged;
ALTER TABLE sales_return_items DROP COLUMN IF EXISTS unit_cost_price;

DROP INDEX IF EXISTS uq_sales_returns_user_idempotency;
ALTER TABLE sales_returns DROP COLUMN IF EXISTS business_date;
ALTER TABLE sales_returns DROP COLUMN IF EXISTS idempotency_hash;
ALTER TABLE sales_returns DROP COLUMN IF EXISTS idempotency_key;
