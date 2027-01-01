/**
 * Phase 2 report routes: /api/v1/reports/*
 * Access (cashier 403), parameter validation (400), JSON equals the service, CSV format
 * (BOM, Unicode, formula escaping, plain negative numbers) and REPORT_EXPORTED audit entries.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { app } from '../src/index.js';
import { pool } from '../src/db/pool.js';
import { generateCsv } from '../src/utils/csv.js';
import { getSalesSummary, getStockValuation, getTopProducts } from '../src/services/reports/index.js';

const PERIOD = 'from=2025-01-01&to=2025-12-31';
const REPORTS: Record<string, string> = {
  summary: PERIOD,
  'sales-trend': `${PERIOD}&granularity=month`,
  'top-products': `${PERIOD}&by=profit&limit=5`,
  categories: PERIOD,
  'slow-movers': 'days=90',
  'inventory-risk': '',
  'stock-valuation': '',
  'credit-outstanding': '',
  'supplier-dues': '',
  'supplier-invoices-due': '',
  compare: 'month=2025-03'
};

const SINHALA_CATEGORY = 'පරීක්ෂණ ඖෂධ';
const TAMIL_PRODUCT = 'அறிக்கை சோதனை மருந்து';
const FORMULA_CATEGORY = '=HYPERLINK("http://x","click")';

describe('Report routes /api/v1/reports', () => {
  let server: http.Server;
  let baseUrl: string;
  let tokens: Record<'owner' | 'pharmacist' | 'cashier', string>;
  let ownerId: string;
  let startedAt: string;

  const get = (path: string, role: keyof typeof tokens | null = 'owner') =>
    fetch(`${baseUrl}/api/v1/reports${path}`, { headers: role ? { Authorization: `Bearer ${tokens[role]}` } : {} });

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://localhost:${(server.address() as any).port}`;
        resolve();
      });
    });
    const login = async (username: string) => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      expect(res.status).toBe(200);
      return ((await res.json()) as any).accessToken as string;
    };
    tokens = { owner: await login('admin'), pharmacist: await login('pharmacist'), cashier: await login('cashier') };
    ownerId = (await pool.query(`SELECT id FROM users WHERE username = 'admin'`)).rows[0].id;
    // The database's clock, which also stamps the audit rows compared with it.
    startedAt = (await pool.query(`SELECT clock_timestamp()::text AS now`)).rows[0].now;

    // Committed stock with Unicode and formula-like text, expiring soon so it also shows in inventory risk.
    const suffix = Date.now();
    const product = (
      await pool.query(
        `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, reorder_level)
         VALUES ($1, $2, $3, $4, 'tablet', 1, 0) RETURNING id`,
        [TAMIL_PRODUCT, '-cmd', `RPT-ROUTE-${suffix}`, SINHALA_CATEGORY]
      )
    ).rows[0].id;
    const formulaProduct = (
      await pool.query(
        `INSERT INTO products (name, generic_name, barcode, category, unit, pack_size, reorder_level)
         VALUES ('Report Route Formula', null, $1, $2, 'tablet', 1, 0) RETURNING id`,
        [`RPT-ROUTE-F-${suffix}`, FORMULA_CATEGORY]
      )
    ).rows[0].id;
    for (const [pid, no] of [[product, 'U'], [formulaProduct, 'F']]) {
      const batch = (
        await pool.query(
          `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity)
           VALUES ($1, $2, (now() AT TIME ZONE 'Asia/Colombo')::date + 10, 2.50, 4.00, 12, 0) RETURNING id`,
          [pid, `RPT-ROUTE-${no}-${suffix}`]
        )
      ).rows[0].id;
      await pool.query(
        `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
         VALUES ($1, 'opening_stock', 12, 'opening_stock', $1, $2)`,
        [batch, ownerId]
      );
    }
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  describe('access', () => {
    it('cashier gets 403 on every report and every export', async () => {
      for (const [name, qs] of Object.entries(REPORTS)) {
        expect((await get(`/${name}?${qs}`, 'cashier')).status, name).toBe(403);
        expect((await get(`/${name}/export.csv?${qs}`, 'cashier')).status, `${name} csv`).toBe(403);
      }
      expect((await get('', 'cashier')).status).toBe(403);
    });

    it('requires authentication', async () => {
      expect((await get('/summary?' + PERIOD, null)).status).toBe(401);
      expect((await get('/summary/export.csv?' + PERIOD, null)).status).toBe(401);
    });

    it('owner and pharmacist get every report', async () => {
      for (const role of ['owner', 'pharmacist'] as const) {
        for (const [name, qs] of Object.entries(REPORTS)) {
          const res = await get(`/${name}?${qs}`, role);
          expect(res.status, `${role} ${name}`).toBe(200);
          expect(res.headers.get('content-type')).toMatch(/application\/json/);
        }
      }
    });

    it('lists the reports at the index', async () => {
      const body = (await (await get('')).json()) as any;
      expect(body.status).toBe('ok');
      expect(body.reports).toEqual(Object.keys(REPORTS));
    });
  });

  describe('validation', () => {
    const bad: [string, string][] = [
      ['/summary', ''],
      ['/summary', 'from=2025-01-01'],
      ['/summary', 'from=2025-02-30&to=2025-03-01'],
      ['/summary', 'from=2025-03-01&to=2025-02-01'],
      ['/summary', 'from=2023-01-01&to=2025-01-01'],
      ['/summary', 'from=2025-01-01&from=2025-02-01&to=2025-03-01'],
      ['/sales-trend', `${PERIOD}&granularity=year`],
      ['/top-products', `${PERIOD}&limit=0`],
      ['/top-products', `${PERIOD}&limit=abc`],
      ['/top-products', `${PERIOD}&by=revenue`],
      ['/categories', 'from=2025-1-1&to=2025-12-31'],
      ['/slow-movers', 'days=0'],
      ['/slow-movers', 'days=400'],
      ['/compare', ''],
      ['/compare', 'month=2025-13'],
      ['/summary/export.csv', 'from=2025-03-01&to=2025-02-01']
    ];
    for (const [path, qs] of bad) {
      it(`400 for ${path}?${qs}`, async () => {
        const res = await get(`${path}?${qs}`);
        expect(res.status).toBe(400);
        const body = (await res.json()) as any;
        expect(body.error).toBe('VALIDATION_ERROR');
        expect(Array.isArray(body.issues) && body.issues.length > 0).toBe(true);
      });
    }

    it('as-of-now reports ignore from/to', async () => {
      const res = await get('/stock-valuation?from=not-a-date&to=whatever');
      expect(res.status).toBe(200);
    });

    it('sales-trend defaults to daily buckets', async () => {
      const body = (await (await get('/sales-trend?from=2025-03-01&to=2025-03-31')).json()) as any;
      expect(body.granularity).toBe('day');
      expect(body.points).toHaveLength(31);
    });
  });

  describe('responses', () => {
    it('JSON is exactly what the service returns', async () => {
      const summary = (await (await get(`/summary?${PERIOD}`)).json()) as any;
      expect(summary).toEqual(await getSalesSummary({ from: '2025-01-01', to: '2025-12-31' }, pool));
      expect(typeof summary.netSales).toBe('string');

      const top = (await (await get(`/top-products?${PERIOD}&by=profit&limit=5`)).json()) as any;
      expect(top).toEqual(await getTopProducts({ from: '2025-01-01', to: '2025-12-31' }, { by: 'profit', limit: 5 }, pool));

      const valuation = (await (await get('/stock-valuation')).json()) as any;
      expect(valuation).toEqual(await getStockValuation({}, pool));
      expect(valuation.categories.map((c: any) => c.category)).toContain(SINHALA_CATEGORY);
    });
  });

  describe('CSV export', () => {
    const csvOf = async (path: string, role: 'owner' | 'pharmacist' = 'owner') => {
      const res = await get(path, role);
      const buf = Buffer.from(await res.arrayBuffer());
      return { res, buf, text: buf.toString('utf8') };
    };

    it('every report exports UTF-8 CSV with BOM, header row and CRLF', async () => {
      for (const [name, qs] of Object.entries(REPORTS)) {
        const { res, buf, text } = await csvOf(`/${name}/export.csv?${qs}`);
        expect(res.status, name).toBe(200);
        expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
        expect(res.headers.get('content-disposition')).toMatch(new RegExp(`^attachment; filename="report-${name}-[A-Za-z0-9_.-]+\\.csv"$`));
        expect([...buf.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
        expect(text.split('\r\n')[0].length).toBeGreaterThan(5);
        expect(text.endsWith('\r\n')).toBe(true);
      }
    });

    it('names the file after the period, month or as-of date', async () => {
      expect((await get(`/summary/export.csv?${PERIOD}`)).headers.get('content-disposition')).toContain('report-summary-2025-01-01_to_2025-12-31.csv');
      expect((await get('/compare/export.csv?month=2025-03')).headers.get('content-disposition')).toContain('report-compare-2025-03.csv');
      expect((await get('/stock-valuation/export.csv')).headers.get('content-disposition')).toMatch(/report-stock-valuation-as-of-\d{4}-\d{2}-\d{2}\.csv/);
    });

    it('keeps Sinhala and Tamil text intact and escapes formula cells', async () => {
      const valuation = (await csvOf('/stock-valuation/export.csv')).text;
      expect(valuation).toContain(SINHALA_CATEGORY);
      // The category starts with "=", so it is prefixed with a quote and CSV-quoted (it contains quotes and commas).
      expect(valuation).toContain(`"'=HYPERLINK(""http://x"",""click"")"`);
      expect(valuation).not.toMatch(/(^|,)=HYPERLINK/m);

      const risk = (await csvOf('/inventory-risk/export.csv')).text;
      expect(risk).toContain(TAMIL_PRODUCT);
      expect(risk).toContain('Expiring 1-30 days');
    });

    it('stock valuation CSV totals row matches the JSON totals', async () => {
      const { text } = await csvOf('/stock-valuation/export.csv');
      const json = (await (await get('/stock-valuation')).json()) as any;
      const lines = text.replace(/^﻿/, '').trim().split('\r\n');
      expect(lines[0]).toBe('Category,Products,Batches,Quantity,Value at Cost,Value at MRP,Expired Value at Cost');
      // Categories, Total, then the Step 8c "awaiting supplier return" and "sent to supplier, credit not
      // confirmed" lines (neither is part of the totals).
      expect(lines).toHaveLength(json.categories.length + 4);
      const t = json.totals;
      expect(lines[lines.length - 3]).toBe(
        ['Total', t.productCount, t.batchCount, t.quantity, t.valueAtCost, t.valueAtMrp, t.expiredValueAtCost].join(',')
      );
      const a = json.awaitingSupplierReturn;
      expect(lines[lines.length - 2]).toBe(
        ['Awaiting supplier return (not in stock)', '', a.itemCount, a.quantity, a.valueAtCost, '', ''].join(',')
      );
      const c = json.awaitingSupplierCredit;
      expect(lines[lines.length - 1]).toBe(
        ['Sent to supplier - credit not confirmed (not in stock)', '', c.itemCount, c.quantity, c.valueAtCost, '', ''].join(',')
      );
    });

    it('writes a REPORT_EXPORTED audit entry with report, parameters and user', async () => {
      const res = await get(`/top-products/export.csv?${PERIOD}&by=quantity&limit=3`, 'pharmacist');
      expect(res.status).toBe(200);
      const pharmacistId = (await pool.query(`SELECT id FROM users WHERE username = 'pharmacist'`)).rows[0].id;
      const audit = (
        await pool.query(
          `SELECT user_id, entity, entity_id, after_state FROM audit_logs
           WHERE action = 'REPORT_EXPORTED' AND entity_id = 'top-products' AND created_at >= $1
           ORDER BY created_at DESC LIMIT 1`,
          [startedAt]
        )
      ).rows[0];
      expect(audit).toBeTruthy();
      expect(audit.user_id).toBe(pharmacistId);
      expect(audit.entity).toBe('report');
      const after = typeof audit.after_state === 'string' ? JSON.parse(audit.after_state) : audit.after_state;
      expect(after).toMatchObject({
        report: 'top-products',
        params: { from: '2025-01-01', to: '2025-12-31', by: 'quantity', limit: 3 },
        format: 'csv'
      });
      expect(typeof after.rowCount).toBe('number');
    });

    it('rejected or forbidden exports write no audit entry', async () => {
      const count = async () =>
        (await pool.query(`SELECT count(*)::int AS n FROM audit_logs WHERE action = 'REPORT_EXPORTED' AND entity_id = 'categories' AND created_at >= $1`, [startedAt]))
          .rows[0].n;
      const before = await count();
      expect((await get('/categories/export.csv?from=2025-03-01&to=2025-02-01')).status).toBe(400);
      expect((await get(`/categories/export.csv?${PERIOD}`, 'cashier')).status).toBe(403);
      expect(await count()).toBe(before);
      expect((await get(`/categories/export.csv?${PERIOD}`)).status).toBe(200);
      expect(await count()).toBe(before + 1);
    });
  });
});

describe('generateCsv keepPlainNumbers', () => {
  it('leaves plain numbers alone but still escapes formulas', () => {
    const headers = [{ key: 'v', label: 'V' }];
    const rows = [{ v: '-87.00' }, { v: '12' }, { v: '-2+3' }, { v: '=1+1' }, { v: '@SUM(A1)' }, { v: '+5' }, { v: -4.5 }];
    expect(generateCsv(headers, rows, { keepPlainNumbers: true }).split('\r\n').slice(1, -1)).toEqual([
      '-87.00', '12', "'-2+3", "'=1+1", "'@SUM(A1)", "'+5", '-4.5'
    ]);
    // Default behaviour is unchanged for existing callers.
    expect(generateCsv(headers, [{ v: '-87.00' }]).split('\r\n')[1]).toBe("'-87.00");
  });
});
