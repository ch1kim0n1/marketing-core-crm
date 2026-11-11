import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M11c connector surface against the MSW mocks: the whole connect flow runs
// in the browser because the mock authorize URL points back at
// /connect/callback on the same origin.

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

async function gotoReady(page: Page, path: string) {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

async function expectNoSeriousViolations(page: Page, step: string) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(serious, `axe violations on ${step}: ${JSON.stringify(serious.map((v) => v.id))}`).toHaveLength(0);
}

// Clicks Connect on the HubSpot card and rides the mock consent redirect
// through /connect/callback until the connected state shows.
async function connectHubSpot(page: Page) {
  await gotoReady(page, '/settings?tab=connections');
  await page.getByRole('button', { name: 'Connect HubSpot' }).click();
  await page.waitForURL(/\/connect\/callback/);
  await expect(page.getByText('HubSpot is connected.')).toBeVisible({ timeout: 15_000 });
  await expect(page).not.toHaveURL(/code=|state=/);
}

test('connect flow lands on the callback page and shows connected', async ({ page }) => {
  await connectHubSpot(page);
  await expect(page.getByRole('link', { name: 'Open Settings, Connections' })).toHaveAttribute(
    'href',
    '/settings?tab=connections',
  );
  await expectNoSeriousViolations(page, 'connect callback done');
});

test('sync runs to done and lists the imports, then disconnect confirms', async ({ page }) => {
  await connectHubSpot(page);
  await page.getByRole('link', { name: 'Open Settings, Connections' }).click();
  await page.waitForURL(/\/settings\?tab=connections/);

  const hubspot = page.getByRole('region', { name: 'HubSpot connection' });
  await hubspot.getByRole('button', { name: 'Sync now' }).click();
  // The mock advances QUEUED -> RUNNING -> DONE over a few 3 s polls.
  await expect(hubspot.getByText('Done', { exact: true })).toBeVisible({ timeout: 30_000 });
  const imports = hubspot.getByRole('link', { name: 'Open import' });
  await expect(imports.first()).toBeVisible();
  await expect(imports).toHaveCount(3);
  for (const link of await imports.all()) {
    await expect(link).toHaveAttribute('href', /^\/imports\/[0-9a-f-]{36}$/);
  }

  await hubspot.getByRole('button', { name: 'Disconnect' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/Imports already made stay/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Disconnect HubSpot' }).click();
  await expect(dialog).toBeHidden();
  await expect(hubspot.getByText('Not connected')).toBeVisible();
  await expect(hubspot.getByRole('button', { name: 'Connect HubSpot' })).toBeVisible();
});

test('axe finds no serious violations on the connections tab and callback page', async ({ page }) => {
  await gotoReady(page, '/settings?tab=connections');
  await expect(page.getByRole('button', { name: 'Connect HubSpot' })).toBeVisible();
  await expectNoSeriousViolations(page, 'settings connections tab');

  await connectHubSpot(page);
  await expectNoSeriousViolations(page, 'connect callback');
});

test('connections tab has no sideways scroll at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/settings?tab=connections');
  await expect(page.getByRole('button', { name: 'Connect HubSpot' })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
