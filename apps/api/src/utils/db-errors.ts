/**
 * Tells "the database cannot be reached or has no free connection" apart from every other error.
 * Only the first kind is worth answering with "try again in a moment" (503). A constraint violation,
 * a deadlock, a bad query or a statement timeout is NOT in this list and is handled as before.
 */

/** Node network errors raised while talking to PostgreSQL. */
const NETWORK_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN'
]);

const SQLSTATES = new Set([
  '53300', // too_many_connections
  '57P01', // admin_shutdown (server stopping, or pg_terminate_backend)
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now (server starting up)
  '57P05', // idle_session_timeout
  '25P03' // idle_in_transaction_session_timeout (the server closed the connection)
]);

/** pg and pg-pool report these with a message only, no code. */
const MESSAGES = new Set([
  'timeout exceeded when trying to connect', // pool exhausted: no connection was returned in time
  'timeout expired',
  'Connection terminated due to connection timeout',
  'Connection terminated unexpectedly',
  'Connection terminated',
  'Client has encountered a connection error and is not queryable',
  'Client was closed and is not queryable'
]);

export function isDatabaseUnavailable(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string') {
    // Class 08 = connection exceptions.
    return NETWORK_CODES.has(code) || SQLSTATES.has(code) || /^08[0-9A-Z]{3}$/.test(code);
  }
  return MESSAGES.has(err.message);
}

/**
 * For `lookup().catch(nullUnlessUnavailable)`: a failed lookup counts as "nothing found", except when
 * the database is unreachable. Then the answer is unknown, and the request must end as a 503.
 */
export function nullUnlessUnavailable(err: unknown): null {
  if (isDatabaseUnavailable(err)) throw err;
  return null;
}
