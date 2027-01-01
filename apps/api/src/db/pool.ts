import { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'path';
import { env } from '../config/env.js';

dotenv.config({ path: path.resolve(__dirname, '../../../../.env') });

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://pharmacy_app:pharmacy_app_pass@localhost:5433/pharmacy_pos',
  max: env.DB_POOL_MAX,
  idleTimeoutMillis: env.DB_IDLE_TIMEOUT_MS,
  // How long a request waits for a connection (a new one, or a free one from a full pool) before it
  // gets a 503.
  connectionTimeoutMillis: env.DB_CONNECTION_TIMEOUT_MS,
  // The server cancels a statement that runs too long, and closes a connection that leaves a
  // transaction open without doing anything, so neither can hold row locks for ever.
  statement_timeout: env.DB_STATEMENT_TIMEOUT_MS,
  idle_in_transaction_session_timeout: env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
  keepAlive: true,
  // Session timezone is a startup parameter, set by the server during the connection handshake.
  // A `SET timezone` from pool.on('connect') could not be awaited, so it overlapped the client's
  // first real query (pg deprecation warning; an error in pg@9).
  options: '-c timezone=Asia/Colombo',
});

pool.on('error', (err) => {
  console.error('Unexpected error on idle PostgreSQL client:', (err as { code?: string }).code ?? '', err.message);
});

/**
 * Startup security assertion:
 * Refuses to boot in production if the database connection role is a superuser or table owner.
 */
export async function assertAppRoleSecurity(dbPool: Pool = pool): Promise<{
  currentUser: string;
  isSuperuser: boolean;
  isTableOwner: boolean;
}> {
  const res = await dbPool.query(`
    SELECT 
      current_user AS db_user,
      COALESCE((SELECT usesuper FROM pg_user WHERE usename = current_user), false) AS is_superuser,
      EXISTS (
        SELECT 1 FROM pg_tables 
        WHERE schemaname = 'public' AND tableowner = current_user
      ) AS is_table_owner
  `);
  const row = res.rows[0];
  const isSuperuser = Boolean(row?.is_superuser);
  const isTableOwner = Boolean(row?.is_table_owner);
  const currentUser = String(row?.db_user || '');

  if (isSuperuser || isTableOwner) {
    const errorMsg = `Security Violation: API database connection role '${currentUser}' must not be a superuser or table owner. Connected role has is_superuser=${isSuperuser}, is_table_owner=${isTableOwner}. Connect as 'pharmacy_app'.`;
    if (process.env.NODE_ENV === 'production') {
      throw new Error(errorMsg);
    } else {
      console.warn(`[SECURITY WARNING] ${errorMsg}`);
    }
  }

  // Production security: refuse to boot if using default password from .env.example
  const dbUrl = process.env.DATABASE_URL || '';
  const appPass = process.env.APP_DB_PASSWORD || '';
  const isDefaultPassword = appPass === 'pharmacy_app_pass' || dbUrl.includes(':pharmacy_app_pass@');

  if (process.env.NODE_ENV === 'test') {
    const cleanUrl = dbUrl.split('?')[0];
    if (!cleanUrl.endsWith('_test')) {
      throw new Error(`[SECURITY] Refusing to run in test mode: DATABASE_URL must end with '_test'. Received: '${cleanUrl}'`);
    }
  }

  if (isDefaultPassword) {
    const passError = `Security Violation: Production database password must not use the default password from .env.example ('pharmacy_app_pass'). Please configure a strong, unique APP_DB_PASSWORD.`;
    if (process.env.NODE_ENV === 'production') {
      throw new Error(passError);
    } else {
      console.warn(`[SECURITY WARNING] ${passError}`);
    }
  }

  return { currentUser, isSuperuser, isTableOwner };
}



/** Settings key written by db/seeds/sales-history.ts (dev-only generated sales history). */
export const DEV_SEED_MARKER_KEY = 'dev_seed_sales_history';

type Queryable = { query: (text: string, values?: unknown[]) => Promise<{ rows: any[] }> };

/**
 * Startup safety assertion:
 * Refuses to boot in production if the database contains generated (fake) sales history,
 * detected by the dev seed's marker row in `settings`. Outside production it only reports.
 */
export async function assertNoDevSeedInProduction(
  db: Queryable = pool,
  nodeEnv: string | undefined = process.env.NODE_ENV
): Promise<{ markerPresent: boolean }> {
  const res = await db.query(`SELECT 1 FROM settings WHERE key = $1`, [DEV_SEED_MARKER_KEY]);
  const markerPresent = res.rows.length > 0;
  if (markerPresent && nodeEnv === 'production') {
    throw new Error(
      `Security Violation: this database contains generated dev sales history (settings key '${DEV_SEED_MARKER_KEY}'). ` +
        'Refusing to start in production. Use a clean production database.'
    );
  }
  return { markerPresent };
}
