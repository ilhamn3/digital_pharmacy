import Decimal from 'decimal.js';

export interface PurchaseLineMathInput {
  packsReceived: number | string;
  packSize: number | string;
  packCost: number | string;
  /** MRP per base unit (pre-8c form). */
  mrp?: number | string;
  /** Step 8c: MRP of one pack as printed; takes precedence over `mrp`. */
  packMrp?: number | string;
  expiryDate: string; // YYYY-MM-DD
  batchNo?: string;
}

export interface PurchaseLineMathResult {
  quantity: string; // 2 dp
  unitCostPrice: string; // 4 dp
  lineTotal: string; // 2 dp
  /** MRP per base unit (2 dp) derived from the pack MRP, as the server stores it; null without one. */
  mrpPerUnit: string | null;
  warnings: string[];
  isExpired: boolean;
}

/**
 * Converts YYYY-MM month input to the last day of that month (YYYY-MM-DD).
 */
export function monthInputToExpiryDate(monthStr: string): string {
  if (!/^\d{4}-\d{2}$/.test(monthStr)) return monthStr;
  const [yStr, mStr] = monthStr.split('-');
  const year = parseInt(yStr, 10);
  const month = parseInt(mStr, 10);
  const lastDay = new Date(year, month, 0).getDate();
  return `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`;
}

export function calculatePurchaseLine(
  line: PurchaseLineMathInput,
  referenceDate: Date = new Date()
): PurchaseLineMathResult {
  const packs = new Decimal(line.packsReceived || 0);
  const packSize = new Decimal(line.packSize || 1);
  const packCost = new Decimal(line.packCost || 0);
  const hasPackMrp = line.packMrp !== undefined && line.packMrp !== '';
  const packMrp = new Decimal((hasPackMrp ? line.packMrp : 0) || 0);
  const mrp = new Decimal(line.mrp || 0);

  const quantityDec = packs.times(packSize).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const unitCostDec = packSize.gt(0)
    ? packCost.dividedBy(packSize).toDecimalPlaces(4, Decimal.ROUND_HALF_UP)
    : new Decimal(0);
  const lineTotalDec = packs.times(packCost).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);

  const warnings: string[] = [];
  let isExpired = false;

  let mrpPerUnit: string | null = null;
  if (hasPackMrp) {
    // Same rule as the server: pack MRP / pack size, half-up to 2 dp (display and valuation only).
    mrpPerUnit = packSize.gt(0) ? packMrp.dividedBy(packSize).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2) : null;
    if (packMrp.gt(0) && packCost.gt(0) && packMrp.lt(packCost)) {
      warnings.push(`Pack MRP (Rs. ${packMrp.toFixed(2)}) is below pack cost (Rs. ${packCost.toFixed(2)}).`);
    }
  } else if (mrp.gt(0) && unitCostDec.gt(0) && mrp.lt(unitCostDec)) {
    warnings.push(
      `MRP (Rs. ${mrp.toFixed(2)}) is below computed unit cost (Rs. ${unitCostDec.toFixed(4)}).`
    );
  }

  if (line.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(line.expiryDate)) {
    const today = new Date(referenceDate);
    today.setHours(0, 0, 0, 0);
    const exp = new Date(line.expiryDate);
    const diffDays = Math.ceil((exp.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays <= 0) {
      isExpired = true;
      warnings.push(`Batch${line.batchNo ? ` '${line.batchNo}'` : ''} is already expired (${line.expiryDate}).`);
    } else if (diffDays <= 90) {
      warnings.push(`Batch${line.batchNo ? ` '${line.batchNo}'` : ''} expires within ${diffDays} days (${line.expiryDate}).`);
    }
  }

  return {
    quantity: quantityDec.toFixed(2),
    unitCostPrice: unitCostDec.toFixed(4),
    lineTotal: lineTotalDec.toFixed(2),
    mrpPerUnit,
    warnings,
    isExpired
  };
}

export function calculatePurchaseGrandTotal(lines: PurchaseLineMathInput[]): string {
  return lines
    .reduce((acc, l) => acc.plus(new Decimal(calculatePurchaseLine(l).lineTotal)), new Decimal(0))
    .toFixed(2);
}
