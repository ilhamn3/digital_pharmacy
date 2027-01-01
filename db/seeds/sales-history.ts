/**
 * Sales history generator (DEV ONLY).
 *
 * Generates about six months of realistic pharmacy activity so that Phase 2
 * reports and the Phase 3 agent have data to work with before real sales exist.
 *
 * What it creates, through the same tables and rules the application uses:
 *   - A catalog of ~45 products (reuses the demo products, adds more, including
 *     Sinhala and Tamil names), 4 suppliers and ~24 credit customers.
 *   - Goods received notes (purchases, purchase_items, batches, 'purchase'
 *     stock movements, supplier_ledger credits) with drifting unit costs, so the
 *     same product has batches at different costs.
 *   - Sales allocated FEFO across batches (nearest expiry first, expired
 *     batches never sold), with the batch cost snapshot on every sale_items row,
 *     item and bill discounts within role limits, tax from settings.tax_rate,
 *     cash / card / bank transfer / split / partial / credit payments.
 *   - Same-day voids (stock restored, credit reversed), returns inside the
 *     return window (cash, card or store credit, some damaged and not restocked),
 *     customer repayments and supplier payments on 30-day terms.
 *   - A few sales between 00:00 and 01:00 Colombo time to exercise the
 *     UTC / Colombo business-date boundary.
 *   - Deliberate report edge cases: a dead-stock product, a product with an
 *     expired batch still holding stock, short-dated batches, a low-stock
 *     product, slow payers (old credit), and a 1000.00 box of 30 units.
 *
 * Rules:
 *   - Refuses to run when NODE_ENV=production.
 *   - Refuses to run unless ALLOW_DEV_SEED=yes is set (explicit confirmation).
 *   - Refuses to run unless the connected database name is on the allow-list
 *     (default: pharmacy_pos, pharmacy_dev, pharmacy_test; override with
 *     DEV_SEED_ALLOWED_DATABASES as a comma-separated list).
 *   - The API refuses to boot in production if this seed's marker row exists
 *     (see assertNoDevSeedInProduction in apps/api/src/db/pool.ts).
 *   - Idempotent: writes a marker row to `settings` (key `dev_seed_sales_history`)
 *     in the same transaction. If the marker exists the script does nothing.
 *     Financial tables are append-only (no deletes), so to regenerate, rebuild
 *     the database (drop the volume, migrate, seed again).
 *   - Refuses to mix with existing sales in the target date range.
 *   - Everything is written in ONE transaction: either all of it or nothing.
 *   - Deterministic: the same --seed, --end, --months and --bills-per-day give
 *     the same data (including UUIDs).
 *   - Audit log rows are NOT written for generated history.
 *
 * KEEP IN SYNC: this file re-implements the money and stock rules of
 *   POST /sales (FEFO, discounts, tax, payments, credit), POST /sales/:id/void,
 *   POST /sales/:id/return (bill-discount allocation, refund methods),
 *   customer repayments and GRN unit-cost rounding. When those rules change in
 *   apps/api/src/routes/*.ts, update this generator and its tests too.
 *
 * Usage (PowerShell):
 *   $env:ALLOW_DEV_SEED = 'yes'; npm run db:seed:sales-history
 *   $env:ALLOW_DEV_SEED = 'yes'; npm run db:seed:sales-history -- --months=6 --end=2026-12-03 --seed=42 --bills-per-day=165
 */
import { Pool } from 'pg';
import Decimal from 'decimal.js';
import dotenv from 'dotenv';
import path from 'path';
import { isSellableOn } from '../../apps/api/src/services/sellable-stock.service.js';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export const SALES_HISTORY_MARKER_KEY = 'dev_seed_sales_history';
export const SALES_HISTORY_VERSION = 1;
export const DEFAULT_ALLOWED_DATABASES = ['pharmacy_pos', 'pharmacy_dev', 'pharmacy_test'];

/** Database names the generator may write to (DEV_SEED_ALLOWED_DATABASES overrides the default). */
export function allowedSeedDatabases(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = (env.DEV_SEED_ALLOWED_DATABASES || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return configured.length > 0 ? configured : DEFAULT_ALLOWED_DATABASES;
}

/**
 * Throws unless it is safe to write generated history to the connected database:
 * not production, explicitly confirmed with ALLOW_DEV_SEED=yes, and an allow-listed database name.
 */
export async function assertDevSeedAllowed(db: Queryable, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.NODE_ENV === 'production') {
    throw new Error('Refusing to run the sales history generator in production (NODE_ENV=production).');
  }
  if (env.ALLOW_DEV_SEED !== 'yes') {
    throw new Error('Refusing to run the sales history generator: set ALLOW_DEV_SEED=yes to confirm this is a development database.');
  }
  const dbName: string = (await db.query('SELECT current_database() AS name')).rows[0].name;
  const allowed = allowedSeedDatabases(env);
  if (!allowed.includes(dbName)) {
    throw new Error(
      `Refusing to run the sales history generator on database '${dbName}': not in the allow-list (${allowed.join(', ')}). ` +
        'Set DEV_SEED_ALLOWED_DATABASES to change the list.'
    );
  }
  return dbName;
}

export interface SalesHistoryOptions {
  /** Number of months of history ending on `endDate`. Default 6. */
  months?: number;
  /** Last Colombo business date to generate (YYYY-MM-DD). Default: yesterday in Colombo. */
  endDate?: string;
  /** PRNG seed. Default 20261101. */
  seed?: number;
  /** Average bills per normal weekday. Default 165 (about 60,000 sale lines over 6 months). */
  billsPerDay?: number;
  /** Logger. Default console.log. */
  log?: (message: string) => void;
}

export interface SalesHistoryCounts {
  products: number;
  purchases: number;
  batches: number;
  sales: number;
  voidedSales: number;
  saleItems: number;
  payments: number;
  salesReturns: number;
  customerPayments: number;
  supplierPayments: number;
  stockMovements: number;
}

export interface SalesHistoryResult {
  skipped: boolean;
  reason?: string;
  from: string;
  to: string;
  seed: number;
  counts?: SalesHistoryCounts;
}

// ---------------------------------------------------------------------------
// Deterministic random numbers
// ---------------------------------------------------------------------------

class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  /** mulberry32: float in [0, 1). */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  float(min: number, max: number): number {
    return min + this.next() * (max - min);
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }
  weighted<T>(items: readonly T[], weights: readonly number[]): T {
    const total = weights.reduce((a, b) => a + b, 0);
    let r = this.next() * total;
    for (let i = 0; i < items.length; i++) {
      r -= weights[i];
      if (r < 0) return items[i];
    }
    return items[items.length - 1];
  }
  /** RFC 4122 version 4 UUID built from this generator (deterministic per seed). */
  uuid(): string {
    const b: number[] = [];
    for (let i = 0; i < 16; i++) b.push(Math.floor(this.next() * 256));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = b.map((x) => x.toString(16).padStart(2, '0')).join('');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  }
}

// ---------------------------------------------------------------------------
// Colombo date helpers (Asia/Colombo is a fixed UTC+05:30, no DST)
// ---------------------------------------------------------------------------

const COLOMBO_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 86400000;

function parseDate(d: string): number {
  const [y, m, day] = d.split('-').map(Number);
  return Date.UTC(y, m - 1, day);
}
function fmtDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
function addDays(d: string, n: number): string {
  return fmtDate(parseDate(d) + n * DAY_MS);
}
function addMonths(d: string, n: number): string {
  const [y, m, day] = d.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + n, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return fmtDate(target.getTime());
}
function daysBetween(a: string, b: string): number {
  return Math.round((parseDate(b) - parseDate(a)) / DAY_MS);
}
/** Colombo wall-clock time on business date `d` -> UTC instant. */
function colomboTime(d: string, h: number, min = 0, s = 0): Date {
  return new Date(parseDate(d) + ((h * 60 + min) * 60 + s) * 1000 - COLOMBO_OFFSET_MS);
}
function colomboDateOf(t: Date): string {
  return fmtDate(t.getTime() + COLOMBO_OFFSET_MS);
}
function compact(d: string): string {
  return d.replace(/-/g, '');
}
function todayColombo(): string {
  return colomboDateOf(new Date());
}

// ---------------------------------------------------------------------------
// Money helpers (decimal.js, ROUND_HALF_UP, same as the billing code)
// ---------------------------------------------------------------------------

const D = (v: Decimal.Value) => new Decimal(v);
const r2 = (v: Decimal) => v.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
const r4 = (v: Decimal) => v.toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
const ZERO = D(0);

// ---------------------------------------------------------------------------
// Reference data
// ---------------------------------------------------------------------------

type Profile = 'normal' | 'short' | 'expired' | 'dead' | 'lowstock' | 'box';

interface CatalogEntry {
  code: string;
  barcode: string;
  name: string;
  generic: string | null;
  category: string;
  unit: string;
  packSize: number;
  rx: boolean;
  /** Cost of one pack from the supplier (Rs.). */
  packCost: string;
  /** MRP per unit = unit cost x markup (rounded to a shelf price). */
  markup: number;
  /** Relative popularity: expected sale lines per day at 140 bills/day. */
  linesPerDay: number;
  /** Quantity per sale line, in units. */
  qty: [number, number];
  supplier: number;
  profile: Profile;
}

