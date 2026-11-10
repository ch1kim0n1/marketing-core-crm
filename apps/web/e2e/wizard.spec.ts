import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

async function gotoReady(page: Page, path = '/') {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

async function expectNoSeriousViolations(page: import('@playwright/test').Page, step: string) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const serious = results.violations.filter((violation) => violation.impact === 'serious' || violation.impact === 'critical');
  expect(serious, `axe violations on ${step}: ${JSON.stringify(serious.map((v) => v.id))}`).toHaveLength(0);
}

// Drives the F01 sample through upload -> inspect -> map -> check -> approve.
// Leaves the page on the progress screen.
async function runF01ToProgress(page: Page) {
  await gotoReady(page);
  await page.getByRole('button', { name: 'F01 sample: clean contacts CSV' }).click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]+/);
  await expect(page.getByRole('heading', { name: 'Review what we found' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue to mapping' }).click();
  await expect(page.getByRole('heading', { name: 'Map your columns' })).toBeVisible();
  await page.getByRole('button', { name: 'Save mapping' }).click();
  await expect(page.getByText('Mapping saved. Now check every row.')).toBeVisible();
  await page.getByRole('button', { name: 'Check my data' }).click();
  await expect(page.getByRole('heading', { name: 'Check your data' })).toBeVisible();
  await expect(page.getByText(/2 rows read, 2 ready/)).toBeVisible();
  await expectNoSeriousViolations(page, 'check');
  await page.getByRole('button', { name: 'Approve and import' }).click();
  await expect(page.getByRole('heading', { name: 'Import in progress' })).toBeVisible();
  await expectNoSeriousViolations(page, 'progress');
  await expect(page.getByRole('heading', { name: 'Import finished' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/2 imported/)).toBeVisible();
  // The finish toast is transient; dismiss it so axe audits the page itself.
  const notifications = page.getByRole('region', { name: 'Notifications' });
  for (const button of await notifications.getByRole('button', { name: 'Dismiss' }).all()) {
    await button.click();
  }
  await expectNoSeriousViolations(page, 'finish');
}

test('full F01 flow: upload to reconciliation', async ({ page }) => {
  await runF01ToProgress(page);
  await expect(page.getByRole('link', { name: 'Open your workspace' })).toBeVisible();
});

test('F02 demo maps two tables and reaches approval', async ({ page }) => {
  await gotoReady(page);
  await page.getByRole('button', { name: 'F02 sample: companies and contacts' }).click();
  await expect(page.getByRole('heading', { name: 'Review what we found' })).toBeVisible();
  await expectNoSeriousViolations(page, 'inspect');
  await page.getByRole('button', { name: 'Continue to mapping' }).click();
  await expect(page.getByRole('heading', { name: 'Map your columns' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'companies' })).toBeVisible();
  await expect(page.getByRole('tab', { name: 'contacts' })).toBeVisible();
  await expectNoSeriousViolations(page, 'map');
  await page.getByRole('button', { name: 'Save mapping' }).click();
  await expect(page.getByText('Mapping saved. Now check every row.')).toBeVisible();
  await page.getByRole('button', { name: 'Check my data' }).click();
  await expect(page.getByText(/6 rows read/)).toBeVisible({ timeout: 20_000 });
});

test('oversize upload shows the contract error', async ({ page }) => {
  await gotoReady(page);
  await page.getByRole('button', { name: 'Import a file' }).click();
  await expect(page.getByRole('heading', { name: 'Upload a file' })).toBeVisible();
  await page.getByRole('button', { name: /Simulate a file over/ }).click();
  await expect(page.getByText('UPLOAD_TOO_LARGE')).toBeVisible();
});

test('refresh restores the current step from the server', async ({ page }) => {
  await gotoReady(page);
  await page.getByRole('button', { name: 'F02 sample: companies and contacts' }).click();
  await expect(page.getByRole('heading', { name: 'Review what we found' })).toBeVisible();

  await page.getByRole('button', { name: 'Continue to mapping' }).click();
  await page.getByRole('button', { name: 'Save mapping' }).click();
  await expect(page.getByText('Mapping saved. Now check every row.')).toBeVisible();
  await page.getByRole('button', { name: 'Check my data' }).click();
  await expect(page.getByRole('heading', { name: 'Check your data' })).toBeVisible();

  const importUrl = page.url();
  await page.reload();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
  await expect(page).toHaveURL(importUrl);
  // The job sits at AWAITING_APPROVAL, so the approve step is restored.
  await expect(page.getByRole('heading', { name: 'Approve the import' })).toBeVisible({ timeout: 20_000 });
});

test('malformed JSON shows the INVALID_JSON error', async ({ page }) => {
  await gotoReady(page);
  await page.getByRole('button', { name: 'Malformed JSON (fails)' }).click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]+/);
  await expect(page.getByRole('heading', { name: 'Import failed' })).toBeVisible();
  await expect(page.getByText('INVALID_JSON')).toBeVisible();
});

test('workspace lists contacts and opens detail by keyboard', async ({ page }) => {
  await runF01ToProgress(page);
  await page.getByRole('link', { name: 'Open your workspace' }).click();
  await expect(page).toHaveURL(/\/workspace/);
  await expect(page.getByRole('heading', { level: 1, name: 'Workspace' })).toBeVisible();
  await expect(page.getByText('Alice Chen')).toBeVisible();
  await expect(page.getByText('Bob Jones')).toBeVisible();
  await expectNoSeriousViolations(page, 'workspace');

  const tbody = page.locator('tbody').first();
  await tbody.focus();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(page.getByLabel('Record details')).toBeVisible();
  await expect(page.getByText('alice@acme.example')).toBeVisible();
  await expect(page.getByText('Source')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Record details')).toHaveCount(0);
});
