/**
 * A database that is slow, full, gone or that drops a connection must cost one request a 503. It must
 * never end the API process, leak a connection or leave half a sale or purchase behind.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import express from 'express';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { Server } from 'http';
import { ChildProcess, spawn } from 'child_process';
import { once } from 'events';
import { randomUUID } from 'crypto';
import { Client, Pool, PoolClient } from 'pg';

// A small pool with otherwise default settings. Hoisted: it must be set before the pool is created.
const POOL_MAX = vi.hoisted(() => {
  process.env.DB_POOL_MAX = '3';
  for (const name of ['CONNECTION', 'IDLE', 'STATEMENT', 'IDLE_IN_TRANSACTION']) process.env[`DB_${name}_TIMEOUT_MS`] = '';
  return 3;
});
/** Used only while a test keeps connections away, so that a slow machine cannot fail the preparation. */
const OUTAGE_TIMEOUT_MS = 500;

import { pool } from '../src/db/pool.js';
import { withClient, withTransaction } from '../src/db/transaction.js';
import { app } from '../src/index.js';
import { createRouter } from '../src/utils/async-router.js';
import { isDatabaseUnavailable } from '../src/utils/db-errors.js';
import { errorHandler } from '../src/utils/http-errors.js';
import { getColomboDateFormatted } from '../src/utils/date.js';
import { addDays } from '../src/services/reports/supplier-invoices.js';

