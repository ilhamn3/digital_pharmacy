import { Client, Pool } from 'pg';
import runner from 'node-pg-migrate';
import dotenv from 'dotenv';
import path from 'path';
import { seedReference } from '../seeds/reference.js';
import { seedDemo } from '../seeds/demo.js';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const TEST_DB_NAME = 'pharmacy_test';

// Admin connection to create/drop the test database
const adminUrl = process.env.MIGRATION_DATABASE_URL || 'postgres://postgres:postgres@localhost:5433/pharmacy_pos';
const parsedUrl = new URL(adminUrl);
parsedUrl.pathname = '/postgres';
const adminPostgresUrl = parsedUrl.toString();

// Target test database URLs
parsedUrl.pathname = `/${TEST_DB_NAME}`;
const testMigrationDbUrl = parsedUrl.toString();

const appPassword = process.env.APP_DB_PASSWORD || 'pharmacy_app_pass';
const agentPassword = process.env.AGENT_DB_PASSWORD || 'pharmacy_agent_pass';
const testAppDbUrl = `postgres://pharmacy_app:${appPassword}@${parsedUrl.host}/${TEST_DB_NAME}`;
const testAgentDbUrl = `postgres://pharmacy_agent:${agentPassword}@${parsedUrl.host}/${TEST_DB_NAME}`;

/**
 * Grants mode.
 * - 'broad' (default): after the migrations, grant pharmacy_app SELECT/INSERT/UPDATE on every table
 *   (the long-standing test setup).
 * - 'migrations-only' (`--grants=migrations-only` or TEST_DB_GRANTS=migrations-only): pharmacy_app
 *   gets ONLY what migrations 001-012 grant, as in production. Only the LOGIN password is set.
 *   Used by `npm run test:grants` to prove the app works under its real least-privilege role.
 */
export type GrantsMode = 'broad' | 'migrations-only';

function grantsModeFromArgs(): GrantsMode {
  const arg = process.argv.find((a) => a.startsWith('--grants='))?.split('=')[1] ?? process.env.TEST_DB_GRANTS;
  if (arg === undefined || arg === 'broad') return 'broad';
  if (arg === 'migrations-only') return 'migrations-only';
  throw new Error(`Unknown grants mode '${arg}' (expected 'broad' or 'migrations-only')`);
}

export async function resetTestDatabase(grantsMode: GrantsMode = grantsModeFromArgs()) {
  console.log(`\n🔄 [TEST DB RESET] Resetting dedicated test database: ${TEST_DB_NAME} (grants: ${grantsMode})...`);

  const adminClient = new Client({ connectionString: adminPostgresUrl });
  await adminClient.connect();

  try {
    // 1. Terminate any existing connections to the test DB
    await adminClient.query(`
      SELECT pg_terminate_backend(pid) 
      FROM pg_stat_activity 
      WHERE datname = $1 AND pid <> pg_backend_pid()
    `, [TEST_DB_NAME]);

    // 2. Drop and recreate test database
    await adminClient.query(`DROP DATABASE IF EXISTS ${TEST_DB_NAME}`);
    await adminClient.query(`CREATE DATABASE ${TEST_DB_NAME} WITH OWNER postgres`);
    await adminClient.query(`ALTER DATABASE ${TEST_DB_NAME} SET timezone = 'Asia/Colombo'`);
    console.log(`✅ Database '${TEST_DB_NAME}' created with Asia/Colombo timezone.`);
  } finally {
    await adminClient.end();
  }

  // 3. Run all migrations against pharmacy_test
  console.log(`📦 Running migrations on '${TEST_DB_NAME}'...`);
  await runner({
    databaseUrl: testMigrationDbUrl,
    dir: path.resolve(__dirname, '../migrations'),
    direction: 'up',
    migrationsTable: 'pgmigrations',
    log: () => {} // Silent migration output
  });
  console.log(`✅ Migrations applied cleanly.`);

  // 4. Configure pharmacy_app and pharmacy_agent permissions on pharmacy_test
  const configClient = new Client({ connectionString: testMigrationDbUrl });
  await configClient.connect();
  try {
    const escapedAppPassword = appPassword.replace(/'/g, "''");
    const escapedAgentPassword = agentPassword.replace(/'/g, "''");
    await configClient.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_app') THEN
          EXECUTE format('ALTER ROLE pharmacy_app WITH LOGIN PASSWORD %L', '${escapedAppPassword}');
        END IF;
        IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_agent') THEN
          EXECUTE format('ALTER ROLE pharmacy_agent WITH LOGIN PASSWORD %L', '${escapedAgentPassword}');
        END IF;
      END $$;
    `);
    if (grantsMode === 'migrations-only') {
      console.log(`✅ pharmacy_app and pharmacy_agent keep only the privileges granted by the migrations (no broad test grants).`);
    } else {
      await configClient.query(`
      GRANT USAGE ON SCHEMA public TO pharmacy_app;
      GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO pharmacy_app;
      GRANT DELETE ON refresh_tokens, hold_bill_items TO pharmacy_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO pharmacy_app;

      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE ON TABLES TO pharmacy_app;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO pharmacy_app;
    `);
      console.log(`✅ Privileges granted to pharmacy_app on '${TEST_DB_NAME}'.`);
    }
    // Always enforce minimal least-privilege grants for pharmacy_agent (never broad grants)
    await configClient.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'pharmacy_agent') THEN
          EXECUTE format('GRANT CONNECT ON DATABASE %I TO pharmacy_agent', current_database());
          GRANT USAGE ON SCHEMA public TO pharmacy_agent;
          REVOKE ALL ON ALL TABLES IN SCHEMA public FROM pharmacy_agent;
          REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM pharmacy_agent;
          GRANT SELECT ON settings TO pharmacy_agent;
          GRANT SELECT, INSERT, UPDATE ON report_logs TO pharmacy_agent;
        END IF;
      END $$;
    `);
  } finally {
    await configClient.end();
  }

  // 5. Seed reference and demo data into pharmacy_test
  console.log(`🌱 Seeding reference and demo data into '${TEST_DB_NAME}'...`);
  const seedPool = new Pool({ connectionString: testMigrationDbUrl });
  const seedClient = await seedPool.connect();
  try {
    await seedClient.query('BEGIN');
    await seedReference(seedClient);
    await seedDemo(seedClient);
    await seedClient.query('COMMIT');
    console.log(`✅ Test database seeded with demo catalog, suppliers, batches, and users.`);
  } catch (err) {
    await seedClient.query('ROLLBACK');
    throw err;
  } finally {
    seedClient.release();
    await seedPool.end();
  }

  console.log(`🎉 [TEST DB RESET COMPLETE] Ready at: ${testAppDbUrl}\n`);
  return {
    testDbName: TEST_DB_NAME,
    testAppDbUrl,
    testAgentDbUrl,
    testMigrationDbUrl
  };
}

if (require.main === module || process.argv[1]?.endsWith('test-db-reset.ts')) {
  resetTestDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Failed to reset test database:', err);
      process.exit(1);
    });
}
