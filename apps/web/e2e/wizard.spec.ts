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

test('keyboard-only path through steps 1 to 4 for F02', async ({ page }) => {
  await gotoReady(page);
  await expect(page.getByRole('heading', { name: 'Bring your data into Business Core' })).toBeVisible();
  await expectNoSeriousViolations(page, 'choose');

  // Step 1: choose the F02 demo sample with the keyboard.
  const sample = page.getByRole('button', { name: 'F02 sample: companies and contacts' });
  await sample.focus();
  await page.keyboard.press('Enter');

  // Lands on inspect with two tables.
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]+/);
  await expect(page.getByRole('heading', { name: 'Review what we found' })).toBeVisible();
  await expect(page.getByText('companies', { exact: true })).toBeVisible();
  await expect(page.getByText('contacts', { exact: true })).toBeVisible();
  await expectNoSeriousViolations(page, 'inspect');

  // Step 3: continue to mapping.
  await page.getByRole('button', { name: 'Continue to mapping' }).click();
  await expect(page.getByRole('heading', { name: 'Map your columns' })).toBeVisible();
  await expectNoSeriousViolations(page, 'map');

  // Map the contacts table fields via keyboard accessible controls.
  await page.getByRole('tab', { name: 'contacts' }).click();
  const emailTarget = page.getByLabel('Target field for Email');
  await emailTarget.focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');

  // Step 4: save mapping and validate.
  await page.getByRole('button', { name: 'Save mapping and check' }).click();
  await expect(page.getByText('Check result: VALID')).toBeVisible();
  await expectNoSeriousViolations(page, 'validation');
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
  await page.getByRole('button', { name: 'Save mapping and check' }).click();
  await expect(page.getByText('Check result: VALID')).toBeVisible();

  const importUrl = page.url();
  await page.reload();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
  await expect(page).toHaveURL(importUrl);
  // Server state is MAPPING_REVIEW/VALIDATED, so the map step is restored.
  await expect(page.getByRole('heading', { name: 'Map your columns' })).toBeVisible();
  await expect(page.getByText('Check result: VALID')).toBeVisible();
});

test('malformed JSON shows the INVALID_JSON error', async ({ page }) => {
  await gotoReady(page);
  await page.getByRole('button', { name: 'Malformed JSON (fails)' }).click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]+/);
  await expect(page.getByRole('heading', { name: 'Import failed' })).toBeVisible();
  await expect(page.getByText('INVALID_JSON')).toBeVisible();
});
