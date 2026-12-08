/**
 * Benchmarks every Phase 2 report service against the connected database and,
 * with --explain, captures EXPLAIN (ANALYZE, BUFFERS) for the SQL each report runs.
 *
 * Read-only: timing runs use the normal pool; EXPLAIN runs inside a READ ONLY
 * transaction that is rolled back.
 *
 * Usage (from the repo root):
 *   npm --workspace=apps/api run bench:reports
 *   npm --workspace=apps/api run bench:reports -- --runs=11 --explain --out=explain.txt
 *
 * Options:
 *   --runs=N       timed runs per report after one warm-up run (default 7)
 *   --explain      also capture query plans
 *   --slow-ms=N    print the full plan for queries slower than this (default 100)
 *   --out=PATH     write full plans for every query to this file
 *
 * DATABASE_URL picks the database (default: the API's own setting from .env).
 */
import fs from 'fs';
import { performance } from 'perf_hooks';
import { pool } from '../src/db/pool.js';
import {
  getCategoryBreakdown,
  getCreditOutstanding,
  getInventoryRisk,
  getMonthComparison,
  getProductPerformance,
  getSalesSummary,
  getSalesTrend,
  getSlowMovers,
  getStockValuation,
  getSupplierDues,
  getTopProducts,
  type Queryable,
  type ReportPeriod
} from '../src/services/reports/index.js';

const args = new Map(
  process.argv.slice(2).map((a) => {
    const [k, v] = a.replace(/^--/, '').split('=');
    return [k, v ?? 'true'] as const;
  })
);
const RUNS = Math.max(1, Number(args.get('runs') ?? 7));
const EXPLAIN = args.has('explain');
const SLOW_MS = Number(args.get('slow-ms') ?? 100);
const OUT = args.get('out');

interface Bench {
  name: string;
  run: (db?: Queryable) => Promise<unknown>;
}

