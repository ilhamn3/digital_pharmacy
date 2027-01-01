import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createHash, randomUUID } from 'crypto';
import pg from 'pg';
import { withReportRecipients } from './fixtures/report-recipients.js';

function buildAgentTestUrl(): string {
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

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

describe('Phase 3 Ch.2: report_logs schema, report_recipients setting, and pharmacy_agent role', () => {
  let agentClient: pg.Client;

  beforeAll(async () => {
    agentClient = new pg.Client({ connectionString: buildAgentTestUrl() });
    await agentClient.connect();

    const who = await agentClient.query(`SELECT current_user AS u, current_database() AS d`);
    expect(who.rows[0].u).toBe('pharmacy_agent');
    expect(who.rows[0].d).toBe('pharmacy_test');
  });

  afterAll(async () => {
    if (agentClient) await agentClient.end();
  });

  it('allows pharmacy_agent to SELECT report_recipients from settings (seeded as empty array)', async () => {
    const res = await withReportRecipients(() =>
      agentClient.query(`SELECT key, value FROM settings WHERE key = 'report_recipients'`)
    );
    expect(res.rows).toHaveLength(1);
    expect(res.rows[0].value).toEqual([]);
  });

  it('forbids pharmacy_agent from INSERT, UPDATE, or DELETE on settings', async () => {
    await expect(
      agentClient.query(`INSERT INTO settings (key, value) VALUES ('agent_probe', '{}'::jsonb)`)
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      agentClient.query(`UPDATE settings SET value = '["x@example.com"]'::jsonb WHERE key = 'report_recipients'`)
    ).rejects.toMatchObject({ code: '42501' });

    await expect(
      agentClient.query(`DELETE FROM settings WHERE key = 'report_recipients'`)
    ).rejects.toMatchObject({ code: '42501' });
  });

  it('allows pharmacy_agent to INSERT, SELECT, and UPDATE report_logs, but forbids DELETE', async () => {
    const recipients = ['owner@pharmacy.lk'];
    const hash = sha256(`${randomUUID()}:${recipients.join(',')}`);

    const ins = await agentClient.query(
      `INSERT INTO report_logs (period_month, status, recipients, recipients_hash, llm_model, token_usage)
       VALUES ($1, 'pending', $2::jsonb, $3, 'claude-opus-5-5', '{"input": 1200, "output": 450}'::jsonb)
       RETURNING id, status, fallback_used, forced, is_test`,
      ['2026-08-01', JSON.stringify(recipients), hash]
    );
    expect(ins.rows).toHaveLength(1);
    const id = ins.rows[0].id;
    expect(ins.rows[0].status).toBe('pending');
    expect(ins.rows[0].fallback_used).toBe(false);
    expect(ins.rows[0].forced).toBe(false);
    expect(ins.rows[0].is_test).toBe(false);

    const upd = await agentClient.query(
      `UPDATE report_logs
       SET status = 'generated', validation_passed = TRUE, pdf_path_or_hash = 'sha256:abc123'
       WHERE id = $1
       RETURNING status, validation_passed, pdf_path_or_hash`,
      [id]
    );
    expect(upd.rows[0]).toEqual({
      status: 'generated',
      validation_passed: true,
      pdf_path_or_hash: 'sha256:abc123'
    });

    await expect(agentClient.query(`DELETE FROM report_logs WHERE id = $1`, [id])).rejects.toMatchObject({
      code: '42501'
    });
  });

  it('enforces report_logs constraints and partial unique index on (period_month, recipients_hash)', async () => {
    const hash = sha256(`unique-check:${randomUUID()}`);

    // Rejects non-first-of-month period_month
    await expect(
      agentClient.query(
        `INSERT INTO report_logs (period_month, status, recipients, recipients_hash)
         VALUES ('2026-09-15', 'pending', '[]'::jsonb, $1)`,
        [hash]
      )
    ).rejects.toMatchObject({ code: '23514' });

    // Rejects invalid status
    await expect(
      agentClient.query(
        `INSERT INTO report_logs (period_month, status, recipients, recipients_hash)
         VALUES ('2026-09-01', 'invalid_status', '[]'::jsonb, $1)`,
        [hash]
      )
    ).rejects.toMatchObject({ code: '23514' });

    // Multiple failed rows and multiple test sent rows for the same (period_month, recipients_hash) are allowed
    await agentClient.query(
      `INSERT INTO report_logs (period_month, status, recipients, recipients_hash, error)
       VALUES ('2026-09-01', 'failed', '["a@b.lk"]'::jsonb, $1, 'timeout 1'),
              ('2026-09-01', 'failed', '["a@b.lk"]'::jsonb, $1, 'timeout 2')`,
      [hash]
    );
    await agentClient.query(
      `INSERT INTO report_logs (period_month, status, recipients, recipients_hash, is_test, sent_at)
       VALUES ('2026-09-01', 'sent', '["a@b.lk"]'::jsonb, $1, TRUE, NOW()),
              ('2026-09-01', 'sent', '["a@b.lk"]'::jsonb, $1, TRUE, NOW())`,
      [hash]
    );

    // First non-test sent row succeeds
    await agentClient.query(
      `INSERT INTO report_logs (period_month, status, recipients, recipients_hash, is_test, sent_at)
       VALUES ('2026-09-01', 'sent', '["a@b.lk"]'::jsonb, $1, FALSE, NOW())`,
      [hash]
    );

    // Duplicate non-test sent row for same (period_month, recipients_hash) fails with unique_violation (23505)
    await expect(
      agentClient.query(
        `INSERT INTO report_logs (period_month, status, recipients, recipients_hash, is_test, sent_at)
         VALUES ('2026-09-01', 'sent', '["a@b.lk"]'::jsonb, $1, FALSE, NOW())`,
        [hash]
      )
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('denies pharmacy_agent access to all core POS tables (sales, stock_movements, batches, etc.)', async () => {
    const forbiddenTables = [
      'sales',
      'sale_items',
      'stock_movements',
      'batches',
      'products',
      'customers',
      'customer_ledger',
      'suppliers',
      'supplier_ledger',
      'purchases',
      'users',
      'audit_logs'
    ];

    for (const table of forbiddenTables) {
      await expect(
        agentClient.query(`SELECT 1 FROM ${table} LIMIT 1`),
        `SELECT on ${table} should be denied`
      ).rejects.toMatchObject({ code: '42501' });
    }

    // Explicitly test write attempts on core POS tables
    await expect(agentClient.query(`INSERT INTO sales DEFAULT VALUES`)).rejects.toMatchObject({
      code: '42501'
    });

    await expect(agentClient.query(`INSERT INTO stock_movements DEFAULT VALUES`)).rejects.toMatchObject({
      code: '42501'
    });

    await expect(agentClient.query(`UPDATE batches SET current_quantity = 999`)).rejects.toMatchObject({
      code: '42501'
    });

    await expect(agentClient.query(`INSERT INTO audit_logs DEFAULT VALUES`)).rejects.toMatchObject({
      code: '42501'
    });

    await expect(agentClient.query(`DELETE FROM sales`)).rejects.toMatchObject({
      code: '42501'
    });
  });
});
