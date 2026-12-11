import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./test/setup.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    // test-grants/ needs a database reset WITHOUT the broad test grants: run it with `npm run test:grants`.
    exclude: [...configDefaults.exclude, 'test-grants/**']
  }
});
