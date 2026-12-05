/**
 * The API must never serve production from a database that holds generated dev
 * sales history (db/seeds/sales-history.ts writes a marker row to `settings`).
 */
import { describe, it, expect, afterAll } from 'vitest';
import { pool, assertNoDevSeedInProduction, DEV_SEED_MARKER_KEY } from '../src/db/pool.js';
import { SALES_HISTORY_MARKER_KEY } from '../../../db/seeds/sales-history';

describe('Production boot guard: generated dev sales history', () => {
  afterAll(async () => {
    await pool.end();
  });

  it('uses the same marker key as the seed', () => {
    expect(DEV_SEED_MARKER_KEY).toBe(SALES_HISTORY_MARKER_KEY);
  });

  it('allows production boot on a database without the marker', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`UPDATE settings SET key = key || '_hidden' WHERE key = $1`, [DEV_SEED_MARKER_KEY]);
      await expect(assertNoDevSeedInProduction(client, 'production')).resolves.toEqual({ markerPresent: false });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('refuses production boot when the marker exists, and only reports it elsewhere', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO settings (key, value, description) VALUES ($1, '{"seed": 1}', 'test marker')
         ON CONFLICT (key) DO NOTHING`,
        [DEV_SEED_MARKER_KEY]
      );
      await expect(assertNoDevSeedInProduction(client, 'production')).rejects.toThrow(/generated dev sales history/);
      await expect(assertNoDevSeedInProduction(client, 'development')).resolves.toEqual({ markerPresent: true });
      await expect(assertNoDevSeedInProduction(client, 'test')).resolves.toEqual({ markerPresent: true });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
