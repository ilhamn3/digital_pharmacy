/**
 * Tests for db/seeds/sales-history.ts (dev-only sales history generator).
 *
 * Every test runs the generator inside a transaction that is rolled back, so the
 * shared pharmacy_test database is left untouched. `SET CONSTRAINTS ALL IMMEDIATE`
 * fires the deferred sales integrity triggers before the rollback, so they are
 * exercised exactly as they would be at COMMIT.
 *
 * The checks below are independent SQL, not the generator's own counters.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool, PoolClient } from 'pg';
import { spawnSync } from 'child_process';
import path from 'path';
import {
  generateSalesHistory,
  assertDevSeedAllowed,
  allowedSeedDatabases,
  DEFAULT_ALLOWED_DATABASES,
  SALES_HISTORY_MARKER_KEY,
  SalesHistoryOptions,
  SalesHistoryResult
} from '../../../db/seeds/sales-history';

const connectionString = process.env.DATABASE_URL!;

// A fixed window in the past, well away from rows other suites create "today".
// Two months so supplier payments (30-day terms) occur.
const OPTIONS: SalesHistoryOptions = { endDate: '2025-03-31', months: 2, billsPerDay: 15, seed: 7, log: () => {} };
const FROM = '2025-02-01';
const TO = '2025-03-31';

async function inRolledBackTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    return await fn(client);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

/** Generates, then forces deferred integrity triggers to run. */
async function generate(client: PoolClient, options: SalesHistoryOptions = OPTIONS): Promise<SalesHistoryResult> {
  const result = await generateSalesHistory(client, options);
  await client.query('SET CONSTRAINTS ALL IMMEDIATE');
  return result;
}

const rangeSales = `s.created_at >= ('${FROM}'::date)::timestamp AT TIME ZONE 'Asia/Colombo'
                AND s.created_at <  ('${TO}'::date + 1)::timestamp AT TIME ZONE 'Asia/Colombo'`;

