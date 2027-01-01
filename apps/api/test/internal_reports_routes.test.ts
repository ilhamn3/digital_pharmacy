/**
 * Internal report route for the Phase 3 agent: GET /api/internal/reports/monthly
 * Token auth (401 / 503), internal-network check (403), user JWT rejected, Zod month validation,
 * figures equal the Phase 2 services, no customer or supplier names or phones, audit entry,
 * rate limiting.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import { app } from '../src/index.js';
import { pool } from '../src/db/pool.js';
import { isInternalAddress } from '../src/middleware/internal-auth.js';
import { buildMonthlyReport, MONTHLY_TOP_PRODUCTS_LIMIT } from '../src/routes/internal-report.routes.js';
import {
  getCategoryBreakdown,
  getCreditOutstanding,
  getInventoryRisk,
  getMonthComparison,
  getSlowMovers,
  getSupplierDues,
  getTopProducts
} from '../src/services/reports/index.js';
import { createLedgerFixture, createReportFixture, FIXTURE_FEBRUARY } from './fixtures/reports-fixture.js';

const TOKEN = `agent-test-${crypto.randomBytes(24).toString('hex')}`;
const CUSTOMER_NAME = 'Internal Route Secret Customer';
const CUSTOMER_PHONE = `+94 77 ${String(Date.now()).slice(-7)}`;

/** Keys that would mean per-customer, per-supplier or prescription data leaked into the response. */
const FORBIDDEN_KEYS = new Set([
  'customers', 'customerId', 'customerName', 'suppliers', 'supplierId', 'supplierName', 'phone',
  'patientName', 'doctorName', 'expiringBatches', 'expiredBatches', 'products'
]);

function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((v) => keysOf(v, out));
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      keysOf(v, out);
    }
  }
  return out;
}

const omitCogsSplit = ({ cogsBeforeReturns, returnedCogs, ...rest }: any) => rest;

