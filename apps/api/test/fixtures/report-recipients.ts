import pg from 'pg';

/** Any fixed number: it only has to be the same for every test file that uses this helper. */
const LOCK_KEY = 8013_0001;

/**
 * Runs `work` while this test file is the only one using the `report_recipients` setting, then puts
 * the value back.
 *
 * The setting is a single row in the shared test database and vitest runs test files in parallel,
 * so one file could read the value while another had changed it. The lock belongs to this helper's
 * own connection: PostgreSQL drops it if the test process dies.
 */
export async function withReportRecipients<T>(work: () => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
    const before = await client.query(`SELECT value FROM settings WHERE key = 'report_recipients'`);
    try {
      return await work();
    } finally {
      await client.query(
        `UPDATE settings SET value = $1::jsonb WHERE key = 'report_recipients' AND value IS DISTINCT FROM $1::jsonb`,
        [JSON.stringify(before.rows[0]?.value ?? [])]
      );
    }
  } finally {
    await client.end();
  }
}