/** Demo products from db/seeds/demo.ts are reused by barcode; their catalog row is not changed. */
const CATALOG: CatalogEntry[] = [
  // Demo products
  { code: 'PAN', barcode: '8901234567890', name: 'Panadol 500mg', generic: 'Paracetamol', category: 'Analgesics', unit: 'tablet', packSize: 10, rx: false, packCost: '25.00', markup: 1.6, linesPerDay: 22, qty: [6, 20], supplier: 0, profile: 'normal' },
  { code: 'AMX', barcode: '8901234567891', name: 'Amoxicillin 250mg DT', generic: 'Amoxicillin Trihydrate Dispersible', category: 'Antibiotics', unit: 'tablet', packSize: 10, rx: true, packCost: '100.00', markup: 1.6, linesPerDay: 4, qty: [10, 15], supplier: 1, profile: 'short' },
  { code: 'OMP', barcode: '8901234567892', name: 'Omep 20mg', generic: 'Omeprazole', category: 'Gastrointestinal', unit: 'capsule', packSize: 14, rx: true, packCost: '168.00', markup: 1.65, linesPerDay: 6, qty: [14, 28], supplier: 1, profile: 'normal' },
  { code: 'GLU', barcode: '8901234567893', name: 'Glucophage 500mg', generic: 'Metformin Hydrochloride', category: 'Antidiabetic', unit: 'tablet', packSize: 10, rx: true, packCost: '52.00', markup: 1.63, linesPerDay: 8, qty: [30, 60], supplier: 0, profile: 'normal' },
  { code: 'VEN', barcode: '8901234567896', name: 'Ventolin Inhaler 100mcg', generic: 'Salbutamol Sulfate', category: 'Respiratory', unit: 'inhaler', packSize: 1, rx: true, packCost: '680.00', markup: 1.4, linesPerDay: 0.7, qty: [1, 1], supplier: 1, profile: 'normal' },
  // Analgesics
  { code: 'PCM', barcode: '4799900000011', name: 'Paracetamol 500mg Tablets', generic: 'Paracetamol', category: 'Analgesics', unit: 'tablet', packSize: 10, rx: false, packCost: '28.00', markup: 1.45, linesPerDay: 18, qty: [6, 20], supplier: 0, profile: 'normal' },
  { code: 'IBU', barcode: '4799900000028', name: 'Ibuprofen 400mg Tablets', generic: 'Ibuprofen', category: 'Analgesics', unit: 'tablet', packSize: 10, rx: false, packCost: '45.00', markup: 1.5, linesPerDay: 8, qty: [6, 15], supplier: 0, profile: 'normal' },
  { code: 'DIC', barcode: '4799900000035', name: 'Diclofenac Sodium 50mg', generic: 'Diclofenac Sodium', category: 'Analgesics', unit: 'tablet', packSize: 10, rx: true, packCost: '38.00', markup: 1.5, linesPerDay: 5, qty: [10, 20], supplier: 2, profile: 'normal' },
  { code: 'ASP', barcode: '4799900000042', name: 'Aspirin 75mg Dispersible', generic: 'Acetylsalicylic Acid', category: 'Cardiovascular', unit: 'tablet', packSize: 28, rx: false, packCost: '70.00', markup: 1.4, linesPerDay: 4, qty: [14, 28], supplier: 2, profile: 'normal' },
  // Antibiotics
  { code: 'AMO', barcode: '4799900000059', name: 'Amoxicillin 500mg Capsules', generic: 'Amoxicillin', category: 'Antibiotics', unit: 'capsule', packSize: 10, rx: true, packCost: '120.00', markup: 1.4, linesPerDay: 6, qty: [15, 21], supplier: 1, profile: 'normal' },
  { code: 'AZI', barcode: '4799900000066', name: 'Azithromycin 500mg', generic: 'Azithromycin', category: 'Antibiotics', unit: 'tablet', packSize: 3, rx: true, packCost: '210.00', markup: 1.45, linesPerDay: 3, qty: [3, 3], supplier: 1, profile: 'normal' },
  { code: 'CEF', barcode: '4799900000073', name: 'Cefalexin 500mg', generic: 'Cefalexin', category: 'Antibiotics', unit: 'capsule', packSize: 10, rx: true, packCost: '180.00', markup: 1.4, linesPerDay: 2.5, qty: [12, 20], supplier: 1, profile: 'normal' },
  { code: 'CIP', barcode: '4799900000080', name: 'Ciprofloxacin 500mg', generic: 'Ciprofloxacin', category: 'Antibiotics', unit: 'tablet', packSize: 10, rx: true, packCost: '95.00', markup: 1.5, linesPerDay: 2, qty: [10, 14], supplier: 1, profile: 'short' },
  // Gastrointestinal
  { code: 'OME', barcode: '4799900000097', name: 'Omeprazole 20mg Capsules', generic: 'Omeprazole', category: 'Gastrointestinal', unit: 'capsule', packSize: 14, rx: true, packCost: '98.00', markup: 1.5, linesPerDay: 6, qty: [14, 28], supplier: 0, profile: 'normal' },
  { code: 'DOM', barcode: '4799900000103', name: 'Domperidone 10mg', generic: 'Domperidone', category: 'Gastrointestinal', unit: 'tablet', packSize: 10, rx: true, packCost: '40.00', markup: 1.5, linesPerDay: 3, qty: [10, 20], supplier: 0, profile: 'normal' },
  { code: 'ORS', barcode: '4799900000110', name: 'Oral Rehydration Salts Sachet', generic: 'Oral Rehydration Salts', category: 'Gastrointestinal', unit: 'sachet', packSize: 10, rx: false, packCost: '120.00', markup: 1.35, linesPerDay: 7, qty: [2, 6], supplier: 2, profile: 'normal' },
  { code: 'ANT', barcode: '4799900000127', name: 'Antacid Suspension 200ml', generic: 'Aluminium Hydroxide + Magnesium Hydroxide', category: 'Gastrointestinal', unit: 'bottle', packSize: 1, rx: false, packCost: '310.00', markup: 1.35, linesPerDay: 3, qty: [1, 2], supplier: 2, profile: 'normal' },
  // Antidiabetic
  { code: 'MET', barcode: '4799900000134', name: 'Metformin 850mg', generic: 'Metformin Hydrochloride', category: 'Antidiabetic', unit: 'tablet', packSize: 10, rx: true, packCost: '42.00', markup: 1.45, linesPerDay: 9, qty: [30, 60], supplier: 0, profile: 'normal' },
  { code: 'GLI', barcode: '4799900000141', name: 'Gliclazide 80mg', generic: 'Gliclazide', category: 'Antidiabetic', unit: 'tablet', packSize: 10, rx: true, packCost: '55.00', markup: 1.45, linesPerDay: 4, qty: [30, 60], supplier: 0, profile: 'normal' },
  { code: 'INS', barcode: '4799900000158', name: 'Insulin Glargine Pen 100IU/ml', generic: 'Insulin Glargine', category: 'Antidiabetic', unit: 'pen', packSize: 1, rx: true, packCost: '2950.00', markup: 1.18, linesPerDay: 0.6, qty: [1, 2], supplier: 1, profile: 'short' },
  // Cardiovascular
  { code: 'LOS', barcode: '4799900000165', name: 'Losartan 50mg', generic: 'Losartan Potassium', category: 'Cardiovascular', unit: 'tablet', packSize: 10, rx: true, packCost: '48.00', markup: 1.5, linesPerDay: 8, qty: [28, 30], supplier: 0, profile: 'normal' },
  { code: 'AML', barcode: '4799900000172', name: 'Amlodipine 5mg', generic: 'Amlodipine Besilate', category: 'Cardiovascular', unit: 'tablet', packSize: 10, rx: true, packCost: '30.00', markup: 1.5, linesPerDay: 9, qty: [28, 30], supplier: 0, profile: 'normal' },
  { code: 'ATO', barcode: '4799900000189', name: 'Atorvastatin 20mg', generic: 'Atorvastatin Calcium', category: 'Cardiovascular', unit: 'tablet', packSize: 10, rx: true, packCost: '75.00', markup: 1.45, linesPerDay: 7, qty: [28, 30], supplier: 0, profile: 'normal' },
  { code: 'CLO', barcode: '4799900000196', name: 'Clopidogrel 75mg', generic: 'Clopidogrel', category: 'Cardiovascular', unit: 'tablet', packSize: 10, rx: true, packCost: '85.00', markup: 1.45, linesPerDay: 3, qty: [28, 30], supplier: 1, profile: 'normal' },
  // Respiratory and allergy
  { code: 'CET', barcode: '4799900000202', name: 'Cetirizine 10mg', generic: 'Cetirizine Hydrochloride', category: 'Respiratory', unit: 'tablet', packSize: 10, rx: false, packCost: '25.00', markup: 1.6, linesPerDay: 9, qty: [5, 10], supplier: 2, profile: 'normal' },
  { code: 'CPM', barcode: '4799900000219', name: 'Chlorpheniramine 4mg', generic: 'Chlorpheniramine Maleate', category: 'Respiratory', unit: 'tablet', packSize: 10, rx: false, packCost: '12.00', markup: 1.6, linesPerDay: 5, qty: [6, 12], supplier: 2, profile: 'normal' },
  { code: 'MON', barcode: '4799900000226', name: 'Montelukast 10mg', generic: 'Montelukast Sodium', category: 'Respiratory', unit: 'tablet', packSize: 10, rx: true, packCost: '160.00', markup: 1.4, linesPerDay: 2, qty: [28, 30], supplier: 1, profile: 'normal' },
  { code: 'COU', barcode: '4799900000233', name: 'Dextromethorphan Cough Syrup 100ml', generic: 'Dextromethorphan', category: 'Respiratory', unit: 'bottle', packSize: 1, rx: false, packCost: '285.00', markup: 1.35, linesPerDay: 4, qty: [1, 2], supplier: 2, profile: 'normal' },
  // Vitamins and supplements
  { code: 'VTC', barcode: '4799900000240', name: 'Vitamin C 500mg Chewable', generic: 'Ascorbic Acid', category: 'Vitamins & Supplements', unit: 'tablet', packSize: 30, rx: false, packCost: '260.00', markup: 1.5, linesPerDay: 6, qty: [10, 30], supplier: 3, profile: 'normal' },
  { code: 'MUL', barcode: '4799900000257', name: 'Multivitamin Capsules', generic: 'Multivitamins and Minerals', category: 'Vitamins & Supplements', unit: 'capsule', packSize: 30, rx: false, packCost: '690.00', markup: 1.4, linesPerDay: 2, qty: [15, 30], supplier: 3, profile: 'normal' },
  // The 1000.00 box of 30 units: unit cost 33.3333, 7 units -> COGS 233.33
  { code: 'CAL', barcode: '4799900000264', name: 'Calcium + Vitamin D3 Tablets (box of 30)', generic: 'Calcium Carbonate + Cholecalciferol', category: 'Vitamins & Supplements', unit: 'tablet', packSize: 30, rx: false, packCost: '1000.00', markup: 1.35, linesPerDay: 3, qty: [7, 30], supplier: 3, profile: 'box' },
  { code: 'FOL', barcode: '4799900000271', name: 'Folic Acid 5mg', generic: 'Folic Acid', category: 'Vitamins & Supplements', unit: 'tablet', packSize: 10, rx: false, packCost: '9.00', markup: 1.8, linesPerDay: 2, qty: [30, 30], supplier: 3, profile: 'normal' },
  { code: 'FER', barcode: '4799900000288', name: 'Ferrous Sulphate 200mg', generic: 'Ferrous Sulphate', category: 'Vitamins & Supplements', unit: 'tablet', packSize: 10, rx: false, packCost: '14.00', markup: 1.6, linesPerDay: 2, qty: [30, 30], supplier: 3, profile: 'normal' },
  // Dermatology
  { code: 'CLT', barcode: '4799900000295', name: 'Clotrimazole Cream 1% 20g', generic: 'Clotrimazole', category: 'Dermatology', unit: 'tube', packSize: 1, rx: false, packCost: '165.00', markup: 1.4, linesPerDay: 1.5, qty: [1, 1], supplier: 2, profile: 'normal' },
  { code: 'HYD', barcode: '4799900000301', name: 'Hydrocortisone Cream 1% 15g', generic: 'Hydrocortisone', category: 'Dermatology', unit: 'tube', packSize: 1, rx: false, packCost: '140.00', markup: 1.45, linesPerDay: 0.4, qty: [1, 1], supplier: 2, profile: 'expired' },
  { code: 'CAM', barcode: '4799900000318', name: 'Calamine Lotion 100ml', generic: 'Calamine', category: 'Dermatology', unit: 'bottle', packSize: 1, rx: false, packCost: '180.00', markup: 1.4, linesPerDay: 1, qty: [1, 1], supplier: 2, profile: 'short' },
  // First aid and personal care
  { code: 'BND', barcode: '4799900000325', name: 'Adhesive Bandages (pack of 10)', generic: null, category: 'First Aid', unit: 'pack', packSize: 1, rx: false, packCost: '110.00', markup: 1.5, linesPerDay: 3, qty: [1, 2], supplier: 3, profile: 'normal' },
  { code: 'MSK', barcode: '4799900000332', name: 'Surgical Face Mask', generic: null, category: 'First Aid', unit: 'piece', packSize: 50, rx: false, packCost: '600.00', markup: 1.6, linesPerDay: 6, qty: [5, 10], supplier: 3, profile: 'normal' },
  { code: 'SAN', barcode: '4799900000349', name: 'Hand Sanitizer 100ml', generic: null, category: 'Personal Care', unit: 'bottle', packSize: 1, rx: false, packCost: '260.00', markup: 1.4, linesPerDay: 2, qty: [1, 1], supplier: 3, profile: 'lowstock' },
  { code: 'THE', barcode: '4799900000356', name: 'Digital Thermometer', generic: null, category: 'Medical Devices', unit: 'piece', packSize: 1, rx: false, packCost: '1100.00', markup: 1.4, linesPerDay: 0.15, qty: [1, 1], supplier: 3, profile: 'normal' },
  { code: 'STR', barcode: '4799900000363', name: 'Glucose Test Strips (50)', generic: null, category: 'Medical Devices', unit: 'box', packSize: 1, rx: false, packCost: '3400.00', markup: 1.2, linesPerDay: 0.5, qty: [1, 1], supplier: 1, profile: 'normal' },
  // Baby care
  { code: 'BPS', barcode: '4799900000370', name: 'Paediatric Paracetamol Syrup 60ml', generic: 'Paracetamol', category: 'Baby Care', unit: 'bottle', packSize: 1, rx: false, packCost: '190.00', markup: 1.4, linesPerDay: 3, qty: [1, 1], supplier: 2, profile: 'normal' },
  { code: 'GRW', barcode: '4799900000387', name: 'Gripe Water 150ml', generic: 'Dill Seed Oil + Sodium Bicarbonate', category: 'Baby Care', unit: 'bottle', packSize: 1, rx: false, packCost: '270.00', markup: 1.35, linesPerDay: 1, qty: [1, 1], supplier: 2, profile: 'normal' },
  // Ayurvedic and local (Sinhala and Tamil names for CSV / Excel testing)
  { code: 'BAL', barcode: '4799900000394', name: 'සිද්ධාලේප බාම් 25g', generic: 'Herbal Balm', category: 'Ayurvedic', unit: 'jar', packSize: 1, rx: false, packCost: '210.00', markup: 1.4, linesPerDay: 3, qty: [1, 2], supplier: 3, profile: 'normal' },
  { code: 'KOT', barcode: '4799900000400', name: 'කොත්තමල්ලි පැකට් (Kothamalli 20 sachets)', generic: 'Coriander Herbal Drink', category: 'Ayurvedic', unit: 'pack', packSize: 1, rx: false, packCost: '230.00', markup: 1.4, linesPerDay: 2, qty: [1, 2], supplier: 3, profile: 'normal' },
  { code: 'EUC', barcode: '4799900000417', name: 'நீலகிரி தைலம் 15ml (Eucalyptus Oil)', generic: 'Eucalyptus Oil', category: 'Ayurvedic', unit: 'bottle', packSize: 1, rx: false, packCost: '150.00', markup: 1.45, linesPerDay: 1.5, qty: [1, 1], supplier: 3, profile: 'normal' },
  { code: 'NEE', barcode: '4799900000424', name: 'வேப்பம் சோப் 75g (Neem Soap)', generic: null, category: 'Personal Care', unit: 'bar', packSize: 1, rx: false, packCost: '95.00', markup: 1.5, linesPerDay: 2, qty: [1, 3], supplier: 3, profile: 'normal' },
  // Dead stock: bought once, never sold
  { code: 'ORL', barcode: '4799900000431', name: 'Orlistat 120mg', generic: 'Orlistat', category: 'Gastrointestinal', unit: 'capsule', packSize: 21, rx: true, packCost: '1850.00', markup: 1.3, linesPerDay: 0, qty: [21, 21], supplier: 1, profile: 'dead' },
  { code: 'KNE', barcode: '4799900000448', name: 'Knee Support Brace (M)', generic: null, category: 'Medical Devices', unit: 'piece', packSize: 1, rx: false, packCost: '1450.00', markup: 1.4, linesPerDay: 0, qty: [1, 1], supplier: 3, profile: 'dead' }
];

