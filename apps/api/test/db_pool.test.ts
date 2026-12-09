/**
 * The shared API pool sets the session timezone as a connection startup parameter.
 *
 * The test database also has `ALTER DATABASE ... SET timezone`, so `SHOW timezone` alone would pass
 * without the pool doing anything. `pg_settings.source = 'client'` proves the value came from the
 * pool's startup options, which production needs when its database has no such default.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { pool } from '../src/db/pool.js';

describe('API database pool', () => {
  afterAll(async () => {
    await pool.end();
  });

  it('opens connections in Asia/Colombo without an overlapping SET query', async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => warnings.push(`${w.name}: ${w.message}`);
    process.on('warning', onWarning);
    try {
      // This file's pool is fresh, so these queries open new connections.
      const [setting] = await Promise.all([
        pool.query(`SELECT setting, source FROM pg_settings WHERE name = 'TimeZone'`),
        pool.query('SELECT 1'),
        pool.query('SELECT 1')
      ]);
      expect(setting.rows[0]).toEqual({ setting: 'Asia/Colombo', source: 'client' });

      const local = await pool.query(`SELECT to_char(timestamptz '2024-02-14 19:00:00+00', 'YYYY-MM-DD HH24:MI') AS t`);
      expect(local.rows[0].t).toBe('2024-02-15 00:30');

      await new Promise((resolve) => setImmediate(resolve)); // warnings are emitted on the next tick
      expect(warnings.filter((w) => /already executing a query/.test(w))).toEqual([]);
    } finally {
      process.off('warning', onWarning);
    }
  });
});
