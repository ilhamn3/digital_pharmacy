import { spawnSync } from 'child_process';
import path from 'path';
import { resetTestDatabase } from './test-db-reset.js';

/**
 * `npm run test:grants` (Step 8c fix pass): proves the API works with pharmacy_app's REAL
 * privileges (migrations 001-012 only), on pharmacy_test only.
 *   1. reset pharmacy_test WITHOUT the broad test grants;
 *   2. run apps/api/test-grants as pharmacy_app;
 *   3. reset pharmacy_test again with the usual test grants (always, even on failure),
 *      so the normal suites keep working.
 */
async function main(): Promise<number> {
  let code = 1;
  try {
    await resetTestDatabase('migrations-only');
    const apiDir = path.resolve(__dirname, '../../apps/api');
    const r = spawnSync('npx', ['vitest', 'run', '--config', 'vitest.grants.config.ts'], {
      cwd: apiDir,
      stdio: 'inherit',
      shell: process.platform === 'win32'
    });
    code = r.status ?? 1;
  } finally {
    await resetTestDatabase('broad');
  }
  return code;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('❌ grants test failed to run:', err);
    process.exit(1);
  });
