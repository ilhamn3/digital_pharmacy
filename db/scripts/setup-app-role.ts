import { Client } from 'pg';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

async function setupAppRole() {
  const connectionString = process.env.MIGRATION_DATABASE_URL || 'postgres://postgres:postgres@localhost:5433/pharmacy_pos';
  const appPassword = process.env.APP_DB_PASSWORD || 'pharmacy_app_pass';
  const agentPassword = process.env.AGENT_DB_PASSWORD || 'pharmacy_agent_pass';

  console.log('🔒 Configuring pharmacy_app and pharmacy_agent role logins and credentials...');
  const client = new Client({ connectionString });

  try {
    await client.connect();

    const escapedAppPassword = appPassword.replace(/'/g, "''");
    const escapedAgentPassword = agentPassword.replace(/'/g, "''");

    // Set LOGIN and password for pharmacy_app and pharmacy_agent
    await client.query(`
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

    console.log('✅ pharmacy_app and pharmacy_agent roles successfully configured with LOGIN permission.');
  } catch (error) {
    console.error('❌ Failed to configure database roles:', error);
    process.exit(1);
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  setupAppRole();
}