describe('Sales history seed generator (dev only)', () => {
  let pool: Pool;

  const savedEnv = { ALLOW_DEV_SEED: process.env.ALLOW_DEV_SEED, DEV_SEED_ALLOWED_DATABASES: process.env.DEV_SEED_ALLOWED_DATABASES };

  beforeAll(() => {
    pool = new Pool({ connectionString });
    process.env.ALLOW_DEV_SEED = 'yes';
    delete process.env.DEV_SEED_ALLOWED_DATABASES;
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await pool.end();
  });

  it('generates two months of history that pass every database trigger and integrity rule', async () => {
    await inRolledBackTx(pool, async (c) => {
      const result = await generate(c);
      expect(result.skipped).toBe(false);
      expect(result.from).toBe(FROM);
      expect(result.to).toBe(TO);

      // Counts recorded by the generator agree with the database
      const db = (
        await c.query(`
          SELECT count(*)::int AS sales,
                 count(*) FILTER (WHERE status = 'voided')::int AS voided,
                 count(*) FILTER (WHERE payment_status = 'credit')::int AS credit,
                 count(*) FILTER (WHERE payment_status = 'partial')::int AS partial,
                 count(*) FILTER (WHERE has_rx_items)::int AS rx,
                 count(*) FILTER (WHERE discount_amount > 0)::int AS bill_discounted,
                 (SELECT count(*)::int FROM sale_items si WHERE si.sale_id IN (SELECT id FROM sales s WHERE ${rangeSales})) AS lines,
                 (SELECT count(*)::int FROM sales_returns r WHERE r.original_sale_id IN (SELECT id FROM sales s WHERE ${rangeSales})) AS returns
          FROM sales s WHERE ${rangeSales}`)
      ).rows[0];
      expect(db.sales).toBe(result.counts!.sales);
      expect(db.lines).toBe(result.counts!.saleItems);
      expect(db.voided).toBe(result.counts!.voidedSales);
      expect(db.returns).toBe(result.counts!.salesReturns);

      // The scenarios reports need are all present
      expect(db.sales).toBeGreaterThan(500);
      expect(db.voided).toBeGreaterThan(0);
      expect(db.credit).toBeGreaterThan(0);
      expect(db.partial).toBeGreaterThan(0);
      expect(db.rx).toBeGreaterThan(0);
      expect(db.bill_discounted).toBeGreaterThan(0);
      expect(db.returns).toBeGreaterThan(0);
      expect(result.counts!.customerPayments).toBeGreaterThan(0);
      expect(result.counts!.supplierPayments).toBeGreaterThan(0);

      // Marker written in the same transaction
      const marker = await c.query(`SELECT value FROM settings WHERE key = $1`, [SALES_HISTORY_MARKER_KEY]);
      expect(marker.rows[0].value).toMatchObject({ from: FROM, to: TO, seed: 7 });
    });
  });

  it('keeps stock, cost snapshots, ledgers and bill numbers consistent', async () => {
    await inRolledBackTx(pool, async (c) => {
      await generate(c);

      const stock = (
        await c.query(`
          SELECT count(*) FILTER (WHERE b.current_quantity <> COALESCE(m.total, 0))::int AS mismatched,
                 count(*) FILTER (WHERE b.current_quantity < 0)::int AS negative
          FROM batches b
          LEFT JOIN (SELECT batch_id, sum(qty_change) AS total FROM stock_movements GROUP BY batch_id) m ON m.batch_id = b.id`)
      ).rows[0];
      expect(stock).toEqual({ mismatched: 0, negative: 0 });

      const lines = (
        await c.query(`
          SELECT count(*) FILTER (WHERE b.expiry_date < (s.created_at AT TIME ZONE 'Asia/Colombo')::date)::int AS expired_sold,
                 count(*) FILTER (WHERE b.created_at > s.created_at)::int AS sold_before_received,
                 count(*) FILTER (WHERE si.unit_cost_price <> b.cost_price)::int AS cost_snapshot_mismatch,
                 count(*) FILTER (WHERE si.unit_selling_price <> b.mrp)::int AS price_mismatch
          FROM sale_items si JOIN sales s ON s.id = si.sale_id JOIN batches b ON b.id = si.batch_id
          WHERE ${rangeSales}`)
      ).rows[0];
      expect(lines).toEqual({ expired_sold: 0, sold_before_received: 0, cost_snapshot_mismatch: 0, price_mismatch: 0 });

      // Scoped to the customers and suppliers the generator uses; other suites leave their own fixtures here.
      const ledgers = (
        await c.query(`
          WITH seed_customers AS (SELECT * FROM customers WHERE phone LIKE '+94 70 555 1%'),
               seed_suppliers AS (SELECT * FROM suppliers WHERE id IN
                 (SELECT supplier_id FROM purchases WHERE notes = 'Generated sales history (dev seed)'))
          SELECT (SELECT count(*)::int FROM seed_customers) AS customer_count,
                 (SELECT count(*)::int FROM seed_suppliers) AS supplier_count,
                 (SELECT count(*)::int FROM seed_customers c
                   WHERE c.credit_balance <> COALESCE((SELECT sum(amount) FROM customer_ledger l WHERE l.customer_id = c.id), 0)) AS customers,
                 (SELECT count(*)::int FROM seed_suppliers s
                   WHERE s.outstanding_balance <> COALESCE((SELECT sum(amount) FROM supplier_ledger l WHERE l.supplier_id = s.id), 0)) AS suppliers,
                 (SELECT count(*)::int FROM seed_customers WHERE credit_balance < 0) AS negative`)
      ).rows[0];
      expect(ledgers).toEqual({ customer_count: 24, supplier_count: 4, customers: 0, suppliers: 0, negative: 0 });

      // Bill numbers carry the Colombo date and are gap-free per day
      const bills = (
        await c.query(`
          SELECT count(*) FILTER (WHERE substr(bill_no, 5, 8) <> to_char(created_at AT TIME ZONE 'Asia/Colombo', 'YYYYMMDD'))::int AS wrong_date,
                 count(*) FILTER (WHERE right(bill_no, 4)::int <> rn)::int AS gaps
          FROM (SELECT bill_no, created_at, row_number() OVER (PARTITION BY substr(bill_no, 5, 8) ORDER BY bill_no) AS rn
                FROM sales s WHERE ${rangeSales}) x`)
      ).rows[0];
      expect(bills).toEqual({ wrong_date: 0, gaps: 0 });

      // Credit sales are matched by credit_sale ledger entries; voided credit is reversed
      const credit = (
        await c.query(`
          SELECT (SELECT COALESCE(sum(balance_due), 0) FROM sales s WHERE ${rangeSales} AND balance_due > 0)::text AS sold_on_credit,
                 (SELECT COALESCE(sum(amount), 0) FROM customer_ledger WHERE entry_type = 'credit_sale'
                    AND ref_id IN (SELECT id FROM sales s WHERE ${rangeSales}))::text AS ledger_credit,
                 (SELECT COALESCE(sum(balance_due), 0) FROM sales s WHERE ${rangeSales} AND status = 'voided')::text AS voided_credit,
                 (SELECT COALESCE(-sum(amount), 0) FROM customer_ledger WHERE ref_type = 'sale_void'
                    AND ref_id IN (SELECT id FROM sales s WHERE ${rangeSales}))::text AS ledger_void`)
      ).rows[0];
      expect(credit.ledger_credit).toBe(credit.sold_on_credit);
      expect(credit.ledger_void).toBe(credit.voided_credit);
    });
  });

  it('allocates stock FEFO: no line skips an earlier-expiring sellable batch that had stock', async () => {
    await inRolledBackTx(pool, async (c) => {
      await generate(c);
      const res = await c.query(`
        WITH x AS (
          SELECT si.sale_id, si.product_id, si.batch_id, s.created_at AS t,
                 (s.created_at AT TIME ZONE 'Asia/Colombo')::date AS d, b.expiry_date AS e
          FROM sale_items si JOIN sales s ON s.id = si.sale_id JOIN batches b ON b.id = si.batch_id
          WHERE ${rangeSales})
        SELECT count(*)::int AS violations
        FROM x JOIN batches o ON o.product_id = x.product_id AND o.id <> x.batch_id
          AND o.created_at <= x.t AND o.expiry_date >= x.d
          AND (o.expiry_date < x.e OR (o.expiry_date = x.e AND o.id < x.batch_id))
        WHERE NOT EXISTS (SELECT 1 FROM sale_items s2 WHERE s2.sale_id = x.sale_id AND s2.batch_id = o.id)
          AND (SELECT COALESCE(sum(qty_change), 0) FROM stock_movements m WHERE m.batch_id = o.id AND m.created_at < x.t) > 0`);
      expect(res.rows[0].violations).toBe(0);
    });
  });

  it('puts sales after Colombo midnight on the Colombo date, not the earlier UTC date', async () => {
    await inRolledBackTx(pool, async (c) => {
      await generate(c);
      const res = await c.query(`
        SELECT bill_no,
               (created_at AT TIME ZONE 'UTC')::date::text AS utc_date,
               (created_at AT TIME ZONE 'Asia/Colombo')::date::text AS colombo_date
        FROM sales s
        WHERE ${rangeSales} AND extract(hour FROM created_at AT TIME ZONE 'Asia/Colombo') = 0
        ORDER BY created_at LIMIT 5`);
      expect(res.rows.length).toBeGreaterThan(0);
      for (const row of res.rows) {
        expect(row.utc_date < row.colombo_date).toBe(true);
        expect(row.bill_no.slice(4, 12)).toBe(row.colombo_date.replace(/-/g, ''));
      }
    });
  });

  it('includes the 1000.00 box of 30 units, so 7 units cost 233.33', async () => {
    await inRolledBackTx(pool, async (c) => {
      await generate(c);
      const res = await c.query(`
        SELECT b.cost_price::text AS unit_cost, ROUND(7 * b.cost_price, 2)::text AS cogs_7,
               pi.pack_cost::text AS pack_cost, pi.pack_size_snapshot AS pack_size
        FROM products p JOIN batches b ON b.product_id = p.id JOIN purchase_items pi ON pi.batch_id = b.id
        WHERE p.barcode = '4799900000264' LIMIT 1`);
      expect(res.rows[0]).toEqual({ unit_cost: '33.3333', cogs_7: '233.33', pack_cost: '1000.00', pack_size: 30 });
    });
  });

  it('is idempotent: a second run in the same database does nothing', async () => {
    await inRolledBackTx(pool, async (c) => {
      const first = await generate(c);
      const before = (await c.query(`SELECT count(*)::int AS n FROM sales`)).rows[0].n;
      const second = await generateSalesHistory(c, OPTIONS);
      const after = (await c.query(`SELECT count(*)::int AS n FROM sales`)).rows[0].n;
      expect(first.skipped).toBe(false);
      expect(second.skipped).toBe(true);
      expect(second.reason).toContain('already generated');
      expect(after).toBe(before);
    });
  });

  it('refuses to mix with existing sales in the target range', async () => {
    await inRolledBackTx(pool, async (c) => {
      await generate(c);
      // Hide the marker so only the overlap check can stop the second run
      await c.query(`UPDATE settings SET key = key || '_hidden' WHERE key = $1`, [SALES_HISTORY_MARKER_KEY]);
      await expect(generateSalesHistory(c, OPTIONS)).rejects.toThrow(/sales already exist/);
    });
  });

  it('is deterministic for the same seed and window', async () => {
    const fingerprint = (c: PoolClient) =>
      c
        .query(`
          SELECT md5(string_agg(s.bill_no || ':' || s.total_amount || ':' || s.status || ':' || s.payment_status, ',' ORDER BY s.bill_no)) AS sales,
                 md5((SELECT string_agg(si.id::text || ':' || si.quantity || ':' || si.unit_cost_price, ',' ORDER BY si.id)
                      FROM sale_items si WHERE si.sale_id IN (SELECT id FROM sales s WHERE ${rangeSales}))) AS items
          FROM sales s WHERE ${rangeSales}`)
        .then((r) => r.rows[0]);
    const a = await inRolledBackTx(pool, async (c) => {
      await generate(c);
      return fingerprint(c);
    });
    const b = await inRolledBackTx(pool, async (c) => {
      await generate(c);
      return fingerprint(c);
    });
    expect(a.sales).toBeTruthy();
    expect(b).toEqual(a);
  });

  it('rejects invalid options and an end date that is not in the past', async () => {
    await inRolledBackTx(pool, async (c) => {
      await expect(generateSalesHistory(c, { ...OPTIONS, endDate: '2025-02-30x' })).rejects.toThrow(/Invalid endDate/);
      await expect(generateSalesHistory(c, { ...OPTIONS, months: 0 })).rejects.toThrow(/months/);
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(new Date());
      await expect(generateSalesHistory(c, { ...OPTIONS, endDate: today })).rejects.toThrow(/must be before today/);
    });
  });

  it('refuses to run without the ALLOW_DEV_SEED=yes confirmation, and writes nothing', async () => {
    await inRolledBackTx(pool, async (c) => {
      const before = (await c.query(`SELECT count(*)::int AS n FROM sales`)).rows[0].n;
      for (const value of [undefined, '', 'true', 'YES']) {
        await expect(assertDevSeedAllowed(c, { ...process.env, ALLOW_DEV_SEED: value })).rejects.toThrow(/ALLOW_DEV_SEED=yes/);
      }
      process.env.ALLOW_DEV_SEED = 'no';
      try {
        await expect(generateSalesHistory(c, OPTIONS)).rejects.toThrow(/ALLOW_DEV_SEED=yes/);
      } finally {
        process.env.ALLOW_DEV_SEED = 'yes';
      }
      expect((await c.query(`SELECT count(*)::int AS n FROM sales`)).rows[0].n).toBe(before);
    });
  });

  it('refuses to run on a database that is not on the allow-list', async () => {
    expect(allowedSeedDatabases({})).toEqual(DEFAULT_ALLOWED_DATABASES);
    expect(allowedSeedDatabases({ DEV_SEED_ALLOWED_DATABASES: ' a_dev , b_test ' })).toEqual(['a_dev', 'b_test']);
    await inRolledBackTx(pool, async (c) => {
      expect(await assertDevSeedAllowed(c, { ALLOW_DEV_SEED: 'yes' })).toBe('pharmacy_test');
      await expect(
        assertDevSeedAllowed(c, { ALLOW_DEV_SEED: 'yes', DEV_SEED_ALLOWED_DATABASES: 'pharmacy_dev' })
      ).rejects.toThrow(/database 'pharmacy_test': not in the allow-list/);
      await expect(assertDevSeedAllowed(c, { ALLOW_DEV_SEED: 'yes', NODE_ENV: 'production' })).rejects.toThrow(/production/);
      process.env.DEV_SEED_ALLOWED_DATABASES = 'pharmacy_live';
      try {
        await expect(generateSalesHistory(c, OPTIONS)).rejects.toThrow(/not in the allow-list/);
      } finally {
        delete process.env.DEV_SEED_ALLOWED_DATABASES;
      }
    });
  });

  it('refuses to run when NODE_ENV=production', () => {
    const script = path.resolve(__dirname, '../../../db/seeds/sales-history.ts');
    const run = spawnSync(process.execPath, ['--import', 'tsx', script], {
      env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none' },
      encoding: 'utf8',
      timeout: 60000
    });
    expect(run.status).toBe(1);
    expect(run.stderr + run.stdout).toMatch(/Refusing to run the sales history generator in production/);
  });
});
