// Agent graph canvas — golden-path functional spec.
//
// Covers the round-trip from blank canvas → add nodes → set entry →
// fix validation issues → save → reload sees the saved graph. The
// tenant + project + agent fixtures come from the global setup; here
// we drive the visible UI and assert what an operator would see.

import { test, expect, Page } from '@playwright/test';

const TENANT = process.env.E2E_TENANT_ID ?? 'test-tenant';
const PROJECT = process.env.E2E_PROJECT_ID ?? 'test-project';
const AGENT = process.env.E2E_AGENT_ID ?? 'test-agent';

const URL = `/${TENANT}/${PROJECT}/agents/${AGENT}`;

async function addNode(page: Page, kind: string) {
  await page.getByRole('button', { name: new RegExp(`\\b${kind}\\b`) }).click();
}

test.describe('agent reasoning graph', () => {
  test('save is disabled with helpful issues when graph is incomplete', async ({ page }) => {
    await page.goto(URL);

    // Add an input_guard but no edges yet — Save should call out the
    // unreachable model node.
    await addNode(page, 'input_guard');
    await expect(page.getByRole('button', { name: /save graph/i })).toBeDisabled();
    await expect(page.getByText(/at least one node|entry|unreachable/i).first()).toBeVisible();
  });

  test('saving a complete graph round-trips after reload', async ({ page }) => {
    await page.goto(URL);

    await addNode(page, 'input_guard');
    await addNode(page, 'llm');
    await addNode(page, 'output_guard');

    // Set entry by double-clicking the first node.
    const firstNode = page.locator('.react-flow__node').first();
    await firstNode.dblclick();
    await expect(firstNode.getByText('entry', { exact: false })).toBeVisible();

    // Save — wait for the toast, then reload and verify the nodes survived.
    await page.getByRole('button', { name: /save graph/i }).click();
    await expect(page.getByText(/graph saved/i)).toBeVisible();

    await page.reload();
    await expect(page.locator('.react-flow__node')).toHaveCount(3);
  });

  test('selected-node panel renames + deletes', async ({ page }) => {
    await page.goto(URL);

    await addNode(page, 'llm');
    const node = page.locator('.react-flow__node').first();
    await node.click();

    const labelInput = page.getByPlaceholder(/llm_/);
    await labelInput.fill('Plan step');
    await expect(node).toContainText('Plan step');

    await page.getByRole('button', { name: /delete node/i }).click();
    await expect(page.locator('.react-flow__node')).toHaveCount(0);
  });
});
