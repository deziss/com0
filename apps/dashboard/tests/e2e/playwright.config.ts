import { defineConfig, devices } from '@playwright/test';

// Golden-path functional tests — separate from the a11y suite so the
// runner doesn't pay the axe-core cost on every assertion. The two
// suites share a baseURL but otherwise run independently.

export default defineConfig({
  testDir: '.',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  use: {
    baseURL: process.env.DASHBOARD_BASE_URL ?? 'http://localhost:3001',
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'desktop',  use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile',   use: { ...devices['Pixel 7'] } },
  ],
  webServer: process.env.CI
    ? undefined
    : {
        command: 'pnpm dev',
        port: 3001,
        reuseExistingServer: true,
        timeout: 120_000,
      },
});
