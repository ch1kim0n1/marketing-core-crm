import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';

async function gotoReady(page: Page, path = '/') {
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

// Starts the F01 sample and returns the import URL the wizard landed on.
async function startF01(page: Page): Promise<string> {
  await gotoReady(page);
  await page.getByRole('button', { name: 'F01 sample: clean contacts CSV' }).click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]+/);
  return page.url();
}

// Dismisses every visible toast so axe audits the page, not transient UI.
async function dismissToasts(page: Page) {
  const region = page.getByRole('region', { name: 'Notifications' });
  const buttons = region.getByRole('button', { name: 'Dismiss' });
  for (const button of await buttons.all()) {
    await button.click();
  }
}

// Drives F01 through approve to the reconciliation screen.
async function finishF01(page: Page) {
  await gotoReady(page);
  await page.getByRole('button', { name: 'F01 sample: clean contacts CSV' }).click();
  await expect(page).toHaveURL(/\/imports\/[0-9a-f-]+/);
  await page.getByRole('button', { name: 'Continue to mapping' }).click();
  await page.getByRole('button', { name: 'Save mapping' }).click();
  await expect(page.getByText('Mapping saved. Now check every row.')).toBeVisible();
  await page.getByRole('button', { name: 'Check my data' }).click();
  await page.getByRole('button', { name: 'Approve and import' }).click();
  await expect(page.getByRole('heading', { name: 'Import in progress' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Import finished' })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/2 imported/)).toBeVisible();
}

test('sample CSV links point at files with the expected header row', async ({ page }) => {
  await gotoReady(page);

  const contacts = page.getByRole('link', { name: /contacts-sample\.csv/ });
  const companies = page.getByRole('link', { name: /companies-sample\.csv/ });
  await expect(contacts).toHaveAttribute('href', '/samples/contacts-sample.csv');
  await expect(contacts).toHaveAttribute('download', 'contacts-sample.csv');
  await expect(companies).toHaveAttribute('href', '/samples/companies-sample.csv');
  await expect(companies).toHaveAttribute('download', 'companies-sample.csv');

  const contactsCsv = await page.request.get('/samples/contacts-sample.csv');
  expect(contactsCsv.ok()).toBe(true);
  expect((await contactsCsv.text()).split('\n')[0]).toBe('Full Name,Email,Company,Stage');
  const companiesCsv = await page.request.get('/samples/companies-sample.csv');
  expect(companiesCsv.ok()).toBe(true);
  expect((await companiesCsv.text()).split('\n')[0]).toBe('Company,Website,Industry');
});

test('resume card continues the unfinished import', async ({ page }) => {
  const importUrl = await startF01(page);

  await gotoReady(page, '/');
  const card = page.getByRole('region', { name: 'Pick up where you left off' });
  await expect(card).toBeVisible();
  await expect(card.getByText('f01_contacts.csv')).toBeVisible();
  await expect(card.getByRole('link', { name: 'Continue' })).toHaveAttribute(
    'href',
    new URL(importUrl).pathname,
  );
  await expectNoSeriousViolations(page, 'home with resume card');

  await card.getByRole('link', { name: 'Continue' }).click();
  await expect(page).toHaveURL(new RegExp(importUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  await expect(
    page.getByRole('heading', {
      name: /Review what we found|Map your columns|Check your data|Approve the import|Import in progress|Import finished/,
    }),
  ).toBeVisible();
});

test('start over asks for confirmation naming the file and cancels the import', async ({ page }) => {
  await startF01(page);

  await gotoReady(page, '/');
  const card = page.getByRole('region', { name: 'Pick up where you left off' });
  await expect(card).toBeVisible();
  await card.getByRole('button', { name: 'Start over' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/f01_contacts\.csv/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel import' }).click();

  await expect(card).toBeHidden({ timeout: 15_000 });
});

test('undo archives the imported records after F01 completes', async ({ page }) => {
  await finishF01(page);

  const importId = /\/imports\/([0-9a-f-]+)/.exec(page.url())?.[1] ?? '';
  expect(importId).not.toBe('');

  // The finish toast offers a 10 second Undo.
  const toast = page.getByRole('region', { name: 'Notifications' });
  await expect(toast.getByText('Imported 2 records.')).toBeVisible();
  await toast.getByRole('button', { name: 'Undo' }).click();

  await expect(page.getByText('Archived 2 records.').first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Undo this import' })).toBeHidden();

  await dismissToasts(page);
  await expectNoSeriousViolations(page, 'reconciliation');

  // A fresh load reads the persisted mock store: the archived records are gone
  // from the workspace object list.
  await gotoReady(page, '/workspace');
  const remaining = await page.evaluate(
    async ({ typeId, importId }) => {
      const response = await fetch('/v1/objects?type_id=' + typeId + '&limit=100', {
        headers: { 'X-Workspace-ID': 'mock-workspace' },
      });
      const body = (await response.json()) as {
        data: { source_ref?: { import_id?: string } | null }[];
      };
      return body.data.filter((record) => record.source_ref?.import_id === importId);
    },
    { typeId: CONTACT_TYPE_ID, importId },
  );
  expect(remaining).toHaveLength(0);
});