/** Fictional suppliers created by this seed. Index 2 is a slow payer. */
const SUPPLIERS = [
  { name: 'Lanka MedSupply Distributors (Pvt) Ltd', phone: '+94 11 555 0101', address: 'No. 18, Baseline Road, Colombo 09' },
  { name: 'Island Ethical Pharma Traders', phone: '+94 11 555 0102', address: 'No. 7, Kandy Road, Kiribathgoda' },
  { name: 'Southern Pharma Agencies', phone: '+94 91 555 0103', address: 'No. 54, Matara Road, Galle' },
  { name: 'Herbal Heritage Wellness Suppliers', phone: '+94 81 555 0104', address: 'No. 3, Peradeniya Road, Kandy' }
];
const SLOW_PAYING_SUPPLIER = 2;

/** Fictional credit customers created by this seed (phones are synthetic). */
const CUSTOMERS = [
  'Ruwan Bandara', 'Chamari Wijesinghe', 'Mohamed Rizwan', 'Thilini Rathnayake', 'Saman Kumara',
  'Priyanka Jayawardena', 'Ganesh Sivakumar', 'Anoma Dissanayake', 'Fathima Nusra', 'Lasantha Gunasekara',
  'Dilini Herath', 'Kumaran Rajendran', 'Nadeesha Silva', 'Ajith Weerasinghe', 'Shirani Peiris',
  'Ravi Shankar', 'Hasini Karunaratne', 'Nalin Ekanayake', 'Zainab Hameed', 'Upul Samarasinghe',
  'Kavitha Murugan', 'Sunethra Abeysekara', 'Dinesh Fonseka', 'Malini Liyanage'
];
/** Customer indexes that rarely pay, so credit ageing has 60+ day balances. */
const SLOW_PAYING_CUSTOMERS = new Set([3, 11, 19]);

