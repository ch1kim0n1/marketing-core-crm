import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

async function gotoReady(page: Page, path = '/pipeline') {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

function column(page: Page, name: string) {
  return page.getByRole('region', { name: new RegExp(`^${name} stage`) });
}

test('moves a deal with the keyboard only', async ({ page }) => {
  await gotoReady(page);
  await expect(page.getByRole('heading', { name: 'Pipeline' })).toBeVisible();
  const card = page.getByRole('button', { name: /Website redesign/ });
  await expect(card).toBeVisible();

  await card.focus();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('pipeline-announcer')).toContainText('Picked up Website redesign');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('pipeline-announcer')).toContainText('Target stage Qualified');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('pipeline-announcer')).toContainText('Target stage Proposal');
  await page.keyboard.press('Space');
  await expect(page.getByTestId('pipeline-announcer')).toContainText('Moved Website redesign to Proposal');

  await expect(column(page, 'Proposal')).toContainText('Website redesign');
  await expect(column(page, 'New')).not.toContainText('Website redesign');
});

test('shows the conflict banner on 409 and reapplies the move', async ({ page }) => {
  await gotoReady(page);
  const card = page.getByRole('button', { name: /Retainer Q1/ });
  await expect(card).toBeVisible();

  // Someone else moves the deal first, so the cached version goes stale.
  const status = await page.evaluate(async () => {
    const response = await fetch('/v1/crm/deals/seed-deal-02/transition', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Workspace-ID': 'mock-workspace',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({ to_stage: 'proposal', expected_version: 1 }),
    });
    return response.status;
  });
  expect(status).toBe(200);

  await card.focus();
  await page.keyboard.press('Space');
  // Qualified -> Proposal -> Won: two steps right from the cached stage.
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');

  await expect(page.getByText('Someone else changed this deal.')).toBeVisible();
  await expect(page.getByText(/now in Proposal/)).toBeVisible();
  // The board shows the server truth while the banner is up.
  await expect(column(page, 'Proposal')).toContainText('Retainer Q1');

  await page.getByRole('button', { name: 'Reapply my move' }).click();
  await expect(page.getByText('Someone else changed this deal.')).toHaveCount(0);
  await expect(column(page, 'Won')).toContainText('Retainer Q1');
});

test('has no serious axe violations', async ({ page }) => {
  await gotoReady(page);
  await expect(page.getByRole('button', { name: /Website redesign/ })).toBeVisible();
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(serious, `axe violations: ${JSON.stringify(serious.map((v) => v.id))}`).toHaveLength(0);
});