function benches(period: ReportPeriod, lastFullMonth: string): Bench[] {
  // Dashboard-sized ranges as well as the whole history: the last day and the last 30 days.
  const day = { from: period.to, to: period.to };
  const d = new Date(`${period.to}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 29);
  const month = { from: d.toISOString().slice(0, 10), to: period.to };
  return [
    { name: 'summary (1 day)', run: (db) => getSalesSummary(day, db) },
    { name: 'summary (30 days)', run: (db) => getSalesSummary(month, db) },
    { name: 'sales-trend day (30 days)', run: (db) => getSalesTrend(month, 'day', db) },
    { name: 'top-products profit (30 days)', run: (db) => getTopProducts(month, { by: 'profit' }, db) },
    { name: 'summary', run: (db) => getSalesSummary(period, db) },
    { name: 'sales-trend (day)', run: (db) => getSalesTrend(period, 'day', db) },
    { name: 'sales-trend (week)', run: (db) => getSalesTrend(period, 'week', db) },
    { name: 'sales-trend (month)', run: (db) => getSalesTrend(period, 'month', db) },
    { name: 'product performance', run: (db) => getProductPerformance(period, db) },
    { name: 'top-products (quantity)', run: (db) => getTopProducts(period, { by: 'quantity' }, db) },
    { name: 'top-products (profit)', run: (db) => getTopProducts(period, { by: 'profit' }, db) },
    { name: 'categories', run: (db) => getCategoryBreakdown(period, db) },
    { name: 'slow-movers (90 days)', run: (db) => getSlowMovers({ days: 90 }, db) },
    { name: 'inventory-risk', run: (db) => getInventoryRisk({}, db) },
    { name: 'stock-valuation', run: (db) => getStockValuation({}, db) },
    { name: 'credit-outstanding', run: (db) => getCreditOutstanding({}, db) },
    { name: 'supplier-dues', run: (db) => getSupplierDues({}, db) },
    { name: `compare (${lastFullMonth})`, run: (db) => getMonthComparison(lastFullMonth, db) }
  ];
}

function stats(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor((sorted.length - 1) / 2)];
  return { min: sorted[0], median, max: sorted[sorted.length - 1] };
}

const ms = (n: number) => `${n.toFixed(1)} ms`;

async function dataWindow() {
  const res = await pool.query(`
    SELECT current_database() AS db,
           (SELECT count(*) FROM sales)::int AS bills,
           (SELECT count(*) FROM sale_items)::int AS lines,
           (SELECT count(*) FROM sales WHERE status = 'voided')::int AS voided,
           (SELECT count(*) FROM sales_returns)::int AS returns,
           (SELECT count(*) FROM products)::int AS products,
           (SELECT count(*) FROM batches)::int AS batches,
           to_char(min(created_at AT TIME ZONE 'Asia/Colombo'), 'YYYY-MM-DD') AS first_day,
           to_char(max(created_at AT TIME ZONE 'Asia/Colombo'), 'YYYY-MM-DD') AS last_day
      FROM sales`);
  return res.rows[0];
}

function previousFullMonth(lastDay: string): string {
  const [y, m] = lastDay.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 2, 1));
  return d.toISOString().slice(0, 7);
}

interface Captured {
  report: string;
  text: string;
  values?: unknown[];
}

/** Runs one report with a recording Queryable, then EXPLAIN ANALYZEs each query it ran. */
async function explainReport(bench: Bench): Promise<{ captured: Captured; plan: string; execMs: number }[]> {
  const client = await pool.connect();
  const captured: Captured[] = [];
  try {
    await client.query('BEGIN READ ONLY');
    // One client runs one query at a time; queue the calls a service makes with Promise.all.
    let queue: Promise<unknown> = Promise.resolve();
    const recorder: Queryable = {
      query: (text, values) => {
        captured.push({ report: bench.name, text, values });
        const next = queue.then(() => client.query(text, values as any[]));
        queue = next.catch(() => undefined);
        return next;
      }
    };
    await bench.run(recorder);
    const results = [];
    for (const c of captured) {
      const res = await client.query(`EXPLAIN (ANALYZE, BUFFERS) ${c.text}`, c.values as any[]);
      const plan = res.rows.map((r) => r['QUERY PLAN']).join('\n');
      const exec = /Execution Time: ([\d.]+) ms/.exec(plan);
      results.push({ captured: c, plan, execMs: exec ? Number(exec[1]) : NaN });
    }
    return results;
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    client.release();
  }
}

/** Sequential scans on tables that grow with sales history. */
function bigSeqScans(plan: string): string[] {
  const growing = ['sales', 'sale_items', 'sales_returns', 'sales_return_items', 'stock_movements', 'customer_ledger', 'supplier_ledger', 'payments'];
  const found = new Set<string>();
  for (const m of plan.matchAll(/Seq Scan on (\w+)/g)) if (growing.includes(m[1])) found.add(m[1]);
  return [...found];
}

async function main() {
  const w = await dataWindow();
  if (!w.first_day) throw new Error(`No sales in ${w.db}; seed history first (docs/dev-sales-history-seed.md).`);
  const period = { from: w.first_day, to: w.last_day };
  const month = previousFullMonth(w.last_day);

  console.log(`Database ${w.db}: ${w.bills} bills (${w.voided} voided), ${w.lines} sale lines, ${w.returns} returns, ${w.products} products, ${w.batches} batches`);
  console.log(`Reports without a range in the name use the whole history, ${period.from} to ${period.to}; compare uses ${month}. ${RUNS} timed runs after 1 warm-up.\n`);

  const list = benches(period, month);
  const rows: string[][] = [];
  for (const b of list) {
    await b.run();
    const samples: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      const t = performance.now();
      await b.run();
      samples.push(performance.now() - t);
    }
    const s = stats(samples);
    rows.push([b.name, ms(s.median), ms(s.min), ms(s.max), s.max < 1000 ? 'yes' : 'NO']);
  }

  const header = ['Report', 'Median', 'Min', 'Max', 'Under 1 s'];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const line = (cells: string[]) => `| ${cells.map((c, i) => c.padEnd(widths[i])).join(' | ')} |`;
  console.log(line(header));
  console.log(`| ${widths.map((n) => '-'.repeat(n)).join(' | ')} |`);
  rows.forEach((r) => console.log(line(r)));

  if (EXPLAIN) {
    console.log('\nQuery plans (EXPLAIN ANALYZE, BUFFERS):');
    const full: string[] = [];
    for (const b of list) {
      const results = await explainReport(b);
      results.forEach((r, i) => {
        const seq = bigSeqScans(r.plan);
        console.log(`  ${b.name} #${i + 1}: ${ms(r.execMs)}${seq.length ? `, seq scan on ${seq.join(', ')}` : ''}`);
        if (r.execMs >= SLOW_MS) console.log(r.plan.split('\n').map((l) => `      ${l}`).join('\n'));
        full.push(`===== ${b.name} #${i + 1} (${ms(r.execMs)})\n${r.captured.text.trim()}\n-- params: ${JSON.stringify(r.captured.values ?? [])}\n\n${r.plan}\n`);
      });
    }
    if (OUT) {
      fs.writeFileSync(OUT, full.join('\n'), 'utf8');
      console.log(`\nFull plans written to ${OUT}`);
    }
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
