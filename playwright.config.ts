import { defineConfig, devices } from '@playwright/test';

// Browser tests start the app in-process on an ephemeral port through a fixture, so there is no
// web server entry and no fixed port here.
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  forbidOnly: Boolean(process.env.CI),
  retries: 0,
  reporter: 'list',
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
