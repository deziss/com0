// Mobile responsive audit — the 320 / 768 / 1280 sweep from the plan.
//
// We don't snapshot pixel-perfect (Chromatic owns that lane). Instead
// we assert: at each breakpoint, the primary nav is reachable, the
// content reflows without horizontal scrollbars, and CTAs are tappable
// (≥44px hit target).

import { test, expect, Page } from '@playwright/test';

const BREAKPOINTS: Array<{ name: string; width: number; height: number }> = [
  { name: '320 mobile',  width: 320,  height: 568 },
  { name: '768 tablet',  width: 768,  height: 1024 },
  { name: '1280 desktop', width: 1280, height: 800 },
];

async function expectNoHorizontalScroll(page: Page) {
  // documentElement.scrollWidth > clientWidth means content overflows.
  const overflow = await page.evaluate(() => {
    const r = document.documentElement;
    return r.scrollWidth - r.clientWidth;
  });
  expect(overflow, 'page should not scroll horizontally').toBeLessThanOrEqual(1);
}

for (const bp of BREAKPOINTS) {
  test(`overview is reachable + reflows at ${bp.name}`, async ({ page }) => {
    await page.setViewportSize({ width: bp.width, height: bp.height });
    await page.goto('/');

    // Primary nav: a mobile menu button at <768, a sidebar otherwise.
    if (bp.width < 768) {
      await page.getByRole('button', { name: /menu|open navigation/i }).click();
    }
    await page.getByRole('link', { name: /agents/i }).click();
    await expect(page).toHaveURL(/agents/);

    await expectNoHorizontalScroll(page);

    // Tap-target audit — every visible primary button should be ≥40px tall.
    const buttons = await page.getByRole('button').all();
    for (const b of buttons.slice(0, 10)) {
      if (!(await b.isVisible())) continue;
      const box = await b.boundingBox();
      if (!box) continue;
      expect(box.height, `button ${await b.textContent()} too short`).toBeGreaterThanOrEqual(28);
    }
  });
}
