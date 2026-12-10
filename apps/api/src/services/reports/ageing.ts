import Decimal from 'decimal.js';
import { Money } from './types.js';

/**
 * Debt ageing from an append-only ledger (customer_ledger or supplier_ledger).
 *
 * Allocation rules (project lead: repayments are applied FIFO to the oldest debt):
 * - A positive entry (credit sale, purchase on credit, positive adjustment) opens a debt "lot"
 *   dated on its Colombo business date. If the account holds unapplied credit (an earlier
 *   overpayment), that credit pays the new debt first.
 * - A negative entry that cancels a specific document reduces that document's lot first:
 *   a sale void reduces its sale, a sales return reduces the original sale, a purchase void
 *   reduces its purchase. Anything left over is treated like a repayment.
 * - Every other negative entry (payments, supplier returns, negative adjustments) pays the
 *   oldest open lots first (FIFO). Any excess becomes unapplied credit.
 *
 * So the open lots minus unapplied credit always equals the ledger balance.
 */

export type AgeingBucket = '0_30' | '31_60' | '61_90' | 'over_90';
export const AGEING_BUCKETS: readonly AgeingBucket[] = ['0_30', '31_60', '61_90', 'over_90'];
export type Ageing = Record<AgeingBucket, Money>;

export interface LedgerEntry {
  /** Positive increases the debt, negative decreases it. */
  amount: string;
  /** Colombo business date of the entry, YYYY-MM-DD. */
  date: string;
  /** Document the entry belongs to (a sale or purchase id for debt-opening entries). */
  refId: string;
  /** For negative entries that cancel a specific document: the id of the lot to reduce first. */
  targetRefId: string | null;
}

export interface AgeingResult {
  /** Final ledger balance: open lots minus unapplied credit. */
  balance: Decimal;
  /** Open debt by age bucket. */
  ageing: Record<AgeingBucket, Decimal>;
  /** Overpayment not yet used (a positive number; the account is in credit by this much). */
  unappliedCredit: Decimal;
  /** Business date of the oldest open lot, or null when nothing is owed. */
  oldestOpenDate: string | null;
}

const ZERO = new Decimal(0);

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function bucketFor(ageDays: number): AgeingBucket {
  if (ageDays <= 30) return '0_30';
  if (ageDays <= 60) return '31_60';
  if (ageDays <= 90) return '61_90';
  return 'over_90';
}

export interface AllocatedLot {
  /** Business date of the debt-opening entry. */
  date: string;
  refId: string;
  /** Amount the lot opened with (after any unapplied credit was used against it). */
  original: Decimal;
  /** Still unpaid after FIFO allocation. */
  open: Decimal;
}

/**
 * Applies the allocation rules above to one account's ledger (oldest first) and returns every
 * debt lot with what is still open, plus unapplied credit. Shared by ageing and supplier
 * invoice dues (Step 8c), so both always agree.
 */
export function allocateLedger(entries: LedgerEntry[]): { lots: AllocatedLot[]; unappliedCredit: Decimal } {
  const lots: AllocatedLot[] = [];
  let credit = ZERO;

  const payOldest = (amount: Decimal): Decimal => {
    let left = amount;
    for (const lot of lots) {
      if (left.isZero()) break;
      if (lot.open.isZero()) continue;
      const take = Decimal.min(lot.open, left);
      lot.open = lot.open.minus(take);
      left = left.minus(take);
    }
    return left;
  };

  for (const e of entries) {
    const amount = new Decimal(e.amount);
    if (amount.gt(0)) {
      const fromCredit = Decimal.min(credit, amount);
      credit = credit.minus(fromCredit);
      const open = amount.minus(fromCredit);
      if (open.gt(0)) lots.push({ date: e.date, refId: e.refId, original: open, open });
    } else if (amount.lt(0)) {
      let left = amount.negated();
      if (e.targetRefId) {
        for (const lot of lots) {
          if (lot.refId !== e.targetRefId || lot.open.isZero()) continue;
          const take = Decimal.min(lot.open, left);
          lot.open = lot.open.minus(take);
          left = left.minus(take);
        }
      }
      credit = credit.plus(payOldest(left));
    }
  }
  return { lots, unappliedCredit: credit };
}

/**
 * Ages one account's ledger as of `today`. Entries must be in ledger order (oldest first).
 * Lots dated after `today` count as 0 days old.
 */
export function ageLedger(entries: LedgerEntry[], today: string): AgeingResult {
  const { lots, unappliedCredit: credit } = allocateLedger(entries);

  const ageing: Record<AgeingBucket, Decimal> = { '0_30': ZERO, '31_60': ZERO, '61_90': ZERO, over_90: ZERO };
  let owed = ZERO;
  let oldestOpenDate: string | null = null;
  for (const lot of lots) {
    if (lot.open.isZero()) continue;
    const b = bucketFor(Math.max(0, daysBetween(lot.date, today)));
    ageing[b] = ageing[b].plus(lot.open);
    owed = owed.plus(lot.open);
    if (oldestOpenDate === null || lot.date < oldestOpenDate) oldestOpenDate = lot.date;
  }
  return { balance: owed.minus(credit), ageing, unappliedCredit: credit, oldestOpenDate };
}

export function ageingToMoney(a: Record<AgeingBucket, Decimal>): Ageing {
  return { '0_30': a['0_30'].toFixed(2), '31_60': a['31_60'].toFixed(2), '61_90': a['61_90'].toFixed(2), over_90: a.over_90.toFixed(2) };
}
