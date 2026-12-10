/**
 * Phase 2 report services: credit ageing, supplier dues, month comparison.
 * Expected values are hand-calculated from test/fixtures/reports-fixture.ts.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Decimal from 'decimal.js';
import { Pool, PoolClient } from 'pg';
import {
  ageLedger,
  AGEING_BUCKETS,
  bucketFor,
  getCreditOutstanding,
  getMonthComparison,
  getSupplierDues,
  LedgerEntry,
  ReportParamsError
} from '../src/services/reports/index.js';
import { createLedgerFixture, createReportFixture, FIXTURE_FEBRUARY, STOCK_FIXTURE_TODAY } from './fixtures/reports-fixture.js';
import { generateSalesHistory } from '../../../db/seeds/sales-history';

const connectionString = process.env.DATABASE_URL!;
let pool: Pool;

async function inRolledBackTx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

const savedAllow = process.env.ALLOW_DEV_SEED;
beforeAll(() => {
  pool = new Pool({ connectionString });
  process.env.ALLOW_DEV_SEED = 'yes';
});
afterAll(async () => {
  if (savedAllow === undefined) delete process.env.ALLOW_DEV_SEED;
  else process.env.ALLOW_DEV_SEED = savedAllow;
  await pool.end();
});

const e = (amount: string, date: string, refId: string, targetRefId: string | null = null): LedgerEntry => ({ amount, date, refId, targetRefId });
const fixed = (a: Record<string, Decimal>) => Object.fromEntries(Object.entries(a).map(([k, v]) => [k, v.toFixed(2)]));
const agedTotal = (ageing: Record<string, string>) => AGEING_BUCKETS.reduce((a, b) => a.plus(ageing[b]), new Decimal(0));

describe('ageLedger (pure)', () => {
  it('applies repayments FIFO to the oldest debt', () => {
    const r = ageLedger(
      [
        e('100.00', '2023-11-01', 'L1'),
        e('50.00', '2024-01-05', 'L2'),
        e('40.00', '2024-02-01', 'L3'),
        e('30.00', '2024-03-01', 'L4'),
        e('-120.00', '2024-03-02', 'P1')
      ],
      '2024-03-10'
    );
    // L1 cleared, L2 50 -> 30 (65 days), L3 40 (38 days), L4 30 (9 days).
    expect(fixed(r.ageing)).toEqual({ '0_30': '30.00', '31_60': '40.00', '61_90': '30.00', over_90: '0.00' });
    expect(r.balance.toFixed(2)).toBe('100.00');
    expect(r.oldestOpenDate).toBe('2024-01-05');
    expect(r.unappliedCredit.toFixed(2)).toBe('0.00');
  });

  it('a void or return reduces its own document first, the rest goes FIFO', () => {
    const r = ageLedger(
      [e('100.00', '2023-11-01', 'A'), e('50.00', '2024-02-01', 'B'), e('-20.00', '2024-02-02', 'R1', 'B'), e('-45.00', '2024-02-03', 'V1', 'B')],
      '2024-03-10'
    );
    // B: 50 - 20 = 30, then the 45 void takes B's 30 and the remaining 15 comes off A (oldest).
    expect(fixed(r.ageing)).toEqual({ '0_30': '0.00', '31_60': '0.00', '61_90': '0.00', over_90: '85.00' });
    expect(r.balance.toFixed(2)).toBe('85.00');
  });

  it('an overpayment becomes credit that pays the next debt', () => {
    const over = ageLedger([e('50.00', '2024-02-01', 'A'), e('-80.00', '2024-02-10', 'P')], '2024-03-10');
    expect(over.balance.toFixed(2)).toBe('-30.00');
    expect(over.unappliedCredit.toFixed(2)).toBe('30.00');
    expect(over.oldestOpenDate).toBeNull();

    const after = ageLedger([e('50.00', '2024-02-01', 'A'), e('-80.00', '2024-02-10', 'P'), e('100.00', '2024-03-05', 'B')], '2024-03-10');
    expect(fixed(after.ageing)).toEqual({ '0_30': '70.00', '31_60': '0.00', '61_90': '0.00', over_90: '0.00' });
    expect(after.unappliedCredit.toFixed(2)).toBe('0.00');
    expect(after.oldestOpenDate).toBe('2024-03-05');
  });

  it('bucket boundaries are 0-30, 31-60, 61-90, over 90 days', () => {
    expect([0, 30, 31, 60, 61, 90, 91].map(bucketFor)).toEqual(['0_30', '0_30', '31_60', '31_60', '61_90', '61_90', 'over_90']);
    const r = ageLedger([e('10.00', '2024-03-15', 'future')], '2024-03-10');
    expect(r.ageing['0_30'].toFixed(2)).toBe('10.00');
  });
});

describe('getCreditOutstanding', () => {
  it('ages each customer balance with FIFO repayments and targeted voids', async () => {
    await inRolledBackTx(async (c) => {
      const base = await createReportFixture(c);
      const f = await createLedgerFixture(c, base);
      const r = await getCreditOutstanding({ today: STOCK_FIXTURE_TODAY }, c);
      expect(r.asOf).toBe('2024-03-10');
      const byId = new Map(r.customers.map((x) => [x.customerId, x]));

      expect(byId.get(f.customers.b)).toEqual({
        customerId: f.customers.b,
        name: 'Report Fixture Customer B',
        creditLimit: '100.00',
        balance: '150.00',
        overLimit: true,
        ageing: { '0_30': '40.00', '31_60': '0.00', '61_90': '80.00', over_90: '30.00' },
        unappliedCredit: '0.00',
        oldestUnpaidDate: '2023-11-20',
        daysOutstanding: 111,
        lastPaymentDate: '2024-03-02',
        lastPaymentAmount: '20.00'
      });
      expect(byId.get(f.customers.c)).toMatchObject({
        balance: '-30.00',
        overLimit: false,
        ageing: { '0_30': '0.00', '31_60': '0.00', '61_90': '0.00', over_90: '0.00' },
        unappliedCredit: '30.00',
        oldestUnpaidDate: null,
        daysOutstanding: null,
        lastPaymentAmount: '80.00'
      });
      // The base fixture's credit sale S4 (135.00 on 2024-02-12, 27 days old).
      expect(byId.get(base.customer)).toMatchObject({ balance: '135.00', ageing: { '0_30': '135.00' }, oldestUnpaidDate: '2024-02-12', lastPaymentDate: null });

      // No phone numbers in the report.
      expect(JSON.stringify(r)).not.toContain('+94');
    });
  });

  it('every account reconciles: ageing minus store credit equals the balance, and totals add up', async () => {
    await inRolledBackTx(async (c) => {
      const base = await createReportFixture(c);
      await createLedgerFixture(c, base);
      await generateSalesHistory(c, { endDate: '2023-03-31', months: 2, billsPerDay: 15, seed: 7, log: () => {} });
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      const r = await getCreditOutstanding({}, c);
      expect(r.customers.length).toBeGreaterThan(5);
      for (const x of r.customers) {
        expect(agedTotal(x.ageing).minus(x.unappliedCredit).toFixed(2), x.name).toBe(x.balance);
      }
      expect(r.totals.customerCount).toBe(r.customers.length);
      expect(r.totals.balance).toBe(r.customers.reduce((a, x) => a.plus(x.balance), new Decimal(0)).toFixed(2));
      expect(agedTotal(r.totals.ageing).minus(r.totals.unappliedCredit).toFixed(2)).toBe(r.totals.balance);
      const dbTotal = (await c.query(`SELECT sum(credit_balance)::numeric(14,2)::text AS t FROM customers WHERE credit_balance <> 0`)).rows[0].t;
      expect(r.totals.balance).toBe(dbTotal);
      // Largest balance first.
      const balances = r.customers.map((x) => new Decimal(x.balance));
      expect(balances.every((v, i) => i === 0 || balances[i - 1].gte(v))).toBe(true);
    });
  });

  it('validates options', async () => {
    await expect(getCreditOutstanding({ today: '2024-02-30' }, pool)).rejects.toBeInstanceOf(ReportParamsError);
    await expect(getCreditOutstanding({ from: '2024-01-01' } as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
  });
});

describe('getSupplierDues', () => {
  it('shows balance, ageing of unpaid GRNs, last payment and last purchase', async () => {
    await inRolledBackTx(async (c) => {
      const base = await createReportFixture(c);
      const f = await createLedgerFixture(c, base);
      const r = await getSupplierDues({ today: STOCK_FIXTURE_TODAY }, c);
      expect(r.suppliers.find((s) => s.supplierId === f.supplier)).toEqual({
        supplierId: f.supplier,
        name: 'Report Fixture Supplier',
        outstandingBalance: '800.00',
        ageing: { '0_30': '500.00', '31_60': '0.00', '61_90': '300.00', over_90: '0.00' },
        unappliedCredit: '0.00',
        oldestUnpaidDate: '2024-01-05',
        daysOutstanding: 65,
        lastPaymentDate: '2024-02-25',
        lastPaymentAmount: '700.00',
        daysSinceLastPayment: 14,
        lastPurchaseDate: '2024-02-10',
        // Step 8c: fixture purchases use the default 0 credit days, so everything open is overdue.
        overdueAmount: '800.00',
        dueIn7DaysAmount: '0.00'
      });
    });
  });

  it('treats an opening balance with no ledger row (supplier create route) as the oldest debt', async () => {
    await inRolledBackTx(async (c) => {
      const base = await createReportFixture(c);
      const owner = base.users.owner;
      // Created like POST /suppliers with outstandingBalance 250.00: no ledger row for it.
      const id = (
        await c.query(
          `INSERT INTO suppliers (name, outstanding_balance, created_at) VALUES ('Report Fixture Opening', 250.00, '2023-12-01T09:00:00+05:30') RETURNING id`
        )
      ).rows[0].id;
      const ledger = async (date: string, type: string, amount: string, after: string, refType: string) =>
        c.query(
          `INSERT INTO supplier_ledger (supplier_id, entry_type, amount, balance_after, ref_type, ref_id, created_by, created_at)
           VALUES ($1, $2, $3, $4, $5, gen_random_uuid(), $6, $7)`,
          [id, type, amount, after, refType, owner, `${date}T12:00:00+05:30`]
        );
      await ledger('2024-03-01', 'purchase_credit', '100.00', '350.00', 'purchase');
      await ledger('2024-03-05', 'payment', '-300.00', '50.00', 'supplier_payment');

      const r = await getSupplierDues({ today: STOCK_FIXTURE_TODAY }, c);
      // The payment clears the 250.00 opening balance first, then 50.00 of the GRN.
      expect(r.suppliers.find((s) => s.supplierId === id)).toMatchObject({
        outstandingBalance: '50.00',
        ageing: { '0_30': '50.00', '31_60': '0.00', '61_90': '0.00', over_90: '0.00' },
        oldestUnpaidDate: '2024-03-01'
      });

      // Without the payment the opening balance would be over 90 days old.
      await ledger('2024-03-06', 'purchase_credit', '400.00', '450.00', 'purchase');
      const again = await getSupplierDues({ today: '2024-03-10' }, c);
      expect(again.suppliers.find((s) => s.supplierId === id)!.ageing['0_30']).toBe('450.00');
    });
  });

  it('reconciles on generated history', async () => {
    await inRolledBackTx(async (c) => {
      await generateSalesHistory(c, { endDate: '2023-03-31', months: 2, billsPerDay: 15, seed: 7, log: () => {} });
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      const r = await getSupplierDues({}, c);
      expect(r.suppliers.length).toBeGreaterThan(0);
      for (const s of r.suppliers) {
        expect(agedTotal(s.ageing).minus(s.unappliedCredit).toFixed(2), s.name).toBe(s.outstandingBalance);
      }
      const dbTotal = (await c.query(`SELECT sum(outstanding_balance)::numeric(14,2)::text AS t FROM suppliers WHERE outstanding_balance <> 0`)).rows[0].t;
      expect(r.totals.outstandingBalance).toBe(dbTotal);
      expect(r.suppliers.some((s) => s.lastPaymentDate !== null)).toBe(true);
    });
  });
});

describe('getMonthComparison', () => {
  it('handles a previous month with no sales: percent changes are null, not a divide by zero', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const m = await getMonthComparison('2024-02', c);
      expect(m).toMatchObject({
        month: '2024-02',
        previousMonth: '2024-01',
        period: { from: '2024-02-01', to: '2024-02-29' },
        previousPeriod: { from: '2024-01-01', to: '2024-01-31' },
        isCurrentMonth: false
      });
      expect(m.netSales).toEqual({ current: '588.00', previous: '0.00', change: '588.00', changePercent: null });
      expect(m.billCount).toEqual({ current: 7, previous: 0, change: 7, changePercent: null });
      expect(m.marginPercent).toEqual({ current: '27.65', previous: null, change: null, changePercent: null });
      expect(m.averageBill).toEqual({ current: '84.00', previous: null, change: null, changePercent: null });
      expect(m.current.netSales).toBe(FIXTURE_FEBRUARY.netSales);
    });
  });

  it('computes absolute and percent change against the previous month', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      // March has only return R3 (5.00, restocked at cost 2.50).
      const m = await getMonthComparison('2024-03', c);
      expect(m.grossSales).toEqual({ current: '0.00', previous: '680.00', change: '-680.00', changePercent: '-100.00' });
      expect(m.netSales).toEqual({ current: '-5.00', previous: '588.00', change: '-593.00', changePercent: '-100.85' });
      expect(m.returns).toEqual({ current: '5.00', previous: '92.00', change: '-87.00', changePercent: '-94.57' });
      expect(m.cogs).toEqual({ current: '-2.50', previous: '425.40', change: '-427.90', changePercent: '-100.59' });
      expect(m.billCount).toEqual({ current: 0, previous: 7, change: -7, changePercent: '-100.00' });
      // Margin change is in percentage points: 50.00 - 27.65.
      expect(m.marginPercent).toEqual({ current: '50.00', previous: '27.65', change: '22.35', changePercent: null });
      expect(m.averageBill).toEqual({ current: null, previous: '84.00', change: null, changePercent: null });
    });
  });

  it('crosses year boundaries and knows month lengths', async () => {
    const jan = await getMonthComparison('2024-01', pool);
    expect(jan).toMatchObject({ previousMonth: '2023-12', previousPeriod: { from: '2023-12-01', to: '2023-12-31' } });
    const feb23 = await getMonthComparison('2023-02', pool);
    expect(feb23.period).toEqual({ from: '2023-02-01', to: '2023-02-28' });
    const now = (await pool.query(`SELECT to_char(now() AT TIME ZONE 'Asia/Colombo', 'YYYY-MM') AS m`)).rows[0].m;
    expect((await getMonthComparison(now, pool)).isCurrentMonth).toBe(true);
  });

  it('rejects invalid months', async () => {
    for (const bad of ['2024-13', '2024-00', '2024-2', '24-02', '2024-02-01', '', 202402, null]) {
      await expect(getMonthComparison(bad as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
    }
  });
});
