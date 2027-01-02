import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http, { Server } from 'http';
import { randomUUID } from 'crypto';
import pg from 'pg';
import { app } from '../src/index.js';
import { pool } from '../src/db/pool.js';
import {
  expirySendNowLimiter,
  expirySendTestLimiter,
  sendNowLimiter,
  sendTestLimiter
} from '../src/routes/report-jobs.routes.js';
import { withReportRecipients } from './fixtures/report-recipients.js';

const TEST_SERVICE_TOKEN = 'test_agent_service_token_for_report_jobs_ch8_12345';

function buildAgentDbUrl(): string {
  const base =
    process.env.DATABASE_URL ||
    process.env.MIGRATION_DATABASE_URL ||
    'postgres://postgres:postgres@localhost:5433/pharmacy_test';
  const url = new URL(base);
  url.username = 'pharmacy_agent';
  url.password = process.env.AGENT_DB_PASSWORD || 'pharmacy_agent_pass';
  url.pathname = '/pharmacy_test';
  return url.toString();
}

describe('Phase 3 Ch.8: /api/v1/report-jobs owner-only proxy routes', () => {
  let apiServer: Server;
  let apiBaseUrl = '';
  let agentServer: Server;
  let agentBaseUrl = '';
  let agentDb: pg.Client;

  const tokens = { owner: '', pharmacist: '', cashier: '' };
  type Role = keyof typeof tokens;

  const agentCalls: Array<{ method: string; url: string; auth: string | undefined; body: any }> = [];
  let nextAgentOverride: { status: number; body: unknown } | null = null;
  let savedAgentUrl: string | undefined;
  let savedServiceToken: string | undefined;
  let ownerId = '';
  let originalAdminEmail: string | null = null;

  async function apiReq(
    method: string,
    path: string,
    role: Role,
    options: { body?: unknown; headers?: Record<string, string> } = {}
  ) {
    const res = await fetch(`${apiBaseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${tokens[role]}`,
        ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {})
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined
    });
    const contentType = res.headers.get('content-type') || '';
    if (contentType.includes('application/pdf')) {
      const buf = Buffer.from(await res.arrayBuffer());
      return { status: res.status, contentType, buffer: buf, body: null as any };
    }
    const json = await res.json().catch(() => null);
    return { status: res.status, contentType, buffer: null as Buffer | null, body: json };
  }

  beforeAll(async () => {
    // 1. Start mock Python agent server
    agentServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let parsedBody: any = null;
        try {
          parsedBody = rawBody ? JSON.parse(rawBody) : null;
        } catch {
          parsedBody = rawBody;
        }
        agentCalls.push({
          method: req.method || '',
          url: req.url || '',
          auth: req.headers.authorization,
          body: parsedBody
        });

        if (nextAgentOverride) {
          const override = nextAgentOverride;
          nextAgentOverride = null;
          res.writeHead(override.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(override.body));
          return;
        }

        if (req.url?.startsWith('/reports/') && req.url.endsWith('/pdf')) {
          res.writeHead(200, { 'Content-Type': 'application/pdf' });
          res.end(Buffer.from('%PDF-1.4\n% mock agent pdf\n%%EOF\n', 'utf8'));
          return;
        }
        if (req.url === '/jobs/monthly') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'sent',
              period_month: parsedBody?.month || '2026-11',
              report_log_id: randomUUID(),
              forced: Boolean(parsedBody?.force),
              fallback_used: false,
              recipient_count: 2
            })
          );
          return;
        }
        if (req.url === '/jobs/test') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'sent',
              period_month: parsedBody?.month || '2026-11',
              report_log_id: randomUUID(),
              is_test: true,
              recipient_count: 1
            })
          );
          return;
        }
        if (req.url === '/jobs/expiry-alerts') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'sent',
              week_key: '2027-W01',
              as_of: '2027-01-01',
              total_items: 2,
              is_test: false,
              forced: Boolean(parsedBody?.force),
              recipient_count: 2
            })
          );
          return;
        }
        if (req.url === '/jobs/expiry-alerts/test') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'sent',
              week_key: '2027-W01',
              as_of: '2027-01-01',
              total_items: 2,
              is_test: true,
              forced: true,
              recipient_count: 1
            })
          );
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'NOT_FOUND' }));
      });
    });

    await new Promise<void>((resolve) => {
      agentServer.listen(0, '127.0.0.1', () => {
        agentBaseUrl = `http://127.0.0.1:${(agentServer.address() as any).port}`;
        resolve();
      });
    });

    // 2. Start Node API server
    await new Promise<void>((resolve) => {
      apiServer = app.listen(0, '127.0.0.1', () => {
        apiBaseUrl = `http://127.0.0.1:${(apiServer.address() as any).port}`;
        resolve();
      });
    });

    // 3. Connect as pharmacy_agent for inserting report_logs fixtures
    agentDb = new pg.Client({ connectionString: buildAgentDbUrl() });
    await agentDb.connect();

    // 4. Login as owner, pharmacist, cashier
    const login = async (username: string) => {
      const res = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'password123' })
      });
      const body = (await res.json()) as any;
      expect(res.status, JSON.stringify(body)).toBe(200);
      return body.accessToken as string;
    };
    tokens.owner = await login('admin');
    tokens.pharmacist = await login('pharmacist');
    tokens.cashier = await login('cashier');

    // Save the admin email so this suite leaves the shared test DB clean for other suites
    const origEmail = await pool.query(`SELECT id, email FROM users WHERE username = 'admin'`);
    ownerId = origEmail.rows[0].id;
    originalAdminEmail = origEmail.rows[0]?.email ?? null;

    // Ensure admin has an email configured for /send-test
    await pool.query(`UPDATE users SET email = 'owner@pharmacy.lk' WHERE username = 'admin' AND email IS NULL`);
  });

  afterAll(async () => {
    await pool.query(`UPDATE users SET email = $1 WHERE username = 'admin'`, [originalAdminEmail]);
    if (agentDb) await agentDb.end();
    if (apiServer) await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    if (agentServer) await new Promise<void>((resolve) => agentServer.close(() => resolve()));
  });

  beforeEach(async () => {
    // The limiters count per user for 10 minutes, so requests made by one test would use up the
    // allowance of the next. Every test starts from zero; the limit itself is untouched.
    await sendNowLimiter.resetKey(`report_send_now_${ownerId}`);
    await sendTestLimiter.resetKey(`report_send_test_${ownerId}`);
    await expirySendNowLimiter.resetKey(`expiry_alert_send_now_${ownerId}`);
    await expirySendTestLimiter.resetKey(`expiry_alert_send_test_${ownerId}`);
    savedAgentUrl = process.env.AGENT_INTERNAL_URL;
    savedServiceToken = process.env.AGENT_SERVICE_TOKEN;
    process.env.AGENT_INTERNAL_URL = agentBaseUrl;
    process.env.AGENT_SERVICE_TOKEN = TEST_SERVICE_TOKEN;
    agentCalls.length = 0;
    nextAgentOverride = null;
  });

  afterEach(() => {
    if (savedAgentUrl === undefined) delete process.env.AGENT_INTERNAL_URL;
    else process.env.AGENT_INTERNAL_URL = savedAgentUrl;
    if (savedServiceToken === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = savedServiceToken;
  });

  it('denies cashier and pharmacist with 403 on every /api/v1/report-jobs endpoint (AC #8)', async () => {
    const fakeId = randomUUID();
    const routes: Array<[string, string, unknown?]> = [
      ['GET', '/api/v1/report-jobs/report-recipients'],
      ['PUT', '/api/v1/report-jobs/report-recipients', { recipients: ['a@b.lk'] }],
      ['GET', '/api/v1/report-jobs/report-logs'],
      ['GET', `/api/v1/report-jobs/report-logs/${fakeId}/pdf`],
      ['POST', '/api/v1/report-jobs/send-now', { month: '2026-11', force: false }],
      ['POST', '/api/v1/report-jobs/send-test', { month: '2026-11' }],
      ['POST', '/api/v1/report-jobs/expiry-alerts/send-now', { force: false }],
      ['POST', '/api/v1/report-jobs/expiry-alerts/send-test']
    ];

    for (const role of ['cashier', 'pharmacist'] as const) {
      for (const [method, path, body] of routes) {
        const res = await apiReq(method, path, role, { body });
        expect(res.status, `${role} ${method} ${path}`).toBe(403);
      }
    }
    expect(agentCalls).toHaveLength(0);
  });

  it('lets owner read and update report_recipients with Zod validation and REPORT_RECIPIENTS_CHANGED audit', async () => {
    await withReportRecipients(async () => {
      const getRes = await apiReq('GET', '/api/v1/report-jobs/report-recipients', 'owner');
      expect(getRes.status).toBe(200);
      expect(Array.isArray(getRes.body.recipients)).toBe(true);

      // Invalid email rejected with 400
      const badRes = await apiReq('PUT', '/api/v1/report-jobs/report-recipients', 'owner', {
        body: { recipients: ['not-an-email'] }
      });
      expect(badRes.status).toBe(400);

      // Valid emails normalized, deduplicated, and audited
      const putRes = await apiReq('PUT', '/api/v1/report-jobs/report-recipients', 'owner', {
        body: { recipients: ['Owner@Pharmacy.LK', 'partner@pharmacy.lk', 'owner@pharmacy.lk'] }
      });
      expect(putRes.status).toBe(200);
      expect(putRes.body.recipients).toEqual(['owner@pharmacy.lk', 'partner@pharmacy.lk']);

      const auditRes = await pool.query(
        `SELECT action, entity, entity_id, after_state
         FROM audit_logs
         WHERE action = 'REPORT_RECIPIENTS_CHANGED'
         ORDER BY created_at DESC
         LIMIT 1`
      );
      expect(auditRes.rows).toHaveLength(1);
      expect(auditRes.rows[0].entity).toBe('settings');
      expect(auditRes.rows[0].entity_id).toBe('report_recipients');
      expect(auditRes.rows[0].after_state.recipients).toEqual(['owner@pharmacy.lk', 'partner@pharmacy.lk']);
    });
  });

  it('lets owner view paginated report_logs (including latestFailed) and stream PDFs from the agent', async () => {
    const sentRes = await agentDb.query(
      `INSERT INTO report_logs
         (period_month, status, recipients, recipients_hash, llm_model, validation_passed, fallback_used, pdf_path_or_hash, sent_at)
       VALUES ('2026-05-01', 'sent', '["owner@pharmacy.lk"]'::jsonb, $1, 'gemini-3.5-flash-lite', TRUE, FALSE, '2026-05/test.pdf|sha256:abc', NOW())
       RETURNING id`,
      [randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')]
    );
    const sentId: string = sentRes.rows[0].id;

    // Insert a failed run for 2026-06, then a LATER successful run for a DIFFERENT month (2026-04).
    // 2026-06 must STILL remain in failedMonths / latestFailed because 2026-06 itself never succeeded.
    await agentDb.query(
      `INSERT INTO report_logs
         (period_month, status, recipients, recipients_hash, fallback_used, error, created_at)
       VALUES ('2026-06-01', 'failed', '["owner@pharmacy.lk"]'::jsonb, $1, TRUE, 'Resend returned HTTP 503', NOW() - INTERVAL '2 minutes')`,
      [randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')]
    );
    await agentDb.query(
      `INSERT INTO report_logs
         (period_month, status, recipients, recipients_hash, llm_model, validation_passed, fallback_used, sent_at, created_at)
       VALUES ('2026-04-01', 'sent', '["owner@pharmacy.lk"]'::jsonb, $1, 'gemini-3.5-flash-lite', TRUE, FALSE, NOW(), NOW())`,
      [randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')]
    );

    const listRes = await apiReq('GET', '/api/v1/report-jobs/report-logs?page=1&limit=10', 'owner');
    expect(listRes.status).toBe(200);
    expect(listRes.body.logs.length).toBeGreaterThanOrEqual(3);
    expect(listRes.body.pagination.page).toBe(1);
    expect(listRes.body.latestFailed).not.toBeNull();
    expect(listRes.body.latestFailed.periodMonth).toBe('2026-06');
    expect(listRes.body.failedMonths.map((f: any) => f.periodMonth)).toContain('2026-06');

    const pdfRes = await apiReq('GET', `/api/v1/report-jobs/report-logs/${sentId}/pdf`, 'owner');
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.contentType).toContain('application/pdf');
    expect(pdfRes.buffer?.toString('utf8')).toContain('%PDF-1.4');
    expect(agentCalls[0].url).toBe(`/reports/${sentId}/pdf`);
    expect(agentCalls[0].auth).toBe(`Bearer ${TEST_SERVICE_TOKEN}`);
  });

  it('normalizes FastAPI error details, maps agent 401 to 502, and adds message for 409/404/503', async () => {
    // FastAPI 400 with `detail` -> normalized `{ error, message }`
    nextAgentOverride = { status: 400, body: { detail: "period_month '2099-01' cannot be in the future." } };
    const r400 = await apiReq('POST', '/api/v1/report-jobs/send-now', 'owner', {
      body: { month: '2099-01', force: false }
    });
    expect(r400.status).toBe(400);
    expect(r400.body.error).toBe('VALIDATION_ERROR');
    expect(r400.body.message).toContain('cannot be in the future');

    // Agent 409 (skipped_locked with no message) -> normalized with clear message
    nextAgentOverride = { status: 409, body: { status: 'skipped_locked', period_month: '2026-10' } };
    const r409 = await apiReq('POST', '/api/v1/report-jobs/send-now', 'owner', {
      body: { month: '2026-10', force: false }
    });
    expect(r409.status).toBe(409);
    expect(r409.body.error).toBe('REPORT_JOB_LOCKED');
    expect(r409.body.message).toContain('already in progress');

    // Agent 503 with FastAPI `detail` -> normalized message
    nextAgentOverride = { status: 503, body: { detail: 'Report service is not configured.' } };
    const r503 = await apiReq('POST', '/api/v1/report-jobs/send-now', 'owner', {
      body: { month: '2026-10', force: false }
    });
    expect(r503.status).toBe(503);
    expect(r503.body.error).toBe('AGENT_NOT_CONFIGURED');
    expect(r503.body.message).toBe('Report service is not configured.');

    // Agent 401 (bad AGENT_SERVICE_TOKEN) -> mapped to 502 AGENT_AUTH_ERROR so SPA does NOT refresh JWT
    nextAgentOverride = { status: 401, body: { detail: 'Invalid service token.' } };
    const r401 = await apiReq('POST', '/api/v1/report-jobs/send-now', 'owner', {
      body: { month: '2026-10', force: false }
    });
    expect(r401.status).toBe(502);
    expect(r401.body.error).toBe('AGENT_AUTH_ERROR');
    expect(r401.body.message).toContain('AGENT_SERVICE_TOKEN');
  });

  it('proxies send-now and send-test (using owner email) and enforces rate limit on send-now', async () => {
    // Send test uses owner's own email from users table
    const testRes = await apiReq('POST', '/api/v1/report-jobs/send-test', 'owner', {
      body: { month: '2026-11' }
    });
    expect(testRes.status).toBe(200);
    expect(testRes.body.is_test).toBe(true);
    expect(agentCalls[0].url).toBe('/jobs/test');
    expect(agentCalls[0].body.email).toContain('@');

    // Enforce rate limit: 3 allowed, 4th returns 429 RATE_LIMIT_EXCEEDED
    for (let i = 0; i < 3; i++) {
      const r = await apiReq('POST', '/api/v1/report-jobs/send-now', 'owner', {
        body: { month: '2026-11', force: i > 0 },
        headers: { 'x-enforce-rate-limit': 'true' }
      });
      expect(r.status, `attempt ${i + 1}`).toBe(200);
    }

    const r4 = await apiReq('POST', '/api/v1/report-jobs/send-now', 'owner', {
      body: { month: '2026-11', force: false },
      headers: { 'x-enforce-rate-limit': 'true' }
    });
    expect(r4.status).toBe(429);
    expect(r4.body.error).toBe('RATE_LIMIT_EXCEEDED');

    // Audit entries recorded with owner's userId, month, and force flag
    const sendTestAudit = await pool.query(
      `SELECT user_id, action, entity_id, after_state
       FROM audit_logs
       WHERE action = 'REPORT_SEND_TEST_TRIGGERED'
       ORDER BY created_at DESC
       LIMIT 1`
    );
    expect(sendTestAudit.rows).toHaveLength(1);
    expect(sendTestAudit.rows[0].user_id).toBe(ownerId);
    expect(sendTestAudit.rows[0].after_state.month).toBe('2026-11');
    expect(sendTestAudit.rows[0].after_state.reportType).toBe('monthly');

    const sendNowAudit = await pool.query(
      `SELECT user_id, action, entity_id, after_state
       FROM audit_logs
       WHERE action = 'REPORT_SEND_NOW_TRIGGERED'
       ORDER BY created_at DESC
       LIMIT 1`
    );
    expect(sendNowAudit.rows).toHaveLength(1);
    expect(sendNowAudit.rows[0].user_id).toBe(ownerId);
    expect(sendNowAudit.rows[0].after_state.month).toBe('2026-11');
    expect(sendNowAudit.rows[0].after_state.force).toBe(true);
  });

  it('proxies weekly expiry-alerts send-now and send-test and writes owner audit entries', async () => {
    const nowRes = await apiReq('POST', '/api/v1/report-jobs/expiry-alerts/send-now', 'owner', {
      body: { force: true }
    });
    expect(nowRes.status).toBe(200);
    expect(nowRes.body.week_key).toBe('2027-W01');
    expect(agentCalls[0].url).toBe('/jobs/expiry-alerts');
    expect(agentCalls[0].body.force).toBe(true);

    const testRes = await apiReq('POST', '/api/v1/report-jobs/expiry-alerts/send-test', 'owner');
    expect(testRes.status).toBe(200);
    expect(testRes.body.is_test).toBe(true);
    expect(agentCalls[1].url).toBe('/jobs/expiry-alerts/test');
    expect(agentCalls[1].body.email).toContain('@');

    const auditRes = await pool.query(
      `SELECT user_id, action, after_state
       FROM audit_logs
       WHERE action IN ('REPORT_SEND_NOW_TRIGGERED', 'REPORT_SEND_TEST_TRIGGERED')
         AND after_state->>'reportType' = 'expiry_alerts'
       ORDER BY created_at DESC
       LIMIT 2`
    );
    expect(auditRes.rows).toHaveLength(2);
    expect(auditRes.rows.every((r) => r.user_id === ownerId)).toBe(true);
  });

  it('outside the test environment the limit is always 3 per 10 minutes, for send-now and send-test separately', async () => {
    const savedNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      for (const path of ['send-now', 'send-test']) {
        const statuses: number[] = [];
        for (let i = 0; i < 4; i++) {
          const r = await apiReq('POST', `/api/v1/report-jobs/${path}`, 'owner', { body: { month: '2026-11' } });
          statuses.push(r.status);
        }
        expect(statuses, path).toEqual([200, 200, 200, 429]);
      }
      const res = await fetch(`${apiBaseUrl}/api/v1/report-jobs/send-now`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${tokens.owner}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ month: '2026-11' })
      });
      expect(res.headers.get('ratelimit-policy')).toBe('3;w=600');
    } finally {
      process.env.NODE_ENV = savedNodeEnv;
    }
  });
});
