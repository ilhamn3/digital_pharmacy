import { defineConfig } from 'vitest/config';

/**
 * Real-role grants test (Step 8c fix pass). Run via `npm run test:grants` from the repo root, which
 * resets pharmacy_test with ONLY the privileges migrations 001-012 grant, runs this suite as
 * pharmacy_app, then resets pharmacy_test again with the usual test grants.
 */
export default defineConfig({
  test: {
    include: ['test-grants/**/*.grants.test.ts'],
    setupFiles: ['./test/setup.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    fileParallelism: false
  }
});
