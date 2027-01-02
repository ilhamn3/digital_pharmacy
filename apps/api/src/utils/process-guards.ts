import { pool } from '../db/pool.js';

function report(event: string, reason: unknown) {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  console.error(
    `🚨 [${event}]`,
    JSON.stringify({
      event,
      time: new Date().toISOString(),
      pid: process.pid,
      uptimeSeconds: Math.round(process.uptime()),
      dbPool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
      code: (err as { code?: unknown }).code,
      message: err.message,
      stack: err.stack
    })
  );
}

/**
 * Last line of defence; no request should ever get here.
 * - unhandledRejection: a bug, but the process is intact. Log it loudly and keep serving.
 * - uncaughtException: the process state is unknown. Log it and exit, so Docker starts a clean one.
 */
export function installProcessGuards() {
  process.on('unhandledRejection', (reason) => report('unhandledRejection', reason));
  process.on('uncaughtException', (err) => {
    report('uncaughtException', err);
    process.exit(1);
  });
}
