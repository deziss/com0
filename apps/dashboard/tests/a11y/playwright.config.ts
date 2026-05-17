// Playwright config dedicated to accessibility scans.
//
// We split this from any future e2e config because a11y scans run on
// every PR (cheap, deterministic) while functional e2e can be slow
// and is gated to nightly. Same browser pool, different test glob.

import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './',
  // 30s per test is generous — axe finishes most pages in <2s.
  timeout: 30_000,
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3001',
    trace: 'on-first-retry',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'] } },
  ],
  webServer: process.env.CI
    ? {
        // CI spawns its own preview server in the GH Actions workflow,
        // so we attach to that. Local devs can run `pnpm dev` separately
        // and override PLAYWRIGHT_BASE_URL.
        command: 'pnpm start',
        url: 'http://localhost:3001',
        reuseExistingServer: false,
        timeout: 120_000,
      }
    : undefined,
});