const DOCTORS = [
  'Dr. A. Perera', 'Dr. S. Fernando', 'Dr. M. Rajapaksha', 'Dr. K. Nadarajah', 'Dr. F. Ismail',
  'Dr. R. de Silva', 'Dr. P. Wickramaratne', 'Dr. T. Selvaraj'
];
const PATIENTS = [
  'W. Perera', 'K. Silva', 'M. Fernando', 'S. Kumar', 'A. Hassan', 'N. Jayasinghe', 'R. Mendis',
  'L. Gunawardena', 'P. Arulanandam', 'D. Rodrigo', 'H. Bandara', 'J. Thevarajah', 'C. Ranasinghe'
];
const VOID_REASONS = [
  'Wrong product scanned', 'Customer changed mind before leaving counter', 'Duplicate bill',
  'Wrong quantity entered', 'Payment method entered incorrectly'
];
const RETURN_REASONS = [
  'Doctor changed prescription', 'Customer bought wrong strength', 'Unopened, not needed',
  'Damaged packaging', 'Adverse reaction reported'
];

/** Share of bills by hour of day (Colombo), 08:00-21:59. */
const HOURS = [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21];
const HOUR_WEIGHTS = [3, 5, 6, 6, 5, 5, 5, 6, 7, 8, 9, 9, 7, 4];
/** Day of week factors, 0 = Sunday. */
const WEEKDAY_FACTOR = [0.75, 1.0, 0.95, 0.95, 1.0, 1.05, 1.15];
/** Distinct products per bill. */
const PRODUCTS_PER_BILL = [1, 2, 3, 4, 5];
const PRODUCTS_PER_BILL_WEIGHTS = [40, 28, 17, 10, 5];

// ---------------------------------------------------------------------------
// Simulation state
// ---------------------------------------------------------------------------

interface ProductState {
  entry: CatalogEntry;
  id: string;
  packSize: number;
  rx: boolean;
  packCost: Decimal;
  expectedUnitsPerDay: number;
  batchSeq: number;
  isNew: boolean;
}

interface BatchState {
  id: string;
  productId: string;
  batchNo: string;
  expiry: string;
  cost: string; // NUMERIC(14,4) as text
  mrp: string; // NUMERIC(12,2) as text
  qty: Decimal;
  receivedAt: Date;
}

interface SaleItemState {
  id: string;
  productId: string;
  batchId: string;
  quantity: Decimal;
  unitCost: string;
  unitPrice: string;
  discount: Decimal;
  lineTotal: Decimal;
}

interface SaleState {
  id: string;
  billNo: string;
  createdAt: Date;
  date: string;
  customerIdx: number | null;
  subtotal: Decimal;
  billDiscount: Decimal;
  total: Decimal;
  paid: Decimal;
  balanceDue: Decimal;
  paymentStatus: 'paid' | 'partial' | 'credit';
  paymentTypes: Set<string>;
  items: SaleItemState[];
  voided: boolean;
  returned: boolean;
}

interface CustomerState {
  id: string;
  name: string;
  limit: Decimal;
  balance: Decimal;
  nextRepayment: string;
}

interface SupplierState {
  id: string;
  balance: Decimal;
  purchasesByDate: { date: string; amount: Decimal }[];
  paidTotal: Decimal;
}

type Row = unknown[];

interface Buffers {
  batches: Row[];
  purchases: Row[];
  purchaseItems: Row[];
  sales: Row[];
  saleItems: Row[];
  payments: Row[];
  salesReturns: Row[];
  salesReturnItems: Row[];
  customerPayments: Row[];
  supplierPayments: Row[];
  stockMovements: Row[];
  customerLedger: Row[];
  supplierLedger: Row[];
  sequences: Map<string, number>;
}

