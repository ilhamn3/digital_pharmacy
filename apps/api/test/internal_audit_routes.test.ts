import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { Server } from 'http';
import { randomUUID } from 'crypto';
import { app } from '../src/index.js';
import { pool } from '../src/db/pool.js';

const TEST_TOKEN = 'test_agent_service_token_at_least_32_characters_long_0001';

describe('Phase 3 Ch.6: POST /api/internal/audit', () => {
  let server: Server;
  let baseUrl = '';
  let originalToken: string | undefined;

  beforeAll(async () => {
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    originalToken = process.env.AGENT_SERVICE_TOKEN;
    process.env.AGENT_SERVICE_TOKEN = TEST_TOKEN;
  });

  afterEach(() => {
    if (originalToken === undefined) delete process.env.AGENT_SERVICE_TOKEN;
    else process.env.AGENT_SERVICE_TOKEN = originalToken;
  });

  async function postAudit(body: unknown, token?: string) {
    const res = await fetch(`${baseUrl}/api/internal/audit`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token !== undefined ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify(body)
    });
    const json = (await res.json()) as any;
    return { status: res.status, body: json };
  }

  it('rejects requests when AGENT_SERVICE_TOKEN is unset/short (503) or invalid (401)', async () => {
    process.env.AGENT_SERVICE_TOKEN = 'too-short';
    const disabled = await postAudit({ action: 'REPORT_GENERATED', entityId: randomUUID() }, 'too-short');
    expect(disabled.status).toBe(503);
    expect(disabled.body.error).toBe('INTERNAL_API_DISABLED');

    process.env.AGENT_SERVICE_TOKEN = TEST_TOKEN;
    const missing = await postAudit({ action: 'REPORT_GENERATED', entityId: randomUUID() });
    expect(missing.status).toBe(401);

    const wrong = await postAudit({ action: 'REPORT_GENERATED', entityId: randomUUID() }, 'wrong_token_of_sufficient_length_12345');
    expect(wrong.status).toBe(401);
  });

  it('rejects non-report actions and unknown fields with 400', async () => {
    const disallowed = await postAudit({ action: 'SALE_CREATED', entityId: randomUUID() }, TEST_TOKEN);
    expect(disallowed.status).toBe(400);
    expect(disallowed.body.error).toBe('VALIDATION_ERROR');

    const extraField = await postAudit(
      { action: 'REPORT_SENT', entityId: randomUUID(), userId: randomUUID() },
      TEST_TOKEN
    );
    expect(extraField.status).toBe(400);
  });

  it('records REPORT_GENERATED, REPORT_SENT, and REPORT_SEND_FAILED into audit_logs and redacts secrets', async () => {
    const entityId = randomUUID();

    for (const action of ['REPORT_GENERATED', 'REPORT_SENT', 'REPORT_SEND_FAILED'] as const) {
      const res = await postAudit(
        {
          action,
          entity: 'report_log',
          entityId,
          details: {
            periodMonth: '2026-11',
            recipientCount: 2,
            apiKey: 're_super_secret_should_be_redacted'
          }
        },
        TEST_TOKEN
      );
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body).toEqual({
        recorded: true,
        action,
        entity: 'report_log',
        entityId
      });
    }

    const rows = await pool.query(
      `SELECT user_id, action, entity, entity_id, after_state
       FROM audit_logs
       WHERE entity_id = $1
       ORDER BY created_at ASC`,
      [entityId]
    );
    expect(rows.rows).toHaveLength(3);
    expect(rows.rows.map((r) => r.action)).toEqual(['REPORT_GENERATED', 'REPORT_SENT', 'REPORT_SEND_FAILED']);
    for (const row of rows.rows) {
      expect(row.user_id).toBeNull();
      expect(row.entity).toBe('report_log');
      expect(row.after_state.caller).toBe('agent-service');
      expect(row.after_state.apiKey).toBe('[REDACTED]');
    }
  });
});
