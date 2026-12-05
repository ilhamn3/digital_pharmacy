import Decimal from 'decimal.js';

const CENT = new Decimal('0.01');

/**
 * Rounds each raw value to 2 decimals so that the rounded values add up exactly to `target`
 * (largest-remainder method). Each result is within one cent of its own half-up rounding.
 *
 * Used where the summary rounds once on the aggregate (COGS) but a breakdown (per product,
 * per category) must still add up to the summary to the cent.
 *
 * Ties are broken by input order, so the result is deterministic for a given ordering.
 */
export function allocateRounded(raws: Decimal[], target: Decimal): Decimal[] {
  const rounded = raws.map((r) => r.toDecimalPlaces(2, Decimal.ROUND_HALF_UP));
  if (raws.length === 0) return rounded;
  const sum = rounded.reduce((a, r) => a.plus(r), new Decimal(0));
  let cents = target.minus(sum).dividedBy(CENT).round().toNumber();
  if (cents === 0) return rounded;

  // Remainder lost (positive) or gained (negative) by rounding each value.
  const order = raws
    .map((r, i) => ({ i, rem: r.minus(rounded[i]) }))
    .sort((a, b) => (cents > 0 ? b.rem.comparedTo(a.rem) : a.rem.comparedTo(b.rem)) || a.i - b.i);
  const step = cents > 0 ? CENT : CENT.negated();
  for (let k = 0; cents !== 0; k = (k + 1) % order.length) {
    rounded[order[k].i] = rounded[order[k].i].plus(step);
    cents += cents > 0 ? -1 : 1;
  }
  return rounded;
}

/** gross profit / net sales * 100 to 2 decimals, or null when net sales is 0. */
export function marginPercent(netSales: Decimal, grossProfit: Decimal): string | null {
  if (netSales.isZero()) return null;
  return grossProfit.times(100).dividedBy(netSales).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

/** part / whole * 100 to 2 decimals, or null when whole is 0. */
export function sharePercent(part: Decimal, whole: Decimal): string | null {
  if (whole.isZero()) return null;
  return part.times(100).dividedBy(whole).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

export const money = (d: Decimal): string => d.toFixed(2);