interface Agenda {
  at: Date;
  order: number;
  run: () => void;
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/** Multi-row parameterized INSERT, chunked under the 65535 parameter limit. Preserves row order. */
async function insertRows(db: Queryable, table: string, columns: string[], rows: Row[], chunkSize = 1000) {
  const size = Math.max(1, Math.min(chunkSize, Math.floor(60000 / columns.length)));
  for (let i = 0; i < rows.length; i += size) {
    const chunk = rows.slice(i, i + size);
    const values: unknown[] = [];
    const tuples = chunk.map((row) => {
      const ph = row.map((v) => {
        values.push(v);
        return `$${values.length}`;
      });
      return `(${ph.join(', ')})`;
    });
    await db.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES ${tuples.join(', ')}`, values);
  }
}

// ---------------------------------------------------------------------------
// Generator
// ---------------------------------------------------------------------------

/**
 * Generates sales history into the database using `db` (a client already inside a
 * transaction). Callers that pass their own client are responsible for BEGIN/COMMIT.
 */
export async function generateSalesHistory(db: Queryable, options: SalesHistoryOptions = {}): Promise<SalesHistoryResult> {
  const log = options.log ?? ((m: string) => console.log(m));
  const months = options.months ?? 6;
  const seed = options.seed ?? 20261101;
  const billsPerDay = options.billsPerDay ?? 165;
  const endDate = options.endDate ?? addDays(todayColombo(), -1);

  if (!/^\d{4}-\d{2}-\d{2}$/.test(endDate) || Number.isNaN(parseDate(endDate))) {
    throw new Error(`Invalid endDate '${endDate}', expected YYYY-MM-DD.`);
  }
  if (!Number.isInteger(months) || months < 1 || months > 24) throw new Error('months must be an integer from 1 to 24.');
  if (!(billsPerDay > 0 && billsPerDay <= 1000)) throw new Error('billsPerDay must be between 1 and 1000.');
  if (endDate >= todayColombo()) {
    throw new Error(`endDate ${endDate} must be before today (${todayColombo()} Colombo) so generated bill numbers never collide with live billing.`);
  }
  const startDate = addDays(addMonths(endDate, -months), 1);

  await assertDevSeedAllowed(db);

  // One generator at a time, and never twice.
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [SALES_HISTORY_MARKER_KEY]);
  const marker = await db.query(`SELECT value FROM settings WHERE key = $1`, [SALES_HISTORY_MARKER_KEY]);
  if (marker.rows.length > 0) {
    const v = marker.rows[0].value;
    return { skipped: true, reason: `already generated (${v.from} to ${v.to}, seed ${v.seed})`, from: v.from, to: v.to, seed: v.seed };
  }

  const fromUtc = colomboTime(startDate, 0);
  const toUtc = colomboTime(addDays(endDate, 1), 0);
  const clash = await db.query(
    `SELECT count(*)::int AS n FROM sales WHERE created_at >= $1 AND created_at < $2`,
    [fromUtc, toUtc]
  );
  if (clash.rows[0].n > 0) {
    throw new Error(`Refusing to generate: ${clash.rows[0].n} sales already exist between ${startDate} and ${endDate}. Use an empty database.`);
  }

  log(`Generating sales history ${startDate} to ${endDate} (seed ${seed}, ~${billsPerDay} bills/day)...`);
  const rng = new Rng(seed);

  // ---- Users --------------------------------------------------------------
  const usersRes = await db.query(
    `SELECT DISTINCT ON (role) id, role FROM users WHERE is_active = true ORDER BY role, created_at, id`
  );
  const userByRole = new Map<string, string>(usersRes.rows.map((r) => [r.role, r.id]));
  const ownerId = userByRole.get('owner');
  const pharmacistId = userByRole.get('pharmacist');
  const cashierId = userByRole.get('cashier');
  if (!ownerId || !pharmacistId || !cashierId) {
    throw new Error('Need an active owner, pharmacist and cashier user. Run `npm run db:seed:demo` first.');
  }

  // ---- Settings (same keys billing reads) ---------------------------------
  const settingsRes = await db.query(
    `SELECT key, value FROM settings WHERE key IN ('tax_rate', 'role_discount_limits', 'inventory_settings', 'sales_settings', 'customer_return_window_days')`
  );
  const settings = new Map<string, any>(settingsRes.rows.map((r) => [r.key, r.value]));
  const taxRate = D(typeof settings.get('tax_rate')?.rate === 'number' ? settings.get('tax_rate').rate : 0);
  const roleLimits = settings.get('role_discount_limits') || { cashier: 5, pharmacist: 15, owner: 100 };
  const minShelfLife = Math.max(0, settings.get('inventory_settings')?.min_sellable_shelf_life_days || 0);
  const returnWindowDays = Number(settings.get('customer_return_window_days')?.days ?? settings.get('sales_settings')?.return_window_days ?? 7);

  // ---- Suppliers ----------------------------------------------------------
  const suppliers: SupplierState[] = [];
  for (const s of SUPPLIERS) {
    const existing = await db.query(`SELECT id, outstanding_balance::text AS bal FROM suppliers WHERE name = $1 ORDER BY created_at LIMIT 1`, [s.name]);
    let id: string;
    let bal = '0.00';
    if (existing.rows.length > 0) {
      id = existing.rows[0].id;
      bal = existing.rows[0].bal;
    } else {
      id = rng.uuid();
      await db.query(
        `INSERT INTO suppliers (id, name, phone, address, outstanding_balance, is_active, created_at)
         VALUES ($1, $2, $3, $4, 0.00, true, $5)`,
        [id, s.name, s.phone, s.address, colomboTime(startDate, 0)]
      );
    }
    suppliers.push({ id, balance: D(bal), purchasesByDate: [], paidTotal: ZERO });
  }

  // ---- Customers ----------------------------------------------------------
  const customers: CustomerState[] = [];
  for (let i = 0; i < CUSTOMERS.length; i++) {
    const phone = `+94 70 555 ${String(1001 + i)}`;
    const limit = [5000, 10000, 15000, 20000, 30000][i % 5];
    const existing = await db.query(`SELECT id, credit_balance::text AS bal, credit_limit::text AS lim FROM customers WHERE phone = $1`, [phone]);
    let id: string;
    let bal = '0.00';
    let lim = String(limit);
    if (existing.rows.length > 0) {
      id = existing.rows[0].id;
      bal = existing.rows[0].bal;
      lim = existing.rows[0].lim;
    } else {
      id = rng.uuid();
      await db.query(
        `INSERT INTO customers (id, name, phone, credit_balance, credit_limit, is_active, created_at)
         VALUES ($1, $2, $3, 0.00, $4, true, $5)`,
        [id, CUSTOMERS[i], phone, lim, colomboTime(startDate, 0)]
      );
    }
    customers.push({ id, name: CUSTOMERS[i], limit: D(lim), balance: D(bal), nextRepayment: addDays(startDate, rng.int(6, 20)) });
  }

  // ---- Products -----------------------------------------------------------
  const lineWeightTotal = CATALOG.reduce((a, p) => a + p.linesPerDay, 0);
  const meanProductsPerBill =
    PRODUCTS_PER_BILL.reduce((a, n, i) => a + n * PRODUCTS_PER_BILL_WEIGHTS[i], 0) /
    PRODUCTS_PER_BILL_WEIGHTS.reduce((a, b) => a + b, 0);
  const products: ProductState[] = [];
  for (const e of CATALOG) {
    const avgQty = (e.qty[0] + e.qty[1]) / 2;
    const expectedUnitsPerDay = (billsPerDay * meanProductsPerBill * e.linesPerDay) / lineWeightTotal * avgQty;
    const reorderLevel = Math.max(5, Math.ceil(expectedUnitsPerDay * 5));
    const id = rng.uuid();
    const ins = await db.query(
      `INSERT INTO products (id, name, generic_name, barcode, category, unit, pack_size, is_rx_required, reorder_level, is_active, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, $10)
       ON CONFLICT (barcode) DO NOTHING
       RETURNING id`,
      [id, e.name, e.generic, e.barcode, e.category, e.unit, e.packSize, e.rx, reorderLevel, colomboTime(startDate, 0)]
    );
    const row = (await db.query(`SELECT id, pack_size, is_rx_required FROM products WHERE barcode = $1`, [e.barcode])).rows[0];
    products.push({
      entry: e,
      id: row.id,
      packSize: Number(row.pack_size),
      rx: row.is_rx_required,
      packCost: D(e.packCost),
      expectedUnitsPerDay,
      batchSeq: 0,
      isNew: ins.rows.length > 0
    });
  }
  const sellableProducts = products.filter((p) => p.entry.profile !== 'dead');
  const productWeights = sellableProducts.map((p) => p.entry.linesPerDay);

  // ---- Simulation ---------------------------------------------------------
  const buf: Buffers = {
    batches: [], purchases: [], purchaseItems: [], sales: [], saleItems: [], payments: [],
    salesReturns: [], salesReturnItems: [], customerPayments: [], supplierPayments: [],
    stockMovements: [], customerLedger: [], supplierLedger: [], sequences: new Map()
  };
  const batchesByProduct = new Map<string, BatchState[]>(products.map((p) => [p.id, []]));
  const futureAgenda = new Map<string, Agenda[]>();
  let dayAgenda: Agenda[] = [];
  let currentDate = '';
  let agendaOrder = 0;
  const counts: SalesHistoryCounts = {
    products: products.length, purchases: 0, batches: 0, sales: 0, voidedSales: 0, saleItems: 0,
    payments: 0, salesReturns: 0, customerPayments: 0, supplierPayments: 0, stockMovements: 0
  };

  const nextSeq = (key: string) => {
    const n = (buf.sequences.get(key) ?? 0) + 1;
    buf.sequences.set(key, n);
    return n;
  };
  const schedule = (at: Date, run: () => void) => {
    const d = colomboDateOf(at);
    if (d > endDate) return;
    if (d === currentDate) {
      dayAgenda.push({ at, order: agendaOrder++, run });
      return;
    }
    if (!futureAgenda.has(d)) futureAgenda.set(d, []);
    futureAgenda.get(d)!.push({ at, order: agendaOrder++, run });
  };
  const movement = (batchId: string, type: string, qty: Decimal, refType: string, refId: string, by: string, at: Date) => {
    buf.stockMovements.push([rng.uuid(), batchId, type, qty.toFixed(2), refType, refId, by, at]);
    counts.stockMovements++;
  };
  const customerLedger = (c: CustomerState, type: string, amount: Decimal, refType: string, refId: string, by: string, at: Date) => {
    c.balance = r2(c.balance.plus(amount));
    buf.customerLedger.push([rng.uuid(), c.id, type, amount.toFixed(2), c.balance.toFixed(2), refType, refId, by, at]);
  };
  const supplierLedger = (s: SupplierState, type: string, amount: Decimal, refType: string, refId: string, by: string, at: Date) => {
    s.balance = r2(s.balance.plus(amount));
    buf.supplierLedger.push([rng.uuid(), s.id, type, amount.toFixed(2), s.balance.toFixed(2), refType, refId, by, at]);
  };
  /** Shelf price: round to 0.50 below Rs.100, to 1.00 below Rs.1000, else to 5.00. */
  const shelfPrice = (unitCost: Decimal, markup: number) => {
    const raw = unitCost.times(markup);
    const step = raw.lt(100) ? D('0.5') : raw.lt(1000) ? D(1) : D(5);
    return raw.dividedBy(step).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).times(step).toDecimalPlaces(2);
  };
  const sellableQty = (p: ProductState, date: string, at: Date) =>
    batchesByProduct.get(p.id)!
      .filter((b) => b.receivedAt <= at && isSellableOn(b.expiry, date, minShelfLife) && b.qty.gt(0))
      .reduce((a, b) => a.plus(b.qty), ZERO);

  // -- Goods received note for one supplier
  const receiveGoods = (supplierIdx: number, lines: { p: ProductState; packs: number; expiry: string }[], date: string, at: Date) => {
    const s = suppliers[supplierIdx];
    const purchaseId = rng.uuid();
    let total = ZERO;
    for (const { p, packs, expiry } of lines) {
      if (p.entry.profile !== 'box' && p.batchSeq > 0 && rng.chance(0.35)) {
        p.packCost = r2(p.packCost.times(1 + rng.float(-0.01, 0.04)));
      }
      p.batchSeq++;
      const unitCost = r4(p.packCost.dividedBy(p.packSize));
      const mrp = shelfPrice(unitCost, p.entry.markup);
      const quantity = D(packs * p.packSize);
      const lineTotal = r2(p.packCost.times(packs));
      total = r2(total.plus(lineTotal));
      const batch: BatchState = {
        id: rng.uuid(),
        productId: p.id,
        batchNo: `SH-${p.entry.code}-${compact(date).slice(2)}-${p.batchSeq}`,
        expiry,
        cost: unitCost.toFixed(4),
        mrp: mrp.toFixed(2),
        qty: quantity,
        receivedAt: at
      };
      batchesByProduct.get(p.id)!.push(batch);
      buf.batches.push([batch.id, p.id, s.id, batch.batchNo, expiry, batch.cost, batch.mrp, quantity.toFixed(2), '0.00', true, at]);
      buf.purchaseItems.push([rng.uuid(), purchaseId, p.id, batch.id, batch.batchNo, expiry, p.packSize, D(packs).toFixed(2), p.packCost.toFixed(2), quantity.toFixed(2), batch.cost, batch.mrp, lineTotal.toFixed(2), at]);
      movement(batch.id, 'purchase', quantity, 'purchase', purchaseId, pharmacistId, at);
      counts.batches++;
    }
    const invoiceNo = `SH-${supplierIdx + 1}-${compact(date)}-${String(nextSeq(`SH-GRN:${supplierIdx}:${date}`)).padStart(2, '0')}`;
    buf.purchases.push([purchaseId, s.id, invoiceNo, date, total.toFixed(2), 'received', 'Generated sales history (dev seed)', pharmacistId, at]);
    s.purchasesByDate.push({ date, amount: total });
    supplierLedger(s, 'purchase_credit', total, 'purchase', purchaseId, pharmacistId, at);
    counts.purchases++;
  };

  const expiryFor = (p: ProductState, date: string, first: boolean) => {
    switch (p.entry.profile) {
      case 'short':
        return addDays(date, rng.int(85, 150));
      case 'expired':
        return first ? addDays(date, 100) : addDays(date, rng.int(300, 540));
      default:
        return addDays(date, rng.int(420, 900));
    }
  };

  // -- Opening stock on the first day
  {
    const at = colomboTime(startDate, 0, 0, 0);
    const bySupplier = new Map<number, { p: ProductState; packs: number; expiry: string }[]>();
    for (const p of products) {
      let units: number;
      if (p.entry.profile === 'dead') units = p.packSize * rng.int(2, 4);
      else if (p.entry.profile === 'expired') units = Math.max(p.packSize, Math.ceil(p.expectedUnitsPerDay * 220));
      else units = Math.ceil(p.expectedUnitsPerDay * rng.int(35, 50));
      const packs = Math.max(1, Math.ceil(units / p.packSize));
      if (!bySupplier.has(p.entry.supplier)) bySupplier.set(p.entry.supplier, []);
      bySupplier.get(p.entry.supplier)!.push({ p, packs, expiry: expiryFor(p, startDate, true) });
    }
    for (const [idx, lines] of [...bySupplier.entries()].sort((a, b) => a[0] - b[0])) receiveGoods(idx, lines, startDate, at);
  }

  // -- Sale (mirrors POST /sales: FEFO, discounts, tax, payments, credit)
  const makeSale = (date: string, at: Date) => {
    const nProducts = rng.weighted(PRODUCTS_PER_BILL, PRODUCTS_PER_BILL_WEIGHTS);
    const chosen = new Map<string, { p: ProductState; qty: number; discount: Decimal }>();
    for (let i = 0; i < nProducts * 2 && chosen.size < nProducts; i++) {
      const p = rng.weighted(sellableProducts, productWeights);
      if (chosen.has(p.id)) continue;
      const available = sellableQty(p, date, at);
      let qty = rng.int(p.entry.qty[0], p.entry.qty[1]);
      if (available.lt(qty)) qty = available.floor().toNumber();
      if (qty <= 0) continue;
      chosen.set(p.id, { p, qty, discount: ZERO });
    }
    if (chosen.size === 0) return;

    const hasRx = [...chosen.values()].some((c) => c.p.rx);
    const role = hasRx ? rng.weighted(['pharmacist', 'owner'], [80, 20]) : rng.weighted(['cashier', 'pharmacist', 'owner'], [60, 30, 10]);
    const userId = userByRole.get(role)!;
    const roleLimit = D(typeof roleLimits[role] === 'number' ? roleLimits[role] : 0);

    // FEFO allocation, products in UUID order (as billing does)
    const build = (withDiscounts: boolean) => {
      const slices: SaleItemState[] = [];
      let gross = ZERO;
      let itemDiscounts = ZERO;
      for (const productId of [...chosen.keys()].sort()) {
        const c = chosen.get(productId)!;
        const total = D(c.qty);
        const disc = withDiscounts ? c.discount : ZERO;
        let remaining = total;
        const batches = batchesByProduct.get(productId)!
          .filter((b) => b.receivedAt <= at && isSellableOn(b.expiry, date, minShelfLife) && b.qty.gt(0))
          .sort((a, b) => (a.expiry < b.expiry ? -1 : a.expiry > b.expiry ? 1 : a.id < b.id ? -1 : 1));
        for (const b of batches) {
          if (remaining.lte(0)) break;
          const q = Decimal.min(remaining, b.qty);
          const sliceDisc = r2(disc.times(q.dividedBy(total)));
          const sliceGross = r2(q.times(b.mrp));
          slices.push({ id: rng.uuid(), productId, batchId: b.id, quantity: q, unitCost: b.cost, unitPrice: b.mrp, discount: sliceDisc, lineTotal: r2(sliceGross.minus(sliceDisc)) });
          gross = gross.plus(sliceGross);
          itemDiscounts = itemDiscounts.plus(sliceDisc);
          remaining = remaining.minus(q);
        }
      }
      return { slices, gross, itemDiscounts };
    };

    // Discounts: occasional item discount and bill discount, within the role limit
    let billDiscount = ZERO;
    if (rng.chance(0.04)) {
      const c = rng.pick([...chosen.values()]);
      const unitPrice = batchesByProduct.get(c.p.id)!.find((b) => b.qty.gt(0) && b.receivedAt <= at && b.expiry >= date)?.mrp ?? '0';
      c.discount = r2(D(unitPrice).times(c.qty).times(rng.float(0.03, 0.08)));
    }
    let { slices, gross, itemDiscounts } = build(true);
    if (rng.chance(0.08)) {
      const pct = Math.min(roleLimit.toNumber(), role === 'cashier' ? rng.float(2, 5) : rng.float(3, 10));
      billDiscount = r2(gross.minus(itemDiscounts).times(pct).dividedBy(100)).floor();
    }
    let totalDiscount = r2(itemDiscounts.plus(billDiscount));
    let discountPercent = gross.gt(0) ? r2(totalDiscount.times(100).dividedBy(gross)) : ZERO;
    if (discountPercent.gt(roleLimit)) {
      ({ slices, gross, itemDiscounts } = build(false));
      billDiscount = ZERO;
      totalDiscount = ZERO;
      discountPercent = ZERO;
    }
    const subtotal = r2(slices.reduce((a, s) => a.plus(s.lineTotal), ZERO));
    if (billDiscount.gt(subtotal)) billDiscount = ZERO;
    const tax = r2(Decimal.max(0, subtotal.minus(billDiscount)).times(taxRate.dividedBy(100)));
    const total = r2(subtotal.minus(billDiscount).plus(tax));

    // Payment
    let customerIdx: number | null = null;
    let paymentStatus: SaleState['paymentStatus'] = 'paid';
    const pays: { type: string; amount: Decimal; ref: string | null }[] = [];
    let tendered = ZERO;
    const roundUpTender = (amt: Decimal) => {
      if (rng.chance(0.3)) return amt;
      const step = amt.lt(1000) ? 100 : rng.pick([500, 1000]);
      return amt.dividedBy(step).ceil().times(step);
    };
    if (rng.chance(0.08)) {
      customerIdx = rng.int(0, customers.length - 1);
      const c = customers[customerIdx];
      const mode = rng.weighted(['credit', 'partial', 'paid'], [60, 15, 25]);
      if (mode !== 'paid') {
        const cashPart = mode === 'partial' ? total.times(rng.float(0.3, 0.7)).dividedBy(10).floor().times(10) : ZERO;
        const due = total.minus(cashPart);
        if (due.gt(0) && c.balance.plus(due).lte(c.limit) && (mode === 'credit' || cashPart.gt(0))) {
          paymentStatus = mode === 'credit' ? 'credit' : 'partial';
          if (cashPart.gt(0)) {
            pays.push({ type: 'cash', amount: cashPart, ref: null });
            tendered = roundUpTender(cashPart);
          }
        }
      }
    }
    if (paymentStatus === 'paid') {
      const method = rng.weighted(['cash', 'card', 'bank_transfer', 'split'], [72, 22, 3, 3]);
      if (method === 'cash') {
        pays.push({ type: 'cash', amount: total, ref: null });
        tendered = roundUpTender(total);
      } else if (method === 'split' && total.gte(200)) {
        const cash = total.times(rng.float(0.2, 0.6)).dividedBy(10).floor().times(10);
        pays.push({ type: 'cash', amount: cash, ref: null }, { type: 'card', amount: total.minus(cash), ref: `AUTH${rng.int(100000, 999999)}` });
        tendered = total;
      } else if (method === 'bank_transfer') {
        pays.push({ type: 'bank_transfer', amount: total, ref: `TRF${rng.int(1000000, 9999999)}` });
        tendered = total;
      } else {
        pays.push({ type: 'card', amount: total, ref: `AUTH${rng.int(100000, 999999)}` });
        tendered = total;
      }
    }
    const paid = r2(pays.reduce((a, p) => a.plus(p.amount), ZERO));
    const balanceDue = r2(total.minus(paid));
    if (balanceDue.gt(0) && customerIdx === null) throw new Error('internal: credit sale without customer');

    // Commit the sale to simulation state and buffers
    const seqKey = `INV-${compact(date)}`;
    const billNo = `${seqKey}-${String(nextSeq(seqKey)).padStart(4, '0')}`;
    const saleId = rng.uuid();
    const sale: SaleState = {
      id: saleId, billNo, createdAt: at, date, customerIdx, subtotal, billDiscount, total, paid, balanceDue,
      paymentStatus, paymentTypes: new Set(pays.map((p) => p.type)), items: slices, voided: false, returned: false
    };
    for (const s of slices) {
      const b = batchesByProduct.get(s.productId)!.find((x) => x.id === s.batchId)!;
      b.qty = b.qty.minus(s.quantity);
      movement(s.batchId, 'sale', s.quantity.negated(), 'sale', saleId, userId, at);
    }
    if (balanceDue.gt(0)) {
      customerLedger(customers[customerIdx!], 'credit_sale', balanceDue, 'sale', saleId, userId, at);
    }

    // Same-day void (status written directly as voided: same end state as the void endpoint)
    let voidFields: [string | null, string | null, Date | null] = [null, null, null];
    if (rng.chance(0.015)) {
      let voidAt = new Date(at.getTime() + rng.int(2, 25) * 60000);
      if (colomboDateOf(voidAt) !== date) voidAt = new Date(at.getTime() + 30000);
      const voidBy = rng.chance(0.7) ? pharmacistId : ownerId;
      voidFields = [rng.pick(VOID_REASONS), voidBy, voidAt];
      sale.voided = true;
      counts.voidedSales++;
      // stock is restored at voidAt; run in time order with other events of the day
      dayAgenda.push({
        at: voidAt,
        order: agendaOrder++,
        run: () => {
          for (const s of slices) {
            const b = batchesByProduct.get(s.productId)!.find((x) => x.id === s.batchId)!;
            b.qty = b.qty.plus(s.quantity);
            movement(s.batchId, 'void', s.quantity, 'sale_void', saleId, voidBy, voidAt);
          }
          if (balanceDue.gt(0)) {
            customerLedger(customers[customerIdx!], 'adjustment', balanceDue.negated(), 'sale_void', saleId, voidBy, voidAt);
          }
        }
      });
    }

    buf.sales.push([
      saleId, billNo, customerIdx === null ? null : customers[customerIdx].id, hasRx,
      subtotal.toFixed(2), billDiscount.toFixed(2), discountPercent.toFixed(2), tax.toFixed(2), total.toFixed(2),
      paid.toFixed(2), tendered.toFixed(2), r2(tendered.minus(paid)).toFixed(2), balanceDue.toFixed(2), paymentStatus,
      sale.voided ? 'voided' : 'completed',
      hasRx ? rng.pick(DOCTORS) : null, hasRx ? rng.pick(PATIENTS) : null,
      userId, voidFields[0], voidFields[1], voidFields[2], at, rng.uuid()
    ]);
    for (const s of slices) {
      buf.saleItems.push([s.id, saleId, s.productId, s.batchId, s.quantity.toFixed(2), s.unitCost, s.unitPrice, s.discount.toFixed(2), s.lineTotal.toFixed(2), at]);
    }
    for (const p of pays) buf.payments.push([rng.uuid(), saleId, p.type, p.amount.toFixed(2), p.ref, at]);
    counts.sales++;
    counts.saleItems += slices.length;
    counts.payments += pays.length;

    // Maybe a return later, inside the return window
    if (!sale.voided && rng.chance(0.012)) {
      const daysLater = rng.int(0, Math.max(0, returnWindowDays - 1));
      const retDate = addDays(date, daysLater);
      const retAt = daysLater === 0 ? new Date(at.getTime() + rng.int(30, 180) * 60000) : colomboTime(retDate, rng.int(9, 19), rng.int(0, 59), rng.int(0, 59));
      if (colomboDateOf(retAt) === retDate) schedule(retAt, () => processReturn(sale, retAt));
    }
  };

  // -- Return (mirrors POST /sales/:id/return for single-method and full-credit sales)
  const processReturn = (sale: SaleState, at: Date) => {
    if (sale.voided || sale.returned) return;
    const cashOnly = sale.paymentStatus === 'paid' && sale.paymentTypes.size === 1 && (sale.paymentTypes.has('cash') || sale.paymentTypes.has('card'));
    const creditOnly = sale.paymentStatus === 'credit';
    if (!cashOnly && !creditOnly) return;

    // Line net totals after bill discount allocation, items ordered by id
    const ordered = [...sale.items].sort((a, b) => (a.id < b.id ? -1 : 1));
    const net = new Map<string, Decimal>();
    let allocated = ZERO;
    ordered.forEach((it, idx) => {
      let share = ZERO;
      if (sale.subtotal.gt(0) && sale.billDiscount.gt(0)) {
        if (idx === ordered.length - 1) share = sale.billDiscount.minus(allocated);
        else {
          share = r2(it.lineTotal.dividedBy(sale.subtotal).times(sale.billDiscount));
          allocated = allocated.plus(share);
        }
      }
      net.set(it.id, it.lineTotal.minus(share));
    });

    const item = rng.pick(sale.items);
    const qty = D(rng.int(1, item.quantity.toNumber()));
    const lineNet = net.get(item.id)!;
    const refund = qty.equals(item.quantity) ? lineNet : Decimal.min(lineNet, r2(lineNet.dividedBy(item.quantity).times(qty)));
    if (refund.lte(0)) return;
    const refundUnit = r2(refund.dividedBy(qty));

    let method: string;
    let balanceReduction = ZERO;
    const customer = sale.customerIdx === null ? null : customers[sale.customerIdx];
    if (creditOnly) {
      if (!customer || customer.balance.lt(refund)) return;
      method = 'credit';
      balanceReduction = Decimal.min(refund, sale.balanceDue);
    } else {
      method = sale.paymentTypes.has('cash') ? 'cash' : 'card';
    }

    sale.returned = true;
    const date = colomboDateOf(at);
    const returnId = rng.uuid();
    const retKey = `RET:${compact(date)}`;
    const returnNo = `RET-${compact(date)}-${String(nextSeq(retKey)).padStart(4, '0')}`;
    const damaged = rng.chance(0.25);
    buf.salesReturns.push([returnId, sale.id, returnNo, refund.toFixed(2), balanceReduction.toFixed(2), method, rng.pick(RETURN_REASONS), pharmacistId, date, at]);
    buf.salesReturnItems.push([rng.uuid(), returnId, item.id, item.batchId, qty.toFixed(2), refundUnit.toFixed(2), refund.toFixed(2), item.unitCost, damaged, !damaged, at]);
    if (!damaged) {
      const b = batchesByProduct.get(item.productId)!.find((x) => x.id === item.batchId)!;
      b.qty = b.qty.plus(qty);
      movement(item.batchId, 'sales_return', qty, 'sales_return', returnId, pharmacistId, at);
    }
    if (method === 'credit' && customer) {
      customerLedger(customer, 'return_refund', refund.negated(), 'sales_return', returnId, pharmacistId, at);
    }
    counts.salesReturns++;
  };

  // -- Day loop
  const totalDays = daysBetween(startDate, endDate) + 1;
  for (let day = 0; day < totalDays; day++) {
    const date = addDays(startDate, day);
    currentDate = date;
    dayAgenda = futureAgenda.get(date) ?? [];
    futureAgenda.delete(date);
    const dow = new Date(parseDate(date)).getUTCDay();
    const isLast3Weeks = daysBetween(date, endDate) < 21;

    // Morning goods received (07:30) for products below their reorder point
    const grnAt = colomboTime(date, 7, 30);
    dayAgenda.push({
      at: grnAt,
      order: agendaOrder++,
      run: () => {
        if (day === 0) return;
        const bySupplier = new Map<number, { p: ProductState; packs: number; expiry: string }[]>();
        for (const p of sellableProducts) {
          if (p.entry.profile === 'lowstock' && isLast3Weeks) continue;
          if (sellableQty(p, date, grnAt).gte(p.expectedUnitsPerDay * 7)) continue;
          const packs = Math.max(1, Math.ceil((p.expectedUnitsPerDay * rng.int(25, 35)) / p.packSize));
          if (!bySupplier.has(p.entry.supplier)) bySupplier.set(p.entry.supplier, []);
          bySupplier.get(p.entry.supplier)!.push({ p, packs, expiry: expiryFor(p, date, false) });
        }
        for (const [idx, lines] of [...bySupplier.entries()].sort((a, b) => a[0] - b[0])) receiveGoods(idx, lines, date, grnAt);
      }
    });

    // Supplier payments on the 10th and 25th: settle purchases older than 30 days
    const dom = Number(date.slice(8, 10));
    if (dom === 10 || dom === 25) {
      const payAt = colomboTime(date, 15, 30);
      dayAgenda.push({
        at: payAt,
        order: agendaOrder++,
        run: () => {
          suppliers.forEach((s, idx) => {
            const cutoff = addDays(date, -30);
            const owedOld = s.purchasesByDate.filter((x) => x.date <= cutoff).reduce((a, x) => a.plus(x.amount), ZERO).minus(s.paidTotal);
            let amount = idx === SLOW_PAYING_SUPPLIER ? r2(owedOld.times(0.7)) : owedOld;
            amount = Decimal.min(amount, s.balance);
            if (amount.lte(0)) return;
            const paymentId = rng.uuid();
            const methodPick = rng.chance(0.7) ? 'bank_transfer' : 'cheque';
            const ref = methodPick === 'cheque' ? `CHQ-${rng.int(100000, 999999)}` : `TT-${rng.int(1000000, 9999999)}`;
            buf.supplierPayments.push([paymentId, s.id, amount.toFixed(2), methodPick, ref, 'Generated sales history (dev seed)', ownerId, date, payAt]);
            s.paidTotal = s.paidTotal.plus(amount);
            supplierLedger(s, 'payment', amount.negated(), 'supplier_payment', paymentId, ownerId, payAt);
            counts.supplierPayments++;
          });
        }
      });
    }

    // Customer repayments
    customers.forEach((c, idx) => {
      if (c.nextRepayment !== date) return;
      c.nextRepayment = addDays(date, rng.int(7, 21));
      const at = colomboTime(date, rng.int(10, 19), rng.int(0, 59), rng.int(0, 59));
      dayAgenda.push({
        at,
        order: agendaOrder++,
        run: () => {
          if (c.balance.lte(0)) return;
          if (SLOW_PAYING_CUSTOMERS.has(idx) && !rng.chance(0.15)) return;
          let amount = rng.chance(0.5) ? c.balance : c.balance.times(rng.float(0.4, 0.8)).dividedBy(100).floor().times(100);
          if (SLOW_PAYING_CUSTOMERS.has(idx)) amount = Decimal.min(c.balance, D(500));
          if (amount.lte(0)) return;
          const paymentId = rng.uuid();
          const recKey = `REC:${compact(date)}`;
          const paymentNo = `REC-${compact(date)}-${String(nextSeq(recKey)).padStart(4, '0')}`;
          const method = rng.weighted(['cash', 'bank_transfer', 'cheque', 'card'], [65, 20, 10, 5]);
          buf.customerPayments.push([paymentId, c.id, paymentNo, amount.toFixed(2), method, method === 'cash' ? null : `REF${rng.int(100000, 999999)}`, false, pharmacistId, date, at]);
          customerLedger(c, 'payment', amount.negated(), 'customer_payment', paymentId, pharmacistId, at);
          counts.customerPayments++;
        }
      });
    });

    // Sales times for the day
    const monthWave = 1 + 0.08 * Math.sin((parseDate(date) / DAY_MS / 365) * 2 * Math.PI);
    const nBills = Math.max(1, Math.round(billsPerDay * WEEKDAY_FACTOR[dow] * monthWave * rng.float(0.85, 1.15)));
    const saleTimes: Date[] = [];
    for (let i = 0; i < nBills; i++) {
      if (rng.chance(0.01)) {
        // late-night sale just after Colombo midnight (previous UTC date)
        saleTimes.push(colomboTime(date, 0, rng.int(0, 59), rng.int(0, 59)));
      } else {
        saleTimes.push(colomboTime(date, rng.weighted(HOURS, HOUR_WEIGHTS), rng.int(0, 59), rng.int(0, 59)));
      }
    }
    saleTimes.sort((a, b) => a.getTime() - b.getTime());

    // Run events in time order. New events added during the day (voids) are picked up too.
    let si = 0;
    for (;;) {
      dayAgenda.sort((a, b) => a.at.getTime() - b.at.getTime() || a.order - b.order);
      const nextAgenda = dayAgenda[0];
      const nextSale = saleTimes[si];
      if (!nextAgenda && !nextSale) break;
      if (nextAgenda && (!nextSale || nextAgenda.at.getTime() <= nextSale.getTime())) {
        dayAgenda.shift();
        nextAgenda.run();
      } else {
        si++;
        makeSale(date, nextSale);
      }
    }
  }

  // ---- Write to the database (order respects foreign keys and triggers) ----
  log(`Simulated ${counts.sales} sales, ${counts.saleItems} sale lines, ${counts.purchases} GRNs. Writing...`);
  await insertRows(db, 'batches', ['id', 'product_id', 'supplier_id', 'batch_no', 'expiry_date', 'cost_price', 'mrp', 'initial_quantity', 'current_quantity', 'is_active', 'created_at'], buf.batches);
  await insertRows(db, 'purchases', ['id', 'supplier_id', 'invoice_no', 'purchase_date', 'total_amount', 'status', 'notes', 'created_by', 'created_at'], buf.purchases);
  await insertRows(db, 'purchase_items', ['id', 'purchase_id', 'product_id', 'batch_id', 'batch_no', 'expiry_date', 'pack_size_snapshot', 'packs_received', 'pack_cost', 'quantity', 'cost_price', 'mrp', 'line_total', 'created_at'], buf.purchaseItems);
  await insertRows(db, 'sales', [
    'id', 'bill_no', 'customer_id', 'has_rx_items', 'subtotal', 'discount_amount', 'discount_percent', 'tax_amount', 'total_amount',
    'paid_amount', 'tendered_amount', 'change_amount', 'balance_due', 'payment_status', 'status', 'doctor_name', 'patient_name',
    'cashier_id', 'void_reason', 'voided_by', 'voided_at', 'created_at', 'idempotency_key'
  ], buf.sales);
  await insertRows(db, 'sale_items', ['id', 'sale_id', 'product_id', 'batch_id', 'quantity', 'unit_cost_price', 'unit_selling_price', 'discount_amount', 'line_total', 'created_at'], buf.saleItems);
  await insertRows(db, 'payments', ['id', 'sale_id', 'payment_type', 'amount', 'reference_no', 'created_at'], buf.payments);
  await insertRows(db, 'sales_returns', ['id', 'original_sale_id', 'return_no', 'refund_amount', 'balance_due_reduction', 'refund_payment_type', 'reason', 'processed_by', 'business_date', 'created_at'], buf.salesReturns);
  await insertRows(db, 'sales_return_items', ['id', 'sales_return_id', 'sale_item_id', 'batch_id', 'quantity', 'refund_unit_price', 'line_total', 'unit_cost_price', 'is_damaged', 'is_restocked', 'created_at'], buf.salesReturnItems);
  await insertRows(db, 'customer_payments', ['id', 'customer_id', 'payment_no', 'amount', 'payment_method', 'reference_no', 'allow_overpayment', 'received_by', 'business_date', 'created_at'], buf.customerPayments);
  await insertRows(db, 'supplier_payments', ['id', 'supplier_id', 'amount', 'payment_method', 'reference_no', 'notes', 'paid_by', 'business_date', 'created_at'], buf.supplierPayments);
  // Stock movements in chronological order so batch quantities never dip below zero
  await insertRows(db, 'stock_movements', ['id', 'batch_id', 'movement_type', 'qty_change', 'ref_type', 'ref_id', 'created_by', 'created_at'], buf.stockMovements);
  // Ledgers row by row: each trigger checks balance_after against the running balance
  for (const row of buf.customerLedger) {
    await db.query(`INSERT INTO customer_ledger (id, customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, row);
  }
  for (const row of buf.supplierLedger) {
    await db.query(`INSERT INTO supplier_ledger (id, supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, row);
  }
  for (const [key, n] of buf.sequences) {
    if (key.startsWith('SH-GRN:')) continue;
    await db.query(
      `INSERT INTO bill_sequences (sequence_key, current_number) VALUES ($1, $2)
       ON CONFLICT (sequence_key) DO UPDATE SET current_number = GREATEST(bill_sequences.current_number, EXCLUDED.current_number)`,
      [key, n]
    );
  }
  await db.query(
    `INSERT INTO settings (key, value, description) VALUES ($1, $2, $3)`,
    [
      SALES_HISTORY_MARKER_KEY,
      JSON.stringify({ version: SALES_HISTORY_VERSION, seed, from: startDate, to: endDate, billsPerDay, generatedAt: new Date().toISOString(), counts }),
      'Marker written by db/seeds/sales-history.ts (dev only). Its presence stops the generator from running twice.'
    ]
  );

  return { skipped: false, from: startDate, to: endDate, seed, counts };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv: string[]): SalesHistoryOptions {
  const opts: SalesHistoryOptions = {};
  for (const arg of argv) {
    const [k, v] = arg.replace(/^--/, '').split('=');
    if (k === 'months') opts.months = Number(v);
    else if (k === 'end') opts.endDate = v;
    else if (k === 'seed') opts.seed = Number(v);
    else if (k === 'bills-per-day') opts.billsPerDay = Number(v);
    else throw new Error(`Unknown option '${arg}'. Options: --months=N --end=YYYY-MM-DD --seed=N --bills-per-day=N`);
  }
  return opts;
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    console.error('❌ Refusing to run the sales history generator in production!');
    process.exit(1);
  }
  const options = parseArgs(process.argv.slice(2));
  const connectionString = process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5433/pharmacy_pos';
  const pool = new Pool({ connectionString });
  const client = await pool.connect();
  const started = Date.now();
  try {
    await client.query('BEGIN');
    const result = await generateSalesHistory(client, options);
    if (result.skipped) {
      await client.query('ROLLBACK');
      console.log(`ℹ️  Sales history not generated: ${result.reason}. Rebuild the database to regenerate.`);
      return;
    }
    console.log('Committing (deferred integrity checks run now)...');
    await client.query('COMMIT');
    const c = result.counts!;
    console.log(
      `✅ Sales history ${result.from} to ${result.to} (seed ${result.seed}) in ${((Date.now() - started) / 1000).toFixed(1)}s:\n` +
        `   ${c.sales} sales (${c.voidedSales} voided), ${c.saleItems} sale lines, ${c.payments} payments, ${c.salesReturns} returns\n` +
        `   ${c.purchases} GRNs, ${c.batches} batches, ${c.stockMovements} stock movements\n` +
        `   ${c.customerPayments} customer repayments, ${c.supplierPayments} supplier payments`
    );
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('❌ Sales history generation failed:', err);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module || process.argv[1]?.endsWith('sales-history.ts')) {
  main();
}
