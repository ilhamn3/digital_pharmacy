import Decimal from 'decimal.js';

/**
 * Pricing and VAT rules (Step 8c). Pure functions, decimal.js only, no floats.
 * See docs/business-rules.md for the client-facing description of every rule here.
 *
 * Units: stock, sale_items.quantity and batches.mrp are per BASE unit (one tablet, one capsule,
 * one inhaler). A pack holds products.pack_size base units.
 */

export const DEFAULT_LOOSE_STEP = new Decimal('0.50');
export const MAX_LOOSE_STEP = new Decimal('1000');

/** Pack price = MRP per base unit x pack size, rounded half-up to 2 decimals. */
export function packPrice(mrpPerBaseUnit: Decimal.Value, packSize: number): Decimal {
  return new Decimal(mrpPerBaseUnit).times(packSize).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** Rounds UP (towards +infinity) to the next multiple of `step`. step <= 0 means no rounding (2 dp). */
export function ceilToStep(value: Decimal.Value, step: Decimal.Value): Decimal {
  const v = new Decimal(value);
  const s = new Decimal(step);
  if (s.lte(0)) return v.toDecimalPlaces(2, Decimal.ROUND_UP);
  return v.dividedBy(s).toDecimalPlaces(0, Decimal.ROUND_CEIL).times(s).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/** The selling-price fields of a batch. */
export interface BatchPricing {
  /** MRP per base unit, 2 dp (batches.mrp). */
  mrp: Decimal.Value;
  /** MRP of one pack as entered (batches.pack_price), the source of truth for pack sales. */
  packPrice?: Decimal.Value | null;
  /** Pack size the pack price refers to (batches.pack_size). */
  packSize?: number | string | null;
}

/**
 * Price of one pack of `packSize` base units from this batch.
 * - batches.pack_price, when the batch's pack is this pack size: exactly the price entered
 *   (12 tablets at 25.00 => 25.00).
 * - otherwise (pack size changed since the batch was received, or a legacy line sold by the base
 *   unit, packSize 1): MRP per base unit x packSize, rounded to 2 dp.
 */
export function batchPackPrice(batch: BatchPricing, packSize: number): Decimal {
  if (batch.packPrice !== null && batch.packPrice !== undefined && Number(batch.packSize) === packSize) {
    return new Decimal(batch.packPrice).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }
  return packPrice(batch.mrp, packSize);
}

/**
 * Price of ONE loose base unit.
 * - products.loose_price, when set, is used as is.
 * - Otherwise pack price / pack size, rounded UP to the next multiple of the loose_price_rounding
 *   step (default 0.50 LKR). Example: 25.00 / 12 = 2.0833 => 2.50.
 */
export function looseUnitPrice(args: {
  packPrice: Decimal.Value;
  packSize: number;
  step: Decimal.Value;
  override?: Decimal.Value | null;
}): Decimal {
  if (args.override !== null && args.override !== undefined && new Decimal(args.override).gt(0)) {
    return new Decimal(args.override).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }
  const perUnit = new Decimal(args.packPrice).dividedBy(Math.max(1, args.packSize));
  return ceilToStep(perUnit, args.step);
}

/**
 * Price per ENTERED unit for a batch: one pack (sellMode 'pack') or one loose base unit.
 * Legacy lines (no sellMode) are priced as a pack of 1, i.e. the MRP per base unit.
 */
export function enteredUnitPrice(args: {
  sellMode: 'pack' | 'loose';
  batch: BatchPricing;
  packSize: number;
  step: Decimal.Value;
  looseOverride?: Decimal.Value | null;
}): Decimal {
  const pack = batchPackPrice(args.batch, args.packSize);
  if (args.sellMode === 'pack') return pack;
  return looseUnitPrice({ packPrice: pack, packSize: args.packSize, step: args.step, override: args.looseOverride });
}

/**
 * Exact (unrounded) amount for `baseQty` base units of one batch in the line's mode:
 * packs x pack price, or loose units x loose price. Rounded once per cart line by the caller.
 */
export function exactSliceAmount(baseQty: Decimal.Value, sellMode: 'pack' | 'loose', unitPrice: Decimal.Value, packSize: number): Decimal {
  const q = new Decimal(baseQty);
  const entered = sellMode === 'pack' ? q.dividedBy(Math.max(1, packSize)) : q;
  return entered.times(unitPrice);
}

/** Base units for an entered quantity. */
export function toBaseQuantity(enteredQty: Decimal.Value, sellMode: 'pack' | 'loose', packSize: number): Decimal {
  const q = new Decimal(enteredQty);
  return sellMode === 'pack' ? q.times(packSize) : q;
}

/** Orders sale-line ids the way PostgreSQL orders UUIDs (byte order = lowercase hex order). */
export function compareIds(a: string, b: string): number {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Bill-discount share per sale line: proportional to line_total / subtotal, rounded half-up to
 * 2 decimals, lines in sale_items.id order, the last line takes the remainder. The returns route,
 * the checkout VAT calculation and the Phase 2 product report all use this exact rule, so the
 * shares of a sale always add up to sales.discount_amount.
 */
export function allocateBillDiscount(
  lines: { id: string; lineTotal: Decimal.Value }[],
  subtotal: Decimal.Value,
  billDiscount: Decimal.Value
): Map<string, Decimal> {
  const sub = new Decimal(subtotal);
  const disc = new Decimal(billDiscount);
  const ordered = [...lines].sort((a, b) => compareIds(a.id, b.id));
  const shares = new Map<string, Decimal>();
  let allocated = new Decimal(0);
  ordered.forEach((line, idx) => {
    let share = new Decimal(0);
    if (sub.gt(0) && disc.gt(0)) {
      if (idx === ordered.length - 1) {
        share = disc.minus(allocated);
      } else {
        share = new Decimal(line.lineTotal).dividedBy(sub).times(disc).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        allocated = allocated.plus(share);
      }
    }
    shares.set(line.id, share);
  });
  return shares;
}

/**
 * VAT on one line, computed on the line total AFTER its bill-discount share and rounded half-up
 * per line to 2 decimals.
 * - exclusive (prices_include_tax = false): tax = base x rate / 100, added on top;
 * - inclusive (prices_include_tax = true):  tax = base x rate / (100 + rate), already inside base.
 * Exempt lines (products.is_taxable = false) and a 0 rate carry 0 tax.
 */
export function lineTax(base: Decimal.Value, ratePercent: Decimal.Value, inclusive: boolean, taxable: boolean): Decimal {
  const b = new Decimal(base);
  const r = new Decimal(ratePercent);
  if (!taxable || r.lte(0) || b.lte(0)) return new Decimal(0);
  const raw = inclusive ? b.times(r).dividedBy(r.plus(100)) : b.times(r).dividedBy(100);
  return raw.toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
}

/**
 * Amount to refund for `requested` of `sold` units of a line whose customer-facing value is
 * `total`, after `alreadyRefunded` was refunded on earlier returns. A return that completes the
 * line refunds the exact remainder; otherwise total / sold x requested, rounded half-up, capped
 * at what is left. Same rule as the Step 7 returns route.
 */
export function proportionalRefund(args: {
  total: Decimal.Value;
  sold: Decimal.Value;
  previouslyReturned: Decimal.Value;
  requested: Decimal.Value;
  alreadyRefunded: Decimal.Value;
}): Decimal {
  const total = new Decimal(args.total);
  const sold = new Decimal(args.sold);
  const remaining = Decimal.max(0, total.minus(args.alreadyRefunded));
  if (new Decimal(args.previouslyReturned).plus(args.requested).equals(sold)) return remaining;
  return Decimal.min(remaining, total.dividedBy(sold).times(args.requested).toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
}
