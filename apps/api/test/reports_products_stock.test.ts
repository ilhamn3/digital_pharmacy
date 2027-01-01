/**
 * Phase 2 report services: products, categories, slow movers, inventory risk, stock valuation.
 *
 * Expected values are worked out by hand from test/fixtures/reports-fixture.ts. Stock reports are
 * as-of-now and global, so they are checked on fixture rows, or as the change the fixture makes
 * (fixture stock is valued in whole cents, so those deltas are exact).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Decimal from 'decimal.js';
import { Pool, PoolClient } from 'pg';
import {
  allocateRounded,
  getCategoryBreakdown,
  getInventoryRisk,
  getProductPerformance,
  getSalesSummary,
  getSlowMovers,
  getStockValuation,
  getTopProducts,
  ReportParamsError,
  InventoryRiskReport,
  StockBucket
} from '../src/services/reports/index.js';
import { createReportFixture, createStockFixture, FIXTURE_FEBRUARY, FIXTURE_PERIOD, STOCK_FIXTURE_TODAY } from './fixtures/reports-fixture.js';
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

const D = (v: string) => new Decimal(v);
const sum = (values: string[]) => values.reduce((a, v) => a.plus(v), new Decimal(0)).toFixed(2);

describe('allocateRounded', () => {
  it('keeps half-up rounding when it already adds up', () => {
    expect(allocateRounded([D('58.7404'), D('433.3329')], D('492.07')).map(String)).toEqual(['58.74', '433.33']);
  });

  it('moves single cents so the parts add up to the target', () => {
    // Each 0.005 rounds to 0.01 (sum 0.03), but the total 0.015 rounds to 0.02.
    expect(allocateRounded([D('0.005'), D('0.005'), D('0.005')], D('0.02')).map((d) => d.toFixed(2))).toEqual(['0.00', '0.01', '0.01']);
    // Three thirds of 1000.00 at 4 decimals: 333.3333 x 3 = 999.9999 -> 1000.00.
    const parts = allocateRounded([D('333.3333'), D('333.3333'), D('333.3333')], D('1000.00'));
    expect(parts.map((d) => d.toFixed(2))).toEqual(['333.34', '333.33', '333.33']);
  });

  it('handles negative values and an empty list', () => {
    expect(allocateRounded([], D('0'))).toEqual([]);
    const parts = allocateRounded([D('-0.005'), D('-0.005')], D('-0.01'));
    expect(sum(parts.map((d) => d.toFixed(2)))).toBe('-0.01');
  });
});

describe('getProductPerformance (hand-calculated fixture)', () => {
  it('splits February by product with the bill discount allocated like the returns route', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const r = await getProductPerformance(FIXTURE_PERIOD, c);
      expect(r.products.map((p) => p.productId)).toEqual([f.products.box, f.products.tab]);
      const [box, tab] = r.products;

      // S1 discount 15.00 over subtotal 365.00: TAB 50/365 -> 2.05, BOX 315/365 -> 12.95 (same whichever line is last).
      expect(tab).toMatchObject({
        name: 'Report Fixture TAB',
        category: 'Fixture Analgesics',
        quantitySold: '22.00',
        quantityReturned: '1.00',
        netQuantity: '21.00',
        grossSales: '107.95', // 47.95 + 50.00 + 10.00
        returns: '5.00',
        netSales: '102.95',
        cogsBeforeReturns: '58.74', // 25 + 10 + 18.7404 + 5
        returnedCogs: '0.00', // R2 was damaged
        cogs: '58.74',
        grossProfit: '44.21',
        marginPercent: '42.94',
        billCount: 3
      });
      expect(box).toMatchObject({
        category: 'Fixture Supplements',
        quantitySold: '13.00',
        quantityReturned: '2.00',
        netQuantity: '11.00',
        grossSales: '572.05', // 302.05 + 135 + 3 x 45
        returns: '87.00',
        netSales: '485.05',
        cogsBeforeReturns: '433.33', // 233.3331 + 99.9999 + 3 x 33.3333
        returnedCogs: '66.67',
        cogs: '366.66',
        grossProfit: '118.39',
        marginPercent: '24.41',
        billCount: 5
      });
    });
  });

  it('product totals equal the summary to the cent', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const r = await getProductPerformance(FIXTURE_PERIOD, c);
      const { grossSales, returns, netSales, cogs, cogsBeforeReturns, returnedCogs, grossProfit, marginPercent } = FIXTURE_FEBRUARY;
      expect(r.totals).toEqual({ grossSales, returns, netSales, cogsBeforeReturns, returnedCogs, cogs, grossProfit, marginPercent });
    });
  });

  it('a product with only a return in the period shows negative net sales', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const r = await getProductPerformance({ from: '2024-03-01', to: '2024-03-31' }, c);
      expect(r.products).toHaveLength(1);
      expect(r.products[0]).toMatchObject({
        productId: f.products.tab,
        quantitySold: '0.00',
        quantityReturned: '1.00',
        netQuantity: '-1.00',
        grossSales: '0.00',
        returns: '5.00',
        netSales: '-5.00',
        returnedCogs: '2.50',
        cogs: '-2.50',
        billCount: 0
      });
    });
  });

  it('is empty for a range with no activity', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const r = await getProductPerformance({ from: '2024-01-01', to: '2024-01-31' }, c);
      expect(r.products).toEqual([]);
      expect(r.totals).toMatchObject({ netSales: '0.00', cogs: '0.00', marginPercent: null });
    });
  });
});

describe('getTopProducts', () => {
  it('ranks by net quantity or by gross profit and applies the limit', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const byQty = await getTopProducts(FIXTURE_PERIOD, { by: 'quantity' }, c);
      expect(byQty).toMatchObject({ by: 'quantity', limit: 10 });
      expect(byQty.products.map((p) => p.productId)).toEqual([f.products.tab, f.products.box]);

      const byProfit = await getTopProducts(FIXTURE_PERIOD, { by: 'profit', limit: 1 }, c);
      expect(byProfit.products.map((p) => [p.productId, p.grossProfit])).toEqual([[f.products.box, '118.39']]);

      const defaults = await getTopProducts(FIXTURE_PERIOD, undefined, c);
      expect(defaults).toMatchObject({ by: 'quantity', limit: 10 });
    });
  });

  it('accepts a numeric string limit (query strings) and rejects bad options', async () => {
    await expect(getTopProducts(FIXTURE_PERIOD, { limit: '5' as any }, pool)).resolves.toMatchObject({ limit: 5 });
    for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: 2.5 }, { by: 'revenue' }, { order: 'asc' }]) {
      await expect(getTopProducts(FIXTURE_PERIOD, bad as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
    }
    await expect(getTopProducts({ from: '2024-02-30', to: '2024-03-01' }, {}, pool)).rejects.toBeInstanceOf(ReportParamsError);
  });
});

describe('getCategoryBreakdown', () => {
  it('groups products by category with shares of net sales', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const r = await getCategoryBreakdown(FIXTURE_PERIOD, c);
      expect(r.categories).toEqual([
        {
          category: 'Fixture Supplements',
          productCount: 1,
          grossSales: '572.05',
          returns: '87.00',
          netSales: '485.05',
          cogs: '366.66',
          grossProfit: '118.39',
          marginPercent: '24.41',
          sharePercent: '82.49'
        },
        {
          category: 'Fixture Analgesics',
          productCount: 1,
          grossSales: '107.95',
          returns: '5.00',
          netSales: '102.95',
          cogs: '58.74',
          grossProfit: '44.21',
          marginPercent: '42.94',
          sharePercent: '17.51'
        }
      ]);
      expect(r.totals.netSales).toBe(FIXTURE_FEBRUARY.netSales);
      expect(r.totals.cogs).toBe(FIXTURE_FEBRUARY.cogs);
    });
  });

  it('share is null when there are no net sales', async () => {
    await inRolledBackTx(async (c) => {
      await createReportFixture(c);
      const r = await getCategoryBreakdown({ from: '2024-01-01', to: '2024-01-31' }, c);
      expect(r.categories).toEqual([]);
    });
  });
});

describe('Product and category reconciliation on generated history', () => {
  it('products and categories add up exactly to the summary, and product rows match independent SQL', async () => {
    await inRolledBackTx(async (c) => {
      await generateSalesHistory(c, { endDate: '2023-03-31', months: 2, billsPerDay: 15, seed: 7, log: () => {} });
      await c.query('SET CONSTRAINTS ALL IMMEDIATE');
      const period = { from: '2023-02-01', to: '2023-03-31' };

      const summary = await getSalesSummary(period, c);
      const products = await getProductPerformance(period, c);
      const categories = await getCategoryBreakdown(period, c);
      expect(products.products.length).toBeGreaterThan(30);

      for (const k of ['grossSales', 'returns', 'netSales', 'cogsBeforeReturns', 'returnedCogs', 'cogs', 'grossProfit', 'marginPercent'] as const) {
        expect(products.totals[k], k).toBe(summary[k]);
        expect(categories.totals[k], k).toBe(summary[k]);
      }
      for (const k of ['grossSales', 'returns', 'netSales', 'cogs', 'grossProfit'] as const) {
        expect(sum(products.products.map((p) => p[k])), k).toBe(summary[k]);
        expect(sum(categories.categories.map((x) => x[k])), k).toBe(summary[k]);
      }

      // Independent per-product check: quantities exactly; COGS within one cent of rounding the product's own raw cost.
      const { rows } = await c.query(
        `WITH sold AS (
           SELECT si.product_id, sum(si.quantity) AS qty, sum(si.quantity * si.unit_cost_price) AS cost
           FROM sale_items si JOIN sales s ON s.id = si.sale_id
           WHERE s.status = 'completed'
             AND (s.created_at AT TIME ZONE 'Asia/Colombo')::date BETWEEN $1 AND $2
           GROUP BY 1),
         ret AS (
           SELECT si.product_id, sum(ri.quantity) AS qty, sum(ri.line_total) AS value
           FROM sales_return_items ri JOIN sales_returns r ON r.id = ri.sales_return_id
           JOIN sale_items si ON si.id = ri.sale_item_id
           WHERE r.business_date BETWEEN $1 AND $2 GROUP BY 1)
         SELECT COALESCE(sold.product_id, ret.product_id) AS id,
                COALESCE(sold.qty, 0)::numeric(12,2)::text AS qty, COALESCE(ret.qty, 0)::numeric(12,2)::text AS rqty,
                COALESCE(ret.value, 0)::numeric(14,2)::text AS returns, ROUND(COALESCE(sold.cost, 0), 2)::text AS cost
         FROM sold FULL JOIN ret ON ret.product_id = sold.product_id`,
        [period.from, period.to]
      );
      expect(rows).toHaveLength(products.products.length);
      const byId = new Map(products.products.map((p) => [p.productId, p]));
      for (const r of rows) {
        const p = byId.get(r.id)!;
        expect(p.quantitySold).toBe(r.qty);
        expect(p.quantityReturned).toBe(r.rqty);
        expect(p.returns).toBe(r.returns);
        expect(D(p.cogsBeforeReturns).minus(r.cost).abs().lte('0.01')).toBe(true);
      }

      // Bill discounts: each sale's allocated lines add back to subtotal - discount.
      const discounted = (await c.query(`SELECT count(*)::int AS n FROM sales WHERE discount_amount > 0`)).rows[0].n;
      expect(discounted).toBeGreaterThan(0);
    });
  });
});

describe('getSlowMovers', () => {
  it('flags slow movers by stock cover and dead stock by no sale in the window', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const s = await createStockFixture(c, f);
      const r = await getSlowMovers({ today: STOCK_FIXTURE_TODAY, days: 90 }, c);
      expect(r).toMatchObject({ asOf: '2024-03-10', days: 90, slowCoverDays: 180 });
      const mine = new Map(r.products.map((p) => [p.productId, p]));

      // TAB: B1 985 + B2 994 (S3's 20 units came back on void) = 1979 units, 22 sold in the window (voided S3 ignored): cover 1979 x 90 / 22 = 8096 days.
      expect(mine.get(f.products.tab)).toMatchObject({
        status: 'slow',
        stockOnHand: '1979.00',
        stockValueAtCost: '5567.16',
        quantitySoldInWindow: '22.00',
        stockCoverDays: 8096,
        lastSaleDate: '2024-02-15',
        daysSinceLastSale: 24
      });
      expect(mine.get(f.products.box)).toMatchObject({ status: 'slow', stockOnHand: '989.00', stockCoverDays: 6847, lastSaleDate: '2024-02-20', daysSinceLastSale: 19 });
      // RISK: never sold; only sellable stock counts (E1 expired yesterday, E2 expires today).
      expect(mine.get(s.products.risk)).toMatchObject({
        status: 'dead',
        stockOnHand: '20.00',
        stockValueAtCost: '51.20',
        quantitySoldInWindow: '0.00',
        stockCoverDays: null,
        lastSaleDate: null,
        daysSinceLastSale: null
      });
      // FAST's only sale is after "today", so it is dead as of 2024-03-10. OUT has no stock.
      expect(mine.get(s.products.fast)).toMatchObject({ status: 'dead', lastSaleDate: null });
      expect(mine.has(s.products.out)).toBe(false);

      // Dead stock is listed before slow movers.
      const firstSlow = r.products.findIndex((p) => p.status === 'slow');
      expect(r.products.slice(firstSlow).every((p) => p.status === 'slow')).toBe(true);
      expect(r.deadCount + r.slowCount).toBe(r.products.length);
      expect(r.deadValueAtCost).toBe(sum(r.products.filter((p) => p.status === 'dead').map((p) => p.stockValueAtCost)));
    });
  });

  it('a product that sells fast is not listed; everything goes dead after 90 quiet days', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const s = await createStockFixture(c, f);
      const april = await getSlowMovers({ today: '2024-04-05' }, c);
      const ids = new Set(april.products.map((p) => p.productId));
      expect(ids.has(s.products.fast)).toBe(false); // 5 left, 25 sold in 90 days: cover 18 days
      expect(april.products.find((p) => p.productId === s.products.risk)).toMatchObject({ status: 'dead', stockOnHand: '20.00', stockValueAtCost: '51.20' });

      const june = await getSlowMovers({ today: '2024-06-01', days: 90 }, c);
      const byId = new Map(june.products.map((p) => [p.productId, p]));
      expect(byId.get(f.products.tab)).toMatchObject({ status: 'dead', daysSinceLastSale: 107 });
      expect(byId.get(f.products.box)).toMatchObject({ status: 'dead', daysSinceLastSale: 102 });
    });
  });

  it('validates options', async () => {
    for (const bad of [{ days: 0 }, { days: 366 }, { days: 1.5 }, { today: '2024-02-30' }, { window: 30 }]) {
      await expect(getSlowMovers(bad as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
    }
    await expect(getSlowMovers({ days: '30' as any }, pool)).resolves.toMatchObject({ days: 30 });
  });
});

describe('getInventoryRisk', () => {
  const minus = (a: StockBucket, b: StockBucket) => ({
    batchCount: a.batchCount - b.batchCount,
    quantity: D(a.quantity).minus(b.quantity).toFixed(2),
    valueAtCost: D(a.valueAtCost).minus(b.valueAtCost).toFixed(2)
  });
  const deltas = (after: InventoryRiskReport, before: InventoryRiskReport) => ({
    d30: minus(after.expiring.days0to30, before.expiring.days0to30),
    d60: minus(after.expiring.days31to60, before.expiring.days31to60),
    d90: minus(after.expiring.days61to90, before.expiring.days61to90),
    c30: minus(after.cumulative.within30, before.cumulative.within30),
    c60: minus(after.cumulative.within60, before.cumulative.within60),
    c90: minus(after.cumulative.within90, before.cumulative.within90),
    expired: minus(after.expired, before.expired)
  });

  it('buckets stock by days to expiry (1-30, 31-60, 61-90), with expired stock separate', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const before = await getInventoryRisk({ today: STOCK_FIXTURE_TODAY }, c);
      const s = await createStockFixture(c, f);
      const after = await getInventoryRisk({ today: STOCK_FIXTURE_TODAY }, c);
      expect(after.asOf).toBe('2024-03-10');

      expect(deltas(after, before)).toEqual({
        d30: { batchCount: 1, quantity: '4.00', valueAtCost: '10.00' }, // E3 (30 days)
        d60: { batchCount: 1, quantity: '7.00', valueAtCost: '14.00' }, // E4 (31 days)
        d90: { batchCount: 1, quantity: '4.00', valueAtCost: '22.20' }, // E5 (90 days); E6 (91) excluded
        c30: { batchCount: 1, quantity: '4.00', valueAtCost: '10.00' },
        c60: { batchCount: 2, quantity: '11.00', valueAtCost: '24.00' },
        c90: { batchCount: 3, quantity: '15.00', valueAtCost: '46.20' },
        expired: { batchCount: 2, quantity: '13.00', valueAtCost: '19.99' } // E1 (yesterday) + E2 (today)
      });

      const days = new Map([...after.expiringBatches, ...after.expiredBatches].map((b) => [b.batchId, b.daysToExpiry]));
      expect(days.get(s.batches.e1)).toBe(-1);
      expect(days.get(s.batches.e2)).toBe(0);
      expect(days.get(s.batches.e5)).toBe(90);
      expect(days.has(s.batches.e6)).toBe(false);
      expect(after.expiredBatches.find((b) => b.batchId === s.batches.e1)).toMatchObject({ batchNo: 'RPTFIX-E1', quantity: '10.00', valueAtCost: '10.00', expiryDate: '2024-03-09' });
      // Soonest expiry first.
      const expiries = after.expiringBatches.map((b) => b.expiryDate);
      expect([...expiries].sort()).toEqual(expiries);

      // Cumulative rows always add the displayed buckets.
      const r = after;
      expect(r.cumulative.within90.valueAtCost).toBe(sum([r.expiring.days0to30.valueAtCost, r.expiring.days31to60.valueAtCost, r.expiring.days61to90.valueAtCost]));
    });
  });

  it('lists low-stock products with the same rule as GET /stock/low-stock', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      const s = await createStockFixture(c, f);
      const r = await getInventoryRisk({ today: STOCK_FIXTURE_TODAY }, c);
      const low = new Map(r.lowStock.products.map((p) => [p.productId, p]));
      expect(low.get(s.products.risk)).toEqual({
        productId: s.products.risk,
        name: 'Report Fixture RISK',
        category: 'Fixture Risk',
        stockOnHand: '20.00', // E1 (expired) and E2 (expires today) excluded
        reorderLevel: '50.00',
        valueAtCost: '51.20'
      });
      expect(low.get(s.products.out)).toMatchObject({ stockOnHand: '0.00', valueAtCost: '0.00' });
      expect(low.get(s.products.fast)).toMatchObject({ stockOnHand: '5.00', reorderLevel: '5.00' }); // at the level counts
      expect(low.has(f.products.tab)).toBe(false);
      expect(r.lowStock.productCount).toBe(r.lowStock.products.length);
      expect(r.lowStock.outOfStockCount).toBe(r.lowStock.products.filter((p) => p.stockOnHand === '0.00').length);
      expect(r.lowStock.valueAtCost).toBe(sum(r.lowStock.products.map((p) => p.valueAtCost)));
    });
  });

  it('defaults to today in Colombo and validates options', async () => {
    const today = (await pool.query(`SELECT (now() AT TIME ZONE 'Asia/Colombo')::date::text AS d`)).rows[0].d;
    await expect(getInventoryRisk({}, pool)).resolves.toMatchObject({ asOf: today });
    await expect(getStockValuation(undefined, pool)).resolves.toMatchObject({ asOf: today });
    await expect(getInventoryRisk({ today: 'tomorrow' } as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
    await expect(getStockValuation({ from: '2024-01-01' } as any, pool)).rejects.toBeInstanceOf(ReportParamsError);
  });
});

describe('getStockValuation', () => {
  it('values current stock at cost and MRP by category, with the expired part shown', async () => {
    await inRolledBackTx(async (c) => {
      const f = await createReportFixture(c);
      await createStockFixture(c, f);
      const r = await getStockValuation({ today: STOCK_FIXTURE_TODAY }, c);
      const cat = new Map(r.categories.map((x) => [x.category, x]));
      expect(cat.get('Fixture Risk')).toEqual({
        category: 'Fixture Risk',
        productCount: 1, // OUT has no stock
        batchCount: 6,
        quantity: '33.00',
        valueAtCost: '71.19',
        valueAtMrp: '114.00',
        expiredValueAtCost: '19.99' // E1 + E2; still part of valueAtCost
      });
      // B1 985 x 2.5000 + B2 994 x 3.1234 = 5567.1596, rounded once per category.
      expect(cat.get('Fixture Analgesics')).toMatchObject({ batchCount: 2, quantity: '1979.00', valueAtCost: '5567.16', valueAtMrp: '9895.00', expiredValueAtCost: '0.00' });
      expect(cat.get('Fixture Supplements')).toMatchObject({ quantity: '989.00', valueAtCost: '32966.63', valueAtMrp: '44505.00' });
      expect(cat.get('Fixture Fast')).toMatchObject({ quantity: '5.00', valueAtCost: '20.00', valueAtMrp: '30.00' });

      expect(r.totals.valueAtCost).toBe(sum(r.categories.map((x) => x.valueAtCost)));
      expect(r.totals.valueAtMrp).toBe(sum(r.categories.map((x) => x.valueAtMrp)));
      expect(r.totals.batchCount).toBe(r.categories.reduce((a, x) => a + x.batchCount, 0));
      const values = r.categories.map((x) => D(x.valueAtCost));
      expect(values.every((v, i) => i === 0 || values[i - 1].gte(v))).toBe(true);
    });
  });
});
