import { pool } from '../db/pool.js';
import { createRouter } from '../utils/async-router.js';
import { DATABASE_RETRY_AFTER_SECONDS } from '../utils/http-errors.js';

/**
 * No login, and no details in the answer: both are meant for Docker and the reverse proxy.
 *
 * GET /health        200 while the process can answer. Never touches the database, so a database
 *                    outage does not get a healthy API restarted.
 * GET /health/ready  200 when the database answers, otherwise 503: "do not send me traffic yet".
 */
export const healthRouter = createRouter();

const READY_TIMEOUT_MS = 2000;

/** Simultaneous callers share one check, so this public endpoint cannot use up the pool. */
let check: Promise<boolean> | null = null;
function databaseAnswers(): Promise<boolean> {
  check ??= pool
    .query('SELECT 1')
    .then(() => true, () => false)
    .finally(() => {
      check = null;
    });
  return check;
}

healthRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

healthRouter.get('/', (_req, res) => res.json({ status: 'ok' }));

healthRouter.get('/ready', async (_req, res) => {
  let timer: NodeJS.Timeout | undefined;
  const tooLate = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
  });
  const ready = await Promise.race([databaseAnswers(), tooLate]);
  clearTimeout(timer);
  if (ready) return res.json({ status: 'ready' });
  res.setHeader('Retry-After', String(DATABASE_RETRY_AFTER_SECONDS));
  return res.status(503).json({ status: 'unavailable' });
});