const API_DIR = path.resolve(__dirname, '..');
const AGENT_TOKEN = `agent-test-${randomUUID()}`;
const uniq = () => `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const today = getColomboDateFormatted(new Date());

type Answer = { status: number; body: any; retryAfter: string | null; text: string };
async function call(baseUrl: string, method: string, url: string, token?: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, retryAfter: res.headers.get('retry-after'), text };
}
function expectUnavailable(r: Answer) {
  expect(r.status, r.text).toBe(503);
  expect(r.body).toEqual({
    error: 'DATABASE_UNAVAILABLE',
    message: 'The system is temporarily unavailable. Please try again in a few seconds.'
  });
  expect(Number(r.retryAfter)).toBeGreaterThan(0);
}
const listen = async (server: net.Server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as net.AddressInfo).port;
};

describe('API when the database is unavailable', () => {
  let server: Server;
  let baseUrl = '';
  let ownerId = '';
  let owner = '';
  let cashier = '';
  let supplierId = '';
  let customerId = '';
  let productId = '';
  let batchId = '';
  const savedToken = process.env.AGENT_SERVICE_TOKEN;
  /** Errors that nobody caught. Outside vitest, each of them would have ended the process. */
  const escaped: unknown[] = [];
  const onEscaped = (err: unknown) => escaped.push(err);

  const api = (method: string, url: string, token?: string, body?: unknown) => call(baseUrl, method, url, token, body);

  beforeAll(async () => {
    process.env.AGENT_SERVICE_TOKEN = AGENT_TOKEN;
    process.on('unhandledRejection', onEscaped);
    process.on('uncaughtException', onEscaped);
    server = app.listen(0);
    await once(server, 'listening');
    baseUrl = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;

    const login = (username: string) => api('POST', '/api/v1/auth/login', undefined, { username, password: 'password123' });
    const [o, c] = [await login('admin'), await login('cashier')];
    expect([o.status, c.status]).toEqual([200, 200]);
    owner = o.body.accessToken;
    ownerId = o.body.user.id;
    cashier = c.body.accessToken;

    const id = async (sql: string, values: unknown[]) => (await pool.query(`${sql} RETURNING id`, values)).rows[0].id as string;
    supplierId = await id(`INSERT INTO suppliers (name, is_active) VALUES ($1, true)`, [`RES Supplier ${uniq()}`]);
    customerId = await id(`INSERT INTO customers (name, phone, credit_limit, is_active) VALUES ($1, $2, 100000, true)`, [
      `RES Customer ${uniq()}`,
      `07${String(Date.now()).slice(-8)}`
    ]);
    productId = await id(
      `INSERT INTO products (name, barcode, category, unit, pack_size, is_rx_required, is_active)
       VALUES ($1, $2, 'Resilience', 'tablet', 1, false, true)`,
      [`RES Prod ${uniq()}`, `RES_${uniq()}`]
    );
    batchId = await id(
      `INSERT INTO batches (product_id, batch_no, expiry_date, cost_price, mrp, initial_quantity, current_quantity, is_active)
       VALUES ($1, $2, $3, 5, 20, 100, 0, true)`,
      [productId, `B${uniq()}`, addDays(today, 900)]
    );
    await pool.query(
      `INSERT INTO stock_movements (batch_id, movement_type, qty_change, ref_type, ref_id, created_by)
       VALUES ($1, 'opening_stock', 100, 'initial_seed', $1, $2)`,
      [batchId, ownerId]
    );
  });

  beforeEach(() => {
    escaped.length = 0;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((resolve) => setImmediate(resolve));
    expect(escaped).toEqual([]);
    await connectionsReturned();
  });
  afterAll(async () => {
    process.off('unhandledRejection', onEscaped);
    process.off('uncaughtException', onEscaped);
    if (savedToken === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = savedToken;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.end();
  });

  // ---------------------------------------------------------------------------------------------
  // helpers
  // ---------------------------------------------------------------------------------------------
  /** Every connection is back in the pool and nobody is waiting (a response can arrive just before the release). */
  const connectionsReturned = () =>
    vi.waitFor(() => expect({ inUse: pool.totalCount - pool.idleCount, waiting: pool.waitingCount }).toEqual({ inUse: 0, waiting: 0 }));

  /** Takes `n` connections out of the API's pool; returns the function that gives them back. */
  async function holdConnections(n: number) {
    const held = await Promise.all(Array.from({ length: n }, () => pool.connect()));
    return () => held.forEach((c) => c.release());
  }
  /** Takes every connection, and only then makes requests give up quickly. */
  async function exhaustPool() {
    const release = await holdConnections(POOL_MAX);
    const normal = pool.options.connectionTimeoutMillis;
    pool.options.connectionTimeoutMillis = OUTAGE_TIMEOUT_MS;
    return () => {
      pool.options.connectionTimeoutMillis = normal;
      release();
    };
  }

  const saleBody = (key = randomUUID(), quantity = 2) => ({
    idempotencyKey: key,
    customerId,
    items: [{ productId, quantity }],
    payments: [], // all on credit, so it also writes to the customer ledger
    tenderedAmount: 0
  });
  const purchaseBody = (key = randomUUID()) => ({
    idempotencyKey: key,
    supplierId,
    invoiceNo: `INV-${key}`,
    purchaseDate: today,
    items: [{ productId, batchNo: `P${key}`, expiryDate: addDays(today, 900), packsReceived: 3, packCost: 5, mrp: 20 }]
  });

  /** Everything a sale or a purchase writes for this file's own product, customer and supplier. */
  const written = async () =>
    (
      await pool.query(
        `SELECT (SELECT COUNT(*) FROM stock_movements m JOIN batches b ON b.id = m.batch_id WHERE b.product_id = $1)::int AS movements,
                (SELECT SUM(current_quantity) FROM batches WHERE product_id = $1)::text AS stock,
                (SELECT COUNT(*) FROM batches WHERE product_id = $1)::int AS batches,
                (SELECT COUNT(*) FROM sale_items WHERE product_id = $1)::int AS sale_items,
                (SELECT COUNT(*) FROM sales WHERE customer_id = $2)::int AS sales,
                (SELECT COUNT(*) FROM customer_ledger WHERE customer_id = $2)::int AS customer_ledger,
                (SELECT credit_balance FROM customers WHERE id = $2)::text AS customer_balance,
                (SELECT COUNT(*) FROM purchases WHERE supplier_id = $3)::int AS purchases,
                (SELECT COUNT(*) FROM supplier_ledger WHERE supplier_id = $3)::int AS supplier_ledger,
                (SELECT outstanding_balance FROM suppliers WHERE id = $3)::text AS supplier_balance`,
        [productId, customerId, supplierId]
      )
    ).rows[0];

  // ---------------------------------------------------------------------------------------------
  describe('no connection in time', () => {
    it('normal route: 503 instead of a 401 that would log the user out', async () => {
      const release = await exhaustPool();
      try {
        expectUnavailable(await api('GET', '/api/v1/products', owner));
      } finally {
        release();
      }
      expect((await api('GET', '/api/v1/products', owner)).status).toBe(200);
    });

    it('login and the internal agent route: 503', async () => {
      const release = await exhaustPool();
      try {
        expectUnavailable(await api('POST', '/api/v1/auth/login', undefined, { username: 'admin', password: 'password123' }));
        expectUnavailable(await api('GET', `/api/internal/reports/monthly?month=2025-03`, AGENT_TOKEN));
      } finally {
        release();
      }
      expect((await api('GET', `/api/internal/reports/monthly?month=2025-03`, AGENT_TOKEN)).status).toBe(200);
    });

    /**
     * Plain queries still work; only the connection for the transaction times out. So the request gets
     * past the login check and fails exactly where the unguarded pool.connect() used to be.
     */
    describe('for the transaction', () => {
      let busy: Pool;
      let holder: PoolClient;
      beforeAll(async () => {
        busy = new Pool({ connectionString: process.env.DATABASE_URL, max: 1 });
        holder = await busy.connect();
        busy.options.connectionTimeoutMillis = 200; // from here on: full, and quick to give up
      });
      afterAll(async () => {
        holder?.release();
        await busy.end();
      });
      function exhaustTransactions() {
        const real = pool.connect.bind(pool) as (...args: any[]) => any;
        // pool.query() calls connect(callback); withClient() calls connect().
        return vi.spyOn(pool, 'connect').mockImplementation(((...args: any[]) => (args.length ? real(...args) : busy.connect())) as any);
      }

      it.each([
        ['sale', '/api/v1/sales', () => cashier, saleBody],
        ['purchase', '/api/v1/purchases', () => owner, purchaseBody]
      ] as const)('%s: 503, nothing written, and the same request succeeds afterwards', async (_name, url, token, makeBody) => {
        const before = await written();
        const body = makeBody();
        const spy = exhaustTransactions();
        expectUnavailable(await api('POST', url, token(), body));
        expect(spy.mock.calls.some((args) => args.length === 0)).toBe(true);
        spy.mockRestore();
        expect(await written()).toEqual(before);

        const retry = await api('POST', url, token(), body);
        expect(retry.status, retry.text).toBe(201);
        expect((await written()).movements).toBe(before.movements + 1);
      });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('connection lost in the middle of a transaction', () => {
    /** Ends the transaction's own connection on the server right after the statement matching `after`. */
    function killAfter(after: RegExp) {
      const real = pool.connect.bind(pool) as (...args: any[]) => any;
      const state = { killed: 0 };
      vi.spyOn(pool, 'connect').mockImplementation((async (...args: any[]) => {
        if (args.length) return real(...args);
        const client: PoolClient = await real();
        const query = client.query.bind(client) as (...q: any[]) => any;
        (client as any).query = async (...q: any[]) => {
          const result = await query(...q);
          if (typeof q[0] === 'string' && after.test(q[0]) && state.killed === 0) {
            state.killed++;
            // The connection is idle inside its transaction, so its loss is an 'error' event and not a failed query.
            const lost = new Promise((resolve) => client.once('end', resolve));
            await pool.query('SELECT pg_terminate_backend($1)', [(client as any).processID]);
            await lost;
          }
          return result;
        };
        return client;
      }) as any);
      return state;
    }

    it.each([
      ['sale, after its stock movement', /INSERT INTO stock_movements/, '/api/v1/sales', () => cashier, saleBody],
      ['sale, after its ledger entry', /INSERT INTO customer_ledger/, '/api/v1/sales', () => cashier, saleBody],
      ['purchase, after its stock movement', /INSERT INTO stock_movements/, '/api/v1/purchases', () => owner, purchaseBody],
      ['purchase, after its ledger entry', /INSERT INTO supplier_ledger/, '/api/v1/purchases', () => owner, purchaseBody]
    ] as const)('%s: 503 and nothing half-written', async (_name, after, url, token, makeBody) => {
      const before = await written();
      const body = makeBody();
      const state = killAfter(after);
      expectUnavailable(await api('POST', url, token(), body));
      expect(state.killed).toBe(1);
      vi.restoreAllMocks();
      expect(await written()).toEqual(before);

      const retry = await api('POST', url, token(), body);
      expect(retry.status, retry.text).toBe(201);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('a full pool and simultaneous requests', () => {
    it('two requests: both get 503 after the timeout, and neither keeps a connection or a place in the queue', async () => {
      const before = await written();
      const release = await exhaustPool();
      try {
        const started = Date.now();
        const answers = await Promise.all([
          api('POST', '/api/v1/sales', cashier, saleBody()),
          api('POST', '/api/v1/purchases', owner, purchaseBody())
        ]);
        answers.forEach(expectUnavailable);
        expect(Date.now() - started).toBeGreaterThanOrEqual(OUTAGE_TIMEOUT_MS - 50);
        expect(pool.waitingCount).toBe(0);
      } finally {
        release();
      }
      expect(await written()).toEqual(before);
    });

    it('two requests that wait for a connection succeed when one comes free in time', async () => {
      const release = await holdConnections(POOL_MAX);
      const both = Promise.all([api('POST', '/api/v1/sales', cashier, saleBody()), api('POST', '/api/v1/sales', cashier, saleBody())]);
      await vi.waitFor(() => expect(pool.waitingCount).toBe(2), { interval: 5 });
      release();
      expect((await both).map((r) => r.status)).toEqual([201, 201]);
    });

    it('a transaction needs only its own connection: void and supplier return work with a single free one', async () => {
      const sale = await api('POST', '/api/v1/sales', cashier, saleBody());
      expect(sale.status, sale.text).toBe(201);
      const release = await holdConnections(POOL_MAX - 1);
      try {
        const voided = await api('POST', `/api/v1/sales/${sale.body.sale.id}/void`, owner, { reason: 'Resilience test' });
        expect(voided.status, voided.text).toBe(200);
        const returned = await api('POST', '/api/v1/supplier-returns', owner, {
          idempotencyKey: randomUUID(),
          supplierId,
          reason: 'Resilience test',
          items: [{ batchId, quantity: 1, unitCost: 5 }]
        });
        expect(returned.status, returned.text).toBe(201);
      } finally {
        release();
      }
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('withClient / withTransaction', () => {
    it('rolls back on an error, passes the error on and returns a clean connection', async () => {
      const name = `RES rollback ${uniq()}`;
      await expect(
        withTransaction(async (client) => {
          await client.query(`INSERT INTO suppliers (name, is_active) VALUES ($1, true)`, [name]);
          throw new Error('business error');
        })
      ).rejects.toThrow('business error');
      // A failed statement leaves the transaction aborted; the connection must still be usable.
      await expect(withTransaction((client) => client.query('SELECT 1/0'))).rejects.toMatchObject({ code: '22012' });
      expect((await pool.query(`SELECT 1 FROM suppliers WHERE name = $1`, [name])).rows).toEqual([]);
    });

    it('never commits a transaction that the caller forgot to commit', async () => {
      const name = `RES forgotten ${uniq()}`;
      await withTransaction((client) => client.query(`INSERT INTO suppliers (name, is_active) VALUES ($1, true)`, [name]));
      await connectionsReturned();
      expect((await pool.query(`SELECT 1 FROM suppliers WHERE name = $1`, [name])).rows).toEqual([]);
    });

    it('closes a broken connection instead of putting it back', async () => {
      let pid = 0;
      await expect(
        withClient(async (client) => {
          pid = (client as any).processID;
          const lost = new Promise((resolve) => client.once('end', resolve));
          await pool.query('SELECT pg_terminate_backend($1)', [pid]);
          await lost;
          return client.query('SELECT 1');
        })
      ).rejects.toSatisfy(isDatabaseUnavailable);
      const pids = await Promise.all(Array.from({ length: POOL_MAX }, () => pool.query('SELECT pg_backend_pid() AS pid')));
      expect(pids.map((r) => r.rows[0].pid)).not.toContain(pid);
    });

    it('is the only way the API takes a connection, and every router forwards its errors', () => {
      const src = path.join(API_DIR, 'src');
      const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts')).map((f) => f.replace(/\\/g, '/'));
      const using = (pattern: RegExp) => files.filter((f) => pattern.test(fs.readFileSync(path.join(src, f), 'utf8')));
      expect(using(/\.connect\(/)).toEqual(['db/transaction.ts']);
      expect(using(/(?<!create)Router\(\)/)).toEqual(['utils/async-router.ts']);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('which errors become a 503', () => {
    const withCode = (code: string) => Object.assign(new Error('x'), { code });

    it('only the ones that mean "no database connection"', () => {
      for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', '53300', '57P01', '57P03', '08006']) {
        expect(isDatabaseUnavailable(withCode(code)), code).toBe(true);
      }
      // unique, foreign key and check violations, deadlock, serialization, statement timeout, division by zero
      for (const code of ['23505', '23503', '23514', '40P01', '40001', '57014', '22012']) {
        expect(isDatabaseUnavailable(withCode(code)), code).toBe(false);
      }
      expect(isDatabaseUnavailable(new Error('timeout exceeded when trying to connect'))).toBe(true);
      expect(isDatabaseUnavailable(new Error('Insufficient stock'))).toBe(false);
      // fetch() to the reporting agent: the code is on `cause`, and it is not our database.
      expect(isDatabaseUnavailable(Object.assign(new TypeError('fetch failed'), { cause: withCode('ECONNREFUSED') }))).toBe(false);
    });

    it('a real refused connection is one of them', async () => {
      const closed = net.createServer();
      const port = await listen(closed);
      closed.close();
      await once(closed, 'close');
      const err = await new Client({ host: '127.0.0.1', port, user: 'nobody', database: 'none' }).connect().catch((e) => e);
      expect(isDatabaseUnavailable(err)).toBe(true);
    });

    it('business errors keep their own status', async () => {
      const key = randomUUID();
      const first = await api('POST', '/api/v1/sales', cashier, saleBody(key, 1));
      expect(first.status, first.text).toBe(201);
      const conflict = await api('POST', '/api/v1/sales', cashier, saleBody(key, 2));
      expect([conflict.status, conflict.body.error]).toEqual([409, 'IDEMPOTENCY_CONFLICT']);
      expect((await api('POST', '/api/v1/sales', cashier, { items: [] })).status).toBe(400);
      expect((await api('GET', '/api/v1/products', 'not-a-token')).status).toBe(401);
      expect((await api('GET', '/api/v1/purchases', cashier)).status).toBe(403);
      expect((await api('GET', `/api/v1/purchases/${randomUUID()}`, owner)).status).toBe(404);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('central error handler', () => {
    it('answers for async handlers and middleware that throw, without details', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const router = createRouter();
      router.get('/bug', async () => {
        throw new Error('secret detail');
      });
      router.get('/db', async () => {
        throw Object.assign(new Error('secret detail'), { code: '57P01' });
      });
      router.use('/guarded', async () => {
        throw new Error('secret detail');
      });
      const mini = express().use(router).use(errorHandler).listen(0);
      await once(mini, 'listening');
      const url = `http://127.0.0.1:${(mini.address() as net.AddressInfo).port}`;
      try {
        for (const p of ['/bug', '/guarded']) {
          const r = await call(url, 'GET', p);
          expect(r.status).toBe(500);
          expect(r.body).toEqual({ error: 'INTERNAL_ERROR', message: 'An unexpected error occurred' });
        }
        expectUnavailable(await call(url, 'GET', '/db'));
      } finally {
        await new Promise<void>((resolve) => mini.close(() => resolve()));
      }
    });

    it('a body that is not JSON is a 400 in JSON', async () => {
      const res = await fetch(`${baseUrl}/api/v1/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"username":' });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'BAD_REQUEST', message: 'The request could not be read' });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('health endpoints', () => {
    it('answer without a login and without details', async () => {
      const alive = await api('GET', '/health');
      expect([alive.status, alive.body]).toEqual([200, { status: 'ok' }]);
      const ready = await api('GET', '/health/ready');
      expect([ready.status, ready.body]).toEqual([200, { status: 'ready' }]);
    });

    it('without a database: alive, but not ready', async () => {
      const release = await exhaustPool();
      try {
        const [alive, ready] = await Promise.all([api('GET', '/health'), api('GET', '/health/ready')]);
        expect([alive.status, alive.body]).toEqual([200, { status: 'ok' }]);
        expect([ready.status, ready.body]).toEqual([503, { status: 'unavailable' }]);
        expect(ready.retryAfter).toBe('5');
      } finally {
        release();
      }
      expect((await api('GET', '/health/ready')).status).toBe(200);
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('pool settings', () => {
    it('sets the limits on the server side of each connection and keeps the Colombo time zone', async () => {
      const r = await pool.query(
        `SELECT name, setting, source FROM pg_settings
         WHERE name IN ('TimeZone', 'statement_timeout', 'idle_in_transaction_session_timeout') ORDER BY lower(name)`
      );
      expect(r.rows).toEqual([
        { name: 'idle_in_transaction_session_timeout', setting: '60000', source: 'client' },
        { name: 'statement_timeout', setting: '30000', source: 'client' },
        { name: 'TimeZone', setting: 'Asia/Colombo', source: 'client' }
      ]);
      expect(pool.options).toMatchObject({ max: POOL_MAX, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
    });
  });

  // ---------------------------------------------------------------------------------------------
  describe('the real server process', () => {
    /** `npm run dev` / `npm start` without the watcher, with its output collected. */
    function start(file: string, env: Record<string, string> = {}) {
      const child = spawn(process.execPath, ['--import', 'tsx', file], {
        cwd: API_DIR,
        env: { ...process.env, VITEST: '', NODE_ENV: 'development', ...env }
      });
      const out = { text: '' };
      child.stdout!.on('data', (d) => (out.text += d));
      child.stderr!.on('data', (d) => (out.text += d));
      return { child, out };
    }
    const stop = async (child: ChildProcess) => {
      if (child.exitCode !== null) return;
      child.kill();
      await once(child, 'exit');
    };

    it('survives an outage (open connections cut, new ones hanging) and works again afterwards', async () => {
      // A proxy in front of PostgreSQL that can go silent.
      const target = new URL(process.env.DATABASE_URL!);
      const sockets = new Set<net.Socket>();
      let down = false;
      const proxy = net.createServer((socket) => {
        sockets.add(socket);
        socket.on('error', () => undefined).on('close', () => sockets.delete(socket));
        if (down) return; // accepted, never answered
        const upstream = net.connect(Number(target.port || 5432), target.hostname);
        upstream.on('error', () => socket.destroy()).on('close', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
        socket.pipe(upstream).pipe(socket);
      });
      const url = new URL(target);
      url.hostname = '127.0.0.1';
      url.port = String(await listen(proxy));
      const free = net.createServer();
      const port = await listen(free);
      free.close();
      await once(free, 'close');

      const { child, out } = start('src/index.ts', { PORT: String(port), DATABASE_URL: url.toString(), DB_CONNECTION_TIMEOUT_MS: '1500' });
      const base = `http://127.0.0.1:${port}`;
      try {
        await vi.waitFor(async () => expect((await call(base, 'GET', '/health/ready')).status, out.text).toBe(200), { timeout: 25000, interval: 200 });
        expect((await call(base, 'GET', '/api/v1/products', owner)).status).toBe(200);

        down = true;
        sockets.forEach((s) => s.destroy());
        const answers = await Promise.all([
          call(base, 'GET', '/api/v1/products', owner),
          call(base, 'POST', '/api/v1/auth/refresh'),
          call(base, 'POST', '/api/v1/sales', cashier, saleBody()),
          call(base, 'POST', '/api/v1/purchases', owner, purchaseBody()),
          call(base, 'GET', '/api/internal/reports/monthly?month=2025-03', AGENT_TOKEN)
        ]);
        // No cookie: refresh is refused before it needs the database.
        expect(answers.map((r) => r.status)).toEqual([503, 401, 503, 503, 503]);
        expect((await call(base, 'GET', '/health')).status).toBe(200);
        expect((await call(base, 'GET', '/health/ready')).status).toBe(503);
        expect(child.exitCode, out.text).toBeNull();

        down = false;
        sockets.forEach((s) => s.destroy());
        await vi.waitFor(async () => expect((await call(base, 'GET', '/health/ready')).status).toBe(200), { timeout: 5000 });
        expect((await call(base, 'GET', '/api/v1/products', owner)).status).toBe(200);
        expect(out.text).not.toMatch(/unhandledRejection|uncaughtException/);
      } finally {
        await stop(child);
        sockets.forEach((s) => s.destroy());
        proxy.close();
      }
    });

    it('logs a lost promise and keeps running; logs an uncaught exception and exits with 1', async () => {
      const { child, out } = start('test/fixtures/process-guards-child.ts');
      const [code] = await once(child, 'close');
      expect(code, out.text).toBe(1);
      expect(out.text).toMatch(/\[unhandledRejection\].*"message":"lost promise"/);
      expect(out.text).toContain('still running after the lost promise');
      expect(out.text).toMatch(/\[uncaughtException\].*"message":"broken state"/);
      expect(out.text).not.toContain('must not be reached');
    });
  });
});
