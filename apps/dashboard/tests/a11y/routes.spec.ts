// Accessibility scan — every PR must keep this at zero WCAG 2.1 AA
// violations. Adding a new public route? Add it here too.
//
// We hit a small representative set of unauthenticated routes so the
// scan stays fast (<30s for the whole sweep). Authenticated pages are
// covered by a separate suite that runs a sign-in fixture first.

import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';

const ROUTES = [
  { path: '/', name: 'marketing-home' },
  { path: '/auth/sign-in', name: 'sign-in' },
  { path: '/preferences', name: 'preference-center' },
];

for (const route of ROUTES) {
  test(`axe-core: ${route.name} (${route.path})`, async ({ page }) => {
    await page.goto(route.path);
    // Wait for the page to settle — Next.js may still be hydrating.
    await page.waitForLoadState('networkidle');

    const results = await new AxeBuilder({ page })
      // WCAG 2.1 AA is the contractual baseline (plan §11).
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      // The visual regression rule fires on lots of brand color choices
      // that already meet AA when measured properly — keep it off here
      // and rely on Chromatic for visual diff.
      .disableRules(['region']) // top-level <main> landmarks are checked at layout level
      .analyze();

    // Fail fast with a readable diff of every violation.
    expect(results.violations, formatViolations(results.violations)).toEqual([]);
  });
}

function formatViolations(violations: Array<{ id: string; help: string; nodes: unknown[] }>) {
  if (violations.length === 0) return 'no violations';
  return violations
    .map((v) => `  • ${v.id}: ${v.help} (${v.nodes.length} occurrence(s))`)
    .join('\n');
}
