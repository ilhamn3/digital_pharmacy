import Decimal from 'decimal.js';
import { z } from 'zod';
import { DEFAULT_LOOSE_STEP, MAX_LOOSE_STEP } from './pricing.service.js';

/**
 * Step 8c business settings. Each lives in its own `settings` row (JSONB), is edited by the owner
 * through PUT /api/v1/settings/:key (audited), and is validated here before it is saved.
 */

export interface Queryable {
  query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }>;
}

export const DEFAULT_RETURN_WINDOW_DAYS = 7;

export interface BusinessSettings {
  /** Percent, e.g. 18.00. 0 until the accountant confirms the VAT rate. */
  taxRate: Decimal;
  /** true = shelf prices already include VAT. */
  pricesIncludeTax: boolean;
  /** Loose price rounding step in LKR (rounded UP). */
  looseStep: Decimal;
  /** Returns within this many days of the bill date are restocked. */
  returnWindowDays: number;
  blockOverSupplierLimit: boolean;
  shop: { name: string; address: string; phone: string; vatRegistrationNo: string };
  receiptFooter: string;
}

const KEYS = [
  'tax_rate',
  'prices_include_tax',
  'loose_price_rounding',
  'customer_return_window_days',
  'sales_settings',
  'block_over_supplier_limit',
  'shop_details',
  'receipt_settings'
];

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Reads every Step 8c setting in one query, falling back to the documented defaults. */
export async function loadBusinessSettings(db: Queryable): Promise<BusinessSettings> {
  const res = await db.query(`SELECT key, value FROM settings WHERE key = ANY($1)`, [KEYS]);
  const map = new Map<string, any>(res.rows.map((r) => [r.key, r.value]));

  const rate = Number(map.get('tax_rate')?.rate ?? 0);
  const step = map.get('loose_price_rounding')?.step;
  const legacyWindow = map.get('sales_settings')?.return_window_days;
  const windowDays = Number(map.get('customer_return_window_days')?.days ?? legacyWindow ?? DEFAULT_RETURN_WINDOW_DAYS);
  const shop = map.get('shop_details') ?? {};
  const receipt = map.get('receipt_settings') ?? {};

  return {
    taxRate: Number.isFinite(rate) && rate >= 0 && rate <= 100 ? new Decimal(rate) : new Decimal(0),
    pricesIncludeTax: map.get('prices_include_tax')?.enabled === true,
    looseStep: typeof step === 'number' && step > 0 && step <= MAX_LOOSE_STEP.toNumber() ? new Decimal(step) : DEFAULT_LOOSE_STEP,
    returnWindowDays: Number.isInteger(windowDays) && windowDays >= 0 ? windowDays : DEFAULT_RETURN_WINDOW_DAYS,
    blockOverSupplierLimit: map.get('block_over_supplier_limit')?.enabled === true,
    shop: {
      name: str(shop.name),
      address: str(shop.address),
      phone: str(shop.phone),
      vatRegistrationNo: str(shop.vat_registration_no)
    },
    receiptFooter: str(receipt.footer)
  };
}

const twoDecimals = (n: number) => Number.isFinite(n) && Math.round(n * 100) === Number((n * 100).toFixed(6));

/** Value schemas for the settings this step owns. Other keys keep the generic validation. */
export const SETTING_VALUE_SCHEMAS: Record<string, z.ZodTypeAny> = {
  tax_rate: z.object({ rate: z.number().min(0).max(100).refine(twoDecimals, 'rate must have at most 2 decimals') }).passthrough(),
  prices_include_tax: z.object({ enabled: z.boolean() }).strict(),
  loose_price_rounding: z
    .object({
      step: z
        .number()
        .positive('step must be greater than 0')
        .max(MAX_LOOSE_STEP.toNumber())
        .refine(twoDecimals, 'step must have at most 2 decimals')
    })
    .strict(),
  customer_return_window_days: z.object({ days: z.number().int().min(0).max(365) }).strict(),
  block_over_supplier_limit: z.object({ enabled: z.boolean() }).strict(),
  // Step 8d. The rule between the three (start > urgent >= deadline) is checked in the settings route.
  supplier_return_window_start_days: z.object({ days: z.number().int().min(1).max(730) }).strict(),
  supplier_return_urgent_days: z.object({ days: z.number().int().min(1).max(730) }).strict(),
  supplier_return_deadline_days: z.object({ days: z.number().int().min(1).max(730) }).strict(),
  shop_details: z
    .object({
      name: z.string().max(100).optional(),
      address: z.string().max(200).optional(),
      phone: z.string().max(60).optional(),
      email: z.string().max(120).optional(),
      registration_no: z.string().max(60).optional(),
      vat_registration_no: z.string().max(40).optional()
    })
    .passthrough(),
  receipt_settings: z.object({ footer: z.string().max(300).optional() }).passthrough()
};
