import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  timeout: 45000,
  expect: {
    timeout: 10000
  },
  fullyParallel: false,
  workers: 1,
  reporter: 'list',
  use: {
    baseURL: 'http://localhost:3005',
    viewport: { width: 1366, height: 768 },
    trace: 'retain-on-failure',
    screenshot: 'on'
  },
  webServer: [
    {
      command: 'npm --workspace=apps/api run dev',
      port: 4000,
      reuseExistingServer: false,
      timeout: 45000,
      env: {
        NODE_ENV: 'test',
        PLAYWRIGHT: 'true',
        DATABASE_URL: process.env.E2E_DATABASE_URL || 'postgres://pharmacy_app:pharmacy_app_pass@localhost:5433/pharmacy_test'
      }
    },
    {
      // The built app, as users get it. The dev server compiles each screen the first time a test opens
      // it, which on a busy machine took longer than the test waits for the screen.
      command:
        'npm --workspace=apps/web run build && npm --workspace=apps/web run preview -- --port 3005 --strictPort',
      port: 3005,
      reuseExistingServer: false,
      timeout: 120000 // includes the build
    }
  ],
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1366, height: 768 }
      }
    }
  ]
});
