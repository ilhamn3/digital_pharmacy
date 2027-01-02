import { PoolClient } from 'pg';
import { isDatabaseUnavailable } from '../utils/db-errors.js';
import { pool } from './pool.js';

/**
 * The only place in the API that takes a connection out of the pool (checked by
 * test/db_resilience.test.ts). Every failure comes back as a rejected promise the caller can catch.
 *
 * - The connection is always returned, and a transaction left open is always rolled back first.
 * - A connection that broke, or could not be rolled back, is closed instead of being reused.
 * - While a connection is checked out, pg-pool does not listen for its 'error' event. Without the
 *   listener here, the database closing it between two queries would end the whole process.
 */
export async function withClient<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  const onError = (err: Error) => {
    broken = err;
    console.error('PostgreSQL connection lost while in use:', err.message);
  };
  client.on('error', onError);

  try {
    return await work(client);
  } catch (err) {
    if (isDatabaseUnavailable(err)) broken ??= err as Error;
    throw err;
  } finally {
    if (!broken && inTransaction(client)) {
      try {
        await client.query('ROLLBACK');
      } catch (err) {
        broken = err as Error;
      }
    }
    client.release(broken);
    client.off('error', onError);
  }
}

/** 'I' = idle; 'T' / 'E' = inside an open / failed transaction (from the server's last message). */
function inTransaction(client: PoolClient): boolean {
  const status = (client as unknown as { getTransactionStatus(): string | null }).getTransactionStatus();
  return status === 'T' || status === 'E';
}

/**
 * Runs `work` inside a transaction. If it throws, the transaction is rolled back and the error is
 * passed on.
 *
 * `work` must run `COMMIT` itself, as its last statement, BEFORE it sends the response: the client
 * must never be told "saved" before it is. To stop early it runs `ROLLBACK` and then answers.
 * Anything still open when `work` returns is rolled back, never committed by accident.
 */
export function withTransaction<T>(
  work: (client: PoolClient) => Promise<T>,
  options: { readOnly?: boolean } = {}
): Promise<T> {
  return withClient(async (client) => {
    await client.query(options.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    return work(client);
  });
}
