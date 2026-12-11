/**
 * Phase 2 report services: sales summary and sales trend.
 *
 * Part 1 checks hand-calculated totals from test/fixtures/reports-fixture.ts (February 2024).
 * Part 2 checks the services against independent SQL on generated history (2023-02..03).
 * Every test runs inside a rolled-back transaction, so pharmacy_test is left untouched.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Decimal from 'decimal.js';
import { Pool, PoolClient } from 'pg';
import { getSalesSummary, getSalesTrend, ReportParamsError, MAX_RANGE_MONTHS } from '../src/services/reports/index.js';
import { createReportFixture, FIXTURE_FEBRUARY, FIXTURE_PERIOD } from './fixtures/reports-fixture.js';
import { generateSalesHistory } from '../../../db/seeds/sales-history';

const connectionString = process.env.DATABASE_URL!;
const MONEY = /^-?\d+\.\d{2}$/;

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

describe('getSalesSummary (hand-calculated fixture)', () => {
  it('matches the hand-calculated February totals', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const s = await getSalesSummary(FIXTURE_PERIOD, c);
      expect(s).toEqual({ period: FIXTURE_PERIOD, ...FIXTURE_FEBRUARY });
    });
  });

  it('rounds COGS once on the aggregate, not per line', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const s = await getSalesSummary(FIXTURE_PERIOD, c);
      const perLine = (
        await c.query(
          `SELECT SUM(ROUND(si.quantity * si.unit_cost_price, 2))::text AS v
             FROM sale_items si JOIN sales s ON s.id = si.sale_id
            WHERE s.bill_no LIKE 'RPTFIX-%' AND s.status = 'completed'`
        )
      ).rows[0].v;
      expect(perLine).toBe('492.06');
      expect(s.cogsBeforeReturns).toBe('492.07');
    });
  });

  it('returns every money field as a 2-decimal string', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const s = await getSalesSummary(FIXTURE_PERIOD, c);
      for (const key of ['grossSales', 'returns', 'netSales', 'cogs', 'cogsBeforeReturns', 'returnedCogs', 'grossProfit', 'averageBill', 'taxCollected', 'marginPercent'] as const) {
        expect(typeof s[key], key).toBe('string');
        expect(s[key], key).toMatch(MONEY);
      }
      expect(typeof s.billCount).toBe('number');
    });
  });

  it('uses the Colombo business date: a 00:30 sale belongs to that day, not the UTC day before', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const d15 = await getSalesSummary({ from: '2024-02-15', to: '2024-02-15' }, c);
      expect(d15).toMatchObject({ grossSales: '10.00', billCount: 1, cogs: '5.00', averageBill: '10.00' });

      // 2024-02-14: no sales at all (S5 is 19:00 UTC on the 14th), only the damaged return R2.
      const d14 = await getSalesSummary({ from: '2024-02-14', to: '2024-02-14' }, c);
      expect(d14).toMatchObject({
        grossSales: '0.00',
        returns: '5.00',
        netSales: '-5.00',
        cogs: '0.00',
        returnedCogs: '0.00',
        billCount: 0,
        averageBill: null
      });
    });
  });

  it('excludes voided sales', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const d11 = await getSalesSummary({ from: '2024-02-11', to: '2024-02-11' }, c);
      expect(d11).toMatchObject({ grossSales: '0.00', cogs: '0.00', billCount: 0 });
    });
  });

  it('counts returns by return date and only restocked returns reduce COGS', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      // R1 (restocked) on the 13th, sale was on the 10th.
      const d13 = await getSalesSummary({ from: '2024-02-13', to: '2024-02-13' }, c);
      expect(d13).toMatchObject({ grossSales: '0.00', returns: '87.00', netSales: '-87.00', returnedCogs: '66.67', cogs: '-66.67', grossProfit: '-20.33' });

      // R3 is dated 2024-03-02, so it appears in March even though its sale was in February.
      const march = await getSalesSummary({ from: '2024-03-01', to: '2024-03-31' }, c);
      expect(march).toMatchObject({ grossSales: '0.00', returns: '5.00', returnedCogs: '2.50', billCount: 0, marginPercent: '50.00' });
    });
  });

  it('returns zeros and null ratios for an empty range', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const jan = await getSalesSummary({ from: '2024-01-01', to: '2024-01-31' }, c);
      expect(jan).toEqual({
        period: { from: '2024-01-01', to: '2024-01-31' },
        grossSales: '0.00',
        returns: '0.00',
        netSales: '0.00',
        cogs: '0.00',
        cogsBeforeReturns: '0.00',
        returnedCogs: '0.00',
        grossProfit: '0.00',
        marginPercent: null,
        billCount: 0,
        averageBill: null,
        taxCollected: '0.00',
        taxRefunded: '0.00',
        netTaxCollected: '0.00'
      });
    });
  });
});

describe('getSalesTrend (hand-calculated fixture)', () => {
  it('daily: one bucket per day, values per day, sums back to the summary', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const t = await getSalesTrend(FIXTURE_PERIOD, 'day', c);
      expect(t.granularity).toBe('day');
      expect(t.points).toHaveLength(29);
      expect(t.points[0]).toMatchObject({ periodStart: '2024-02-01', periodEnd: '2024-02-01', netSales: '0.00', billCount: 0, marginPercent: null });
      expect(t.points[28]).toMatchObject({ periodStart: '2024-02-29', periodEnd: '2024-02-29' });

      const day = (d: string) => t.points.find((p) => p.periodStart === d)!;
      expect(day('2024-02-10')).toMatchObject({ grossSales: '400.00', netSales: '400.00', cogs: '287.07', billCount: 2, taxCollected: '5.00' });
      expect(day('2024-02-12')).toMatchObject({ netSales: '135.00', cogs: '100.00', billCount: 1 });
      expect(day('2024-02-13')).toMatchObject({ grossSales: '0.00', returns: '87.00', netSales: '-87.00', cogs: '-66.67' });
      expect(day('2024-02-14')).toMatchObject({ returns: '5.00', netSales: '-5.00', cogs: '0.00', billCount: 0 });
      expect(day('2024-02-15')).toMatchObject({ netSales: '10.00', cogs: '5.00', billCount: 1 });
      expect(day('2024-02-20')).toMatchObject({ netSales: '135.00', cogs: '100.00', billCount: 3, marginPercent: '25.93' });

      const sum = (k: 'netSales' | 'grossSales' | 'returns' | 'taxCollected') =>
        t.points.reduce((a, p) => a.plus(p[k]), new Decimal(0)).toFixed(2);
      expect(sum('netSales')).toBe(FIXTURE_FEBRUARY.netSales);
      expect(sum('grossSales')).toBe(FIXTURE_FEBRUARY.grossSales);
      expect(sum('returns')).toBe(FIXTURE_FEBRUARY.returns);
      expect(sum('taxCollected')).toBe(FIXTURE_FEBRUARY.taxCollected);
      expect(t.points.reduce((a, p) => a + p.billCount, 0)).toBe(FIXTURE_FEBRUARY.billCount);
    });
  });

  it('weekly: ISO weeks starting Monday, first and last bucket clipped to the range', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const t = await getSalesTrend(FIXTURE_PERIOD, 'week', c);
      expect(t.points.map((p) => [p.periodStart, p.periodEnd])).toEqual([
        ['2024-02-01', '2024-02-04'],
        ['2024-02-05', '2024-02-11'],
        ['2024-02-12', '2024-02-18'],
        ['2024-02-19', '2024-02-25'],
        ['2024-02-26', '2024-02-29']
      ]);
      expect(t.points.map((p) => p.netSales)).toEqual(['0.00', '400.00', '53.00', '135.00', '0.00']);
      // Week of the 12th: COGS 99.9999 + 5.0000 = 105.00, less restocked return 66.67.
      expect(t.points[2]).toMatchObject({ cogs: '38.33', grossProfit: '14.67', billCount: 2 });
    });
  });

  it('monthly: a single full month equals the summary', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const t = await getSalesTrend(FIXTURE_PERIOD, 'month', c);
      expect(t.points).toHaveLength(1);
      const { grossSales, returns, netSales, cogs, grossProfit, marginPercent, billCount, taxCollected } = FIXTURE_FEBRUARY;
      expect(t.points[0]).toEqual({
        periodStart: '2024-02-01',
        periodEnd: '2024-02-29',
        grossSales, returns, netSales, cogs, grossProfit, marginPercent, billCount, taxCollected
      });
    });
  });

  it('monthly: partial months at both ends are clipped to the range', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const t = await getSalesTrend({ from: '2024-01-20', to: '2024-03-05' }, 'month', c);
      expect(t.points.map((p) => [p.periodStart, p.periodEnd, p.netSales])).toEqual([
        ['2024-01-20', '2024-01-31', '0.00'],
        ['2024-02-01', '2024-02-29', '588.00'],
        ['2024-03-01', '2024-03-05', '-5.00']
      ]);
    });
  });
});

describe('Report parameter validation', () => {
  const bad: [string, unknown][] = [
    ['impossible date', { from: '2024-02-30', to: '2024-03-01' }],
    ['wrong format', { from: '01/02/2024', to: '2024-03-01' }],
    ['missing to', { from: '2024-02-01' }],
    ['from after to', { from: '2024-03-01', to: '2024-02-01' }],
    [`${MAX_RANGE_MONTHS} months or longer`, { from: '2022-01-01', to: '2024-01-01' }],
    ['not an object', '2024-02-01']
  ];
  for (const [name, input] of bad) {
    it(`rejects ${name}`, async () => {
      await expect(getSalesSummary(input as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
      await expect(getSalesTrend(input as any, 'day', pool)).rejects.toBeInstanceOf(ReportParamsError);
    });
  }

  it('reports a clear issue for a malformed date instead of crashing', async () => {
    const err = await getSalesSummary({ from: '01/02/2024', to: '2024-03-01' }, pool).catch((e) => e);
    expect(err).toBeInstanceOf(ReportParamsError);
    expect(err.issues.some((m: string) => m.startsWith('from: must be a date in YYYY-MM-DD format'))).toBe(true);
  });

  it('accepts a range just under the limit', async () => {
    await expect(getSalesSummary({ from: '2022-01-01', to: '2023-12-31' }, pool)).resolves.toBeTruthy();
  });

  it('rejects an unknown granularity', async () => {
    await expect(getSalesTrend(FIXTURE_PERIOD, 'year' as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
  });
});

describe('Reconciliation against independent SQL on generated history', () => {
  const FROM = '2023-02-01';
  const TO = '2023-03-31';
  const range = `s.created_at >= ('${FROM}'::date)::timestamp AT TIME ZONE 'Asia/Colombo'
             AND s.created_at <  ('${TO}'::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo'`;

  it('summary and trend agree with SQL written a different way', async () => {
    await inRolledBackTx(async (c) => {
      await generateSalesHistory(c, { endDate: TO, months: 2, billsPerDay: 15, seed: 7, log: () => {} });
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');

      const expected = (
        await c.query(
          `SELECT
             (SELECT COUNT(*)::int FROM sales s WHERE s.status = 'completed' AND ${range}) AS bills,
             (SELECT COALESCE(SUM(s.total_amount - s.tax_amount), 0)::numeric(14,2)::text FROM sales s WHERE s.status = 'completed' AND ${range}) AS gross,
             (SELECT COALESCE(SUM(s.tax_amount), 0)::numeric(14,2)::text FROM sales s WHERE s.status = 'completed' AND ${range}) AS tax,
             (SELECT ROUND(COALESCE(SUM(si.quantity * si.unit_cost_price), 0), 2)::text
                FROM sale_items si JOIN sales s ON s.id = si.sale_id WHERE s.status = 'completed' AND ${range}) AS cogs_sold,
             (SELECT COALESCE(SUM(ri.line_total), 0)::numeric(14,2)::text
                FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.sales_return_id
               WHERE r.business_date BETWEEN '${FROM}' AND '${TO}') AS returns,
             (SELECT ROUND(COALESCE(SUM(ri.quantity * ri.unit_cost_price), 0), 2)::text
                FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.sales_return_id
               WHERE r.business_date BETWEEN '${FROM}' AND '${TO}' AND ri.is_restocked) AS cogs_returned,
             (SELECT COUNT(*)::int FROM sales s WHERE s.status = 'voided' AND ${range}) AS voided`
        )
      ).rows[0];
      expect(expected.bills).toBeGreaterThan(500);
      expect(expected.voided).toBeGreaterThan(0);
      expect(Number(expected.returns)).toBeGreaterThan(0);

      const s = await getSalesSummary({ from: FROM, to: TO }, c);
      const net = new Decimal(expected.gross).minus(expected.returns);
      const cogs = new Decimal(expected.cogs_sold).minus(expected.cogs_returned);
      expect(s).toMatchObject({
        billCount: expected.bills,
        grossSales: expected.gross,
        returns: expected.returns,
        netSales: net.toFixed(2),
        cogsBeforeReturns: expected.cogs_sold,
        returnedCogs: expected.cogs_returned,
        cogs: cogs.toFixed(2),
        grossProfit: net.minus(cogs).toFixed(2),
        taxCollected: expected.tax,
        averageBill: net.dividedBy(expected.bills).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2),
        marginPercent: net.minus(cogs).times(100).dividedBy(net).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2)
      });

      for (const g of ['day', 'week', 'month'] as const) {
        const t = await getSalesTrend({ from: FROM, to: TO }, g, c);
        const total = (k: 'grossSales' | 'returns' | 'netSales' | 'taxCollected') =>
          t.points.reduce((a, p) => a.plus(p[k]), new Decimal(0)).toFixed(2);
        expect(total('grossSales'), g).toBe(s.grossSales);
        expect(total('returns'), g).toBe(s.returns);
        expect(total('netSales'), g).toBe(s.netSales);
        expect(total('taxCollected'), g).toBe(s.taxCollected);
        expect(t.points.reduce((a, p) => a + p.billCount, 0), g).toBe(s.billCount);
        // COGS is rounded per bucket, so the bucket sum may drift by at most half a cent per bucket.
        const cogsDrift = t.points.reduce((a, p) => a.plus(p.cogs), new Decimal(0)).minus(s.cogs).abs();
        expect(cogsDrift.lte(new Decimal('0.005').times(t.points.length * 2)), g).toBe(true);
        // Buckets are contiguous and cover the range exactly.
        expect(t.points[0].periodStart).toBe(FROM);
        expect(t.points[t.points.length - 1].periodEnd).toBe(TO);
      }
      expect((await getSalesTrend({ from: FROM, to: TO }, 'day', c)).points).toHaveLength(59);
      expect((await getSalesTrend({ from: FROM, to: TO }, 'month', c)).points).toHaveLength(2);
    });
  });
});
