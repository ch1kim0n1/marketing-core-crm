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

async function seedContacts(page: Page) {
  await page.evaluate(async (typeId) => {
    const headers = {
      'content-type': 'application/json',
      'X-Workspace-ID': 'mock-workspace',
      'Idempotency-Key': crypto.randomUUID(),
    };
    const rows = [
      { name: 'Ada Lovelace', email: 'ada@example.com', lifecycle_stage: 'qualified' },
      { name: 'Grace Hopper', email: 'grace@example.com', lifecycle_stage: 'new' },
    ];
    for (const data of rows) {
      const response = await fetch('/v1/objects', {
        method: 'POST',
        headers,
        body: JSON.stringify({ type_id: typeId, data }),
      });
      if (!response.ok) throw new Error(`seed contact failed: ${response.status}`);
    }
  }, CONTACT_TYPE_ID);
}

test('home metrics render values, definitions and links', async ({ page }) => {
  await gotoReady(page, '/workspace');
  await expect(page.getByRole('heading', { name: 'Workspace' })).toBeVisible();

  const openDeals = page.getByRole('region', { name: 'Open deals' });
  await expect(openDeals.getByText('8')).toBeVisible();
  await expect(openDeals.getByText('Counts deal records whose stage is not won or lost.')).toBeVisible();
  await expect(openDeals.getByRole('link', { name: 'See deals' })).toHaveAttribute('href', '/pipeline');

  const openValue = page.getByRole('region', { name: 'Open deal value' });
  await expect(openValue.getByText('$9,950.00')).toBeVisible();
  await expect(openValue.getByText(/Based on 88% of records/)).toBeVisible();

  const campaigns = page.getByRole('region', { name: 'Active campaigns' });
  await expect(campaigns.getByText('1')).toBeVisible();
  await expect(campaigns.getByRole('link', { name: 'See campaigns' })).toHaveAttribute(
    'href',
    '/campaigns',
  );

  const contacts = page.getByRole('region', { name: 'Contacts' });
  await expect(contacts.getByRole('link', { name: 'See contacts' })).toHaveAttribute(
    'href',
    '/workspace',
  );

  await expectNoSeriousViolations(page, 'workspace home');
});

test('saved view round trip on the contacts table', async ({ page }) => {
  await gotoReady(page, '/');
  await seedContacts(page);
  await gotoReady(page, '/workspace');

  await expect(page.getByText('Ada Lovelace')).toBeVisible();
  await expect(page.getByText('Grace Hopper')).toBeVisible();

  await page.getByLabel('Search records').fill('ada');
  await expect(page.getByText('Grace Hopper')).toHaveCount(0);
  await expect(page.getByText('Ada Lovelace')).toBeVisible();

  const saveButton = page.getByRole('button', { name: 'Save view' });
  await expect(saveButton).toBeEnabled();
  await page.getByLabel('View name').fill('Ada only');
  await saveButton.click();

  const viewSelect = page.getByLabel('Saved view');
  await expect(viewSelect.locator('option', { hasText: 'Ada only' })).toHaveCount(1);
  await viewSelect.selectOption({ label: 'Ada only' });
  await expect(page.getByText('Ada Lovelace')).toBeVisible();
  await expect(page.getByText('Grace Hopper')).toHaveCount(0);

  await viewSelect.selectOption({ label: 'All contacts' });
  await expect(page.getByText('Grace Hopper')).toBeVisible();
  await expect(saveButton).toBeDisabled();

  await viewSelect.selectOption({ label: 'Ada only' });
  await expect(page.getByText('Grace Hopper')).toHaveCount(0);
  await expect(page.getByText('Ada Lovelace')).toBeVisible();

  await expectNoSeriousViolations(page, 'workspace saved views');
});