describe('Internal report route /api/internal/reports/monthly', () => {
  let server: http.Server;
  let baseUrl: string;
  let ownerJwt: string;
  const savedToken = process.env.AGENT_SERVICE_TOKEN;
  const savedAllowPublic = process.env.INTERNAL_API_ALLOW_PUBLIC;

  const get = (qs = 'month=2025-03', headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` }) =>
    fetch(`${baseUrl}/api/internal/reports/monthly${qs ? `?${qs}` : ''}`, { headers });

  beforeAll(async () => {
    process.env.AGENT_SERVICE_TOKEN = TOKEN;
    delete process.env.INTERNAL_API_ALLOW_PUBLIC;
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://localhost:${(server.address() as any).port}`;
        resolve();
      });
    });
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'password123' })
    });
    expect(res.status).toBe(200);
    ownerJwt = ((await res.json()) as any).accessToken;

    // A committed customer with an outstanding balance, so credit-outstanding has a named row to leak.
    const ownerId = (await pool.query(`SELECT id FROM users WHERE username = 'admin'`)).rows[0].id;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const customer = (
        await c.query(`INSERT INTO customers (name, phone, credit_limit) VALUES ($1, $2, 10000) RETURNING id`, [CUSTOMER_NAME, CUSTOMER_PHONE])
      ).rows[0].id;
      await c.query(
        `INSERT INTO customer_ledger (customer_id, entry_type, amount, balance_after, ref_type, ref_id, created_by)
         VALUES ($1, 'credit_sale', 123.45, 123.45, 'sale', gen_random_uuid(), $2)`,
        [customer, ownerId]
      );
      await c.query('COMMIT');
    } catch (e) {
      await c.query('ROLLBACK');
      throw e;
    } finally {
      c.release();
    }
  });

  afterAll(async () => {
    if (savedToken === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = savedToken;
    if (savedAllowPublic === undefined) delete process.env.INTERNAL_API_ALLOW_PUBLIC;
    else process.env.INTERNAL_API_ALLOW_PUBLIC = savedAllowPublic;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  describe('authentication', () => {
    it('rejects a missing, malformed or wrong token with 401', async () => {
      expect((await get('month=2025-03', {})).status).toBe(401);
      expect((await get('month=2025-03', { Authorization: TOKEN })).status).toBe(401);
      expect((await get('month=2025-03', { Authorization: `Basic ${TOKEN}` })).status).toBe(401);
      expect((await get('month=2025-03', { Authorization: `Bearer ${TOKEN}x` })).status).toBe(401);
      expect((await get('month=2025-03', { Authorization: `Bearer ${TOKEN.slice(0, -1)}` })).status).toBe(401);
      expect((await get('month=2025-03', { Authorization: `Bearer ${TOKEN} extra` })).status).toBe(401);
      const body = (await (await get('month=2025-03', { Authorization: 'Bearer wrong' })).json()) as any;
      expect(body.error).toBe('UNAUTHORIZED');
      expect(JSON.stringify(body)).not.toContain(TOKEN);
    });

    it('rejects a valid user JWT on its own', async () => {
      const res = await get('month=2025-03', { Authorization: `Bearer ${ownerJwt}` });
      expect(res.status).toBe(401);
      // The same JWT still works on the user routes, so the rejection is about the route, not the token.
      const user = await fetch(`${baseUrl}/api/v1/reports/compare?month=2025-03`, { headers: { Authorization: `Bearer ${ownerJwt}` } });
      expect(user.status).toBe(200);
    });

    it('refuses every request when AGENT_SERVICE_TOKEN is unset, empty or too short', async () => {
      try {
        for (const value of [undefined, '', '   ', 'short-token']) {
          if (value === undefined) delete process.env.AGENT_SERVICE_TOKEN;
          else process.env.AGENT_SERVICE_TOKEN = value;
          for (const auth of ['', 'Bearer ', `Bearer ${value ?? ''}`, `Bearer ${TOKEN}`]) {
            const res = await get('month=2025-03', auth ? { Authorization: auth } : {});
            expect(res.status, `token=${JSON.stringify(value)} auth=${JSON.stringify(auth)}`).toBe(503);
            expect(((await res.json()) as any).error).toBe('INTERNAL_API_DISABLED');
          }
        }
      } finally {
        process.env.AGENT_SERVICE_TOKEN = TOKEN;
      }
      expect((await get()).status).toBe(200);
    });

    it('is not reachable under /api/v1', async () => {
      const res = await fetch(`${baseUrl}/api/v1/internal/reports/monthly?month=2025-03`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(res.status).toBe(404);
    });
  });

  describe('internal network', () => {
    it('classifies loopback and private ranges as internal', () => {
      for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.18.0.4', '::ffff:172.18.0.4', '192.168.1.10', 'fd00::1', 'fe80::1']) {
        expect(isInternalAddress(ip), ip).toBe(true);
      }
      for (const ip of ['8.8.8.8', '172.32.0.1', '192.169.0.1', '11.0.0.1', '::ffff:8.8.8.8', '2001:4860:4860::8888', '', undefined, 'not-an-ip']) {
        expect(isInternalAddress(ip as any), String(ip)).toBe(false);
      }
    });

    it('rejects a public caller with 403 even with the right token, unless INTERNAL_API_ALLOW_PUBLIC=true', async () => {
      const saved = app.get('trust proxy');
      app.set('trust proxy', true); // as with TRUST_PROXY=true behind a reverse proxy
      try {
        const publicCaller = { Authorization: `Bearer ${TOKEN}`, 'X-Forwarded-For': '8.8.8.8' };
        const res = await get('month=2025-03', publicCaller);
        expect(res.status).toBe(403);
        expect(((await res.json()) as any).error).toBe('FORBIDDEN');

        expect((await get('month=2025-03', { ...publicCaller, 'X-Forwarded-For': '172.18.0.5' })).status).toBe(200);

        process.env.INTERNAL_API_ALLOW_PUBLIC = 'true';
        expect((await get('month=2025-03', publicCaller)).status).toBe(200);
        // The token is still required when the network check is off.
        expect((await get('month=2025-03', { 'X-Forwarded-For': '8.8.8.8' })).status).toBe(401);
      } finally {
        delete process.env.INTERNAL_API_ALLOW_PUBLIC;
        app.set('trust proxy', saved);
      }
    });
  });

  describe('parameters', () => {
    it('rejects a bad month with 400', async () => {
      for (const qs of ['month=2025-13', 'month=2025-3', 'month=2025-00', 'month=abc', 'month=1999-12', 'month=2025-03-01', 'month=2025-03&month=2025-04', 'months=2025-03']) {
        const res = await get(qs);
        expect(res.status, qs).toBe(400);
        expect(((await res.json()) as any).error).toBe('VALIDATION_ERROR');
      }
    });

    it('defaults to the last full Colombo month', async () => {
      const expected = (
        await pool.query(`SELECT to_char(date_trunc('month', now() AT TIME ZONE 'Asia/Colombo') - interval '1 month', 'YYYY-MM') AS m`)
      ).rows[0].m;
      const res = await get('');
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.month).toBe(expected);
      expect(body.isCurrentMonth).toBe(false);
    });
  });

  describe('response', () => {
    it('equals the Phase 2 service output', async () => {
      const res = await get('month=2025-03');
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as any;

      const period = { from: '2025-03-01', to: '2025-03-31' };
      const cmp = await getMonthComparison('2025-03');
      const byQty = await getTopProducts(period, { by: 'quantity', limit: MONTHLY_TOP_PRODUCTS_LIMIT });
      const byProfit = await getTopProducts(period, { by: 'profit', limit: MONTHLY_TOP_PRODUCTS_LIMIT });
      const cats = await getCategoryBreakdown(period);
      const risk = await getInventoryRisk();
      const slow = await getSlowMovers();
      const credit = await getCreditOutstanding();
      const dues = await getSupplierDues();

      expect(body).toMatchObject({ month: '2025-03', previousMonth: '2025-02', period, previousPeriod: { from: '2025-02-01', to: '2025-02-28' } });
      expect(body.sales.current).toEqual(cmp.current);
      expect(body.sales.previous).toEqual(cmp.previous);
      for (const k of ['grossSales', 'returns', 'netSales', 'cogs', 'grossProfit', 'taxCollected', 'billCount', 'averageBill', 'marginPercent'] as const) {
        expect(body.sales.change[k], k).toEqual(cmp[k]);
      }
      expect(body.topProducts.limit).toBe(MONTHLY_TOP_PRODUCTS_LIMIT);
      expect(body.topProducts.byQuantity).toEqual(byQty.products.map(omitCogsSplit));
      expect(body.topProducts.byProfit).toEqual(byProfit.products.map(omitCogsSplit));
      expect(body.categories).toEqual({ categories: cats.categories, totals: omitCogsSplit(cats.totals) });
      expect(body.inventoryRisk).toEqual({
        asOf: risk.asOf, expiring: risk.expiring, cumulative: risk.cumulative, expired: risk.expired,
        lowStock: { productCount: risk.lowStock.productCount, outOfStockCount: risk.lowStock.outOfStockCount, valueAtCost: risk.lowStock.valueAtCost }
      });
      const { products: _p, ...slowTotals } = slow;
      expect(body.slowMovers).toEqual(slowTotals);
      expect(body.creditOutstanding).toEqual({ asOf: credit.asOf, ...credit.totals });
      expect(body.supplierDues).toEqual({ asOf: dues.asOf, ...dues.totals });

      // Money stays as 2-decimal strings.
      expect(body.sales.current.netSales).toMatch(/^-?\d+\.\d{2}$/);
      expect(body.creditOutstanding.balance).toMatch(/^-?\d+\.\d{2}$/);
      expect(body.supplierDues.ageing.over_90).toMatch(/^-?\d+\.\d{2}$/);
    });

    it('contains no customer or supplier names or phones', async () => {
      const credit = await getCreditOutstanding();
      const dues = await getSupplierDues();
      // The service itself does list the customer, so this test can fail if the route leaks it.
      expect(credit.customers.some((c) => c.name === CUSTOMER_NAME)).toBe(true);

      const res = await get('month=2025-03');
      const text = await res.text();
      const body = JSON.parse(text);
      expect(text).not.toContain(CUSTOMER_NAME);
      expect(text).not.toContain(CUSTOMER_PHONE);
      for (const c of credit.customers) expect(text).not.toContain(c.customerId);
      for (const s of dues.suppliers) expect(text).not.toContain(s.supplierId);
      const leaked = [...keysOf(body)].filter((k) => FORBIDDEN_KEYS.has(k));
      expect(leaked).toEqual([]);
      expect(body.creditOutstanding.customerCount).toBeGreaterThanOrEqual(1);
    });

    it('builds the hand-calculated February 2024 fixture without customer data', async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const base = await createReportFixture(c);
        await createLedgerFixture(c, base);
        const credit = await getCreditOutstanding({}, c);
        const fixtureCustomers = credit.customers.filter((x) => x.name.startsWith('Report Fixture Customer'));
        expect(fixtureCustomers.length).toBeGreaterThan(0);

        const report = await buildMonthlyReport('2024-02', c);
        expect(report.sales.current).toMatchObject(FIXTURE_FEBRUARY);
        expect(report.topProducts.byQuantity.map((p) => p.productId)).toEqual(
          expect.arrayContaining([base.products.tab, base.products.box])
        );
        expect(report.creditOutstanding.balance).toBe(credit.totals.balance);

        const text = JSON.stringify(report);
        expect(text).not.toContain('Report Fixture Customer');
        for (const x of fixtureCustomers) expect(text).not.toContain(x.customerId);
        expect(text).not.toMatch(/\+94 70 999 000\d/);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
  });

  describe('frozen contract', () => {
    // The agent parses this payload with extra="forbid" (apps/agent/app/schemas/report.py), so one new,
    // missing or renamed key breaks the monthly email. Order is part of it: the JSON must not change.
    // See docs/phase-3-report-contract.md. New data goes in a NEW endpoint, never here.
    const period = ['from', 'to'];
    const summary = { period, keys: 'grossSales returns netSales cogs cogsBeforeReturns returnedCogs grossProfit marginPercent billCount averageBill taxCollected taxRefunded netTaxCollected' };
    const change = ['current', 'previous', 'change', 'changePercent'];
    const bucket = ['batchCount', 'quantity', 'valueAtCost'];
    const ageing = ['0_30', '31_60', '61_90', 'over_90'];
    const product = 'productId name genericName category quantitySold quantityReturned netQuantity grossSales returns netSales cogs grossProfit marginPercent billCount'.split(' ');
    const under = (path: string, keys: string[]) => keys.map((k) => `${path}.${k}`);
    const nested = (path: string, keys: string[], inner: string[]) => keys.flatMap((k) => [`${path}.${k}`, ...under(`${path}.${k}`, inner)]);
    const summaryAt = (path: string) => [path, `${path}.period`, ...under(`${path}.period`, summary.period), ...under(path, summary.keys.split(' '))];
    const EXPECTED = [
      'month', 'previousMonth', 'period', ...under('period', period), 'previousPeriod', ...under('previousPeriod', period),
      'isCurrentMonth', 'currency', 'timezone',
      'sales', ...summaryAt('sales.current'), ...summaryAt('sales.previous'),
      'sales.change', ...nested('sales.change', 'grossSales returns netSales cogs grossProfit taxCollected billCount averageBill marginPercent'.split(' '), change),
      'topProducts', 'topProducts.limit', 'topProducts.byQuantity', ...under('topProducts.byQuantity[]', product), 'topProducts.byProfit', ...under('topProducts.byProfit[]', product),
      'categories', 'categories.categories',
      ...under('categories.categories[]', 'category productCount grossSales returns netSales cogs grossProfit marginPercent sharePercent'.split(' ')),
      'categories.totals', ...under('categories.totals', 'grossSales returns netSales cogs grossProfit marginPercent'.split(' ')),
      'inventoryRisk', 'inventoryRisk.asOf',
      'inventoryRisk.expiring', ...nested('inventoryRisk.expiring', ['days0to30', 'days31to60', 'days61to90'], bucket),
      'inventoryRisk.cumulative', ...nested('inventoryRisk.cumulative', ['within30', 'within60', 'within90'], bucket),
      'inventoryRisk.expired', ...under('inventoryRisk.expired', bucket),
      'inventoryRisk.lowStock', ...under('inventoryRisk.lowStock', ['productCount', 'outOfStockCount', 'valueAtCost']),
      'slowMovers', ...under('slowMovers', ['asOf', 'days', 'slowCoverDays', 'deadCount', 'slowCount', 'deadValueAtCost', 'slowValueAtCost']),
      'creditOutstanding', ...under('creditOutstanding', ['asOf', 'customerCount', 'overLimitCount', 'balance', 'ageing']),
      ...under('creditOutstanding.ageing', ageing), 'creditOutstanding.unappliedCredit',
      'supplierDues', ...under('supplierDues', ['asOf', 'supplierCount', 'outstandingBalance', 'ageing']),
      ...under('supplierDues.ageing', ageing), ...under('supplierDues', ['unappliedCredit', 'overdueAmount', 'dueIn7DaysAmount'])
    ];
    /** Every key path in serialized order; list items are collapsed to `[]`. */
    function keyPaths(value: unknown, path = '', out: string[] = []): string[] {
      if (Array.isArray(value)) value.forEach((v) => keyPaths(v, `${path}[]`, out));
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          const p = path ? `${path}.${k}` : k;
          if (!out.includes(p)) out.push(p);
          keyPaths(v, p, out);
        }
      }
      return out;
    }

    it('the monthly payload has exactly the documented keys, in the documented order', async () => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await createReportFixture(c);
        const report = await buildMonthlyReport('2024-02', c);
        expect(report.topProducts.byProfit.length).toBeGreaterThan(0);
        expect(keyPaths(JSON.parse(JSON.stringify(report)))).toEqual(EXPECTED);
      } finally {
        await c.query('ROLLBACK');
        c.release();
      }
    });
  });

  describe('audit', () => {
    // The database's clock, to the microsecond: this process's clock can be a little behind it, and
    // an entry written by the previous test would then look newer than the marker.
    const databaseNow = async () => (await pool.query(`SELECT clock_timestamp()::text AS now`)).rows[0].now as string;

    it('writes an INTERNAL_REPORT_ACCESSED entry with no user and no token', async () => {
      const marker = await databaseNow();
      expect((await get('month=2024-11')).status).toBe(200);
      const rows = (
        await pool.query(
          `SELECT user_id, entity, entity_id, after_state, ip_address::text AS ip FROM audit_logs
           WHERE action = 'INTERNAL_REPORT_ACCESSED' AND created_at > $1::timestamptz ORDER BY created_at DESC`,
          [marker]
        )
      ).rows;
      expect(rows.length).toBe(1);
      expect(rows[0].user_id).toBeNull();
      expect(rows[0].entity).toBe('report');
      expect(rows[0].entity_id).toBe('monthly');
      const after = typeof rows[0].after_state === 'string' ? JSON.parse(rows[0].after_state) : rows[0].after_state;
      expect(after).toEqual({ report: 'monthly', month: '2024-11', caller: 'agent-service' });
      expect(JSON.stringify(rows[0])).not.toContain(TOKEN);
    });

    it('rejected requests write no audit entry', async () => {
      const marker = await databaseNow();
      await get('month=2024-10', {});
      await get('month=2024-10', { Authorization: `Bearer ${ownerJwt}` });
      await get('month=2024-13');
      const n = (
        await pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'INTERNAL_REPORT_ACCESSED' AND created_at > $1::timestamptz`, [marker])
      ).rows[0].n;
      expect(n).toBe(0);
    });
  });

  describe('rate limiting', () => {
    it('returns 429 once the per-address limit is reached', async () => {
      let limited = 0;
      for (let i = 0; i < 40; i++) {
        const res = await get('month=2025-03', { 'x-enforce-rate-limit': '1' });
        if (res.status === 429) {
          limited++;
          expect(((await res.json()) as any).error).toBe('RATE_LIMIT_EXCEEDED');
        } else {
          expect(res.status).toBe(401);
        }
      }
      expect(limited).toBeGreaterThan(0);
    });
  });
});
