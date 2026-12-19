import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: 'tests/e2e',
  globalSetup: './scripts/e2e/environment.ts',
  timeout: 60000,
  workers: 1,
  use: { trace: 'retain-on-failure' },
  reporter: 'list',
});
