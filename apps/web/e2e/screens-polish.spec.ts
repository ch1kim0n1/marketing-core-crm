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
      { name: 'Alan Turing', email: 'alan@example.com', lifecycle_stage: 'new' },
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

test('select contacts with the keyboard, archive them and undo', async ({ page }) => {
  await gotoReady(page, '/');
  await seedContacts(page);
  await gotoReady(page, '/workspace');

  const table = page.getByRole('table', { name: 'contact records table' });
  await expect(table.getByText('Ada Lovelace')).toBeVisible();

  // Keyboard selection: focus each row checkbox and press Space.
  for (const name of ['Ada Lovelace', 'Grace Hopper', 'Alan Turing']) {
    const box = page.getByLabel(`Select ${name}`);
    await box.focus();
    await page.keyboard.press('Space');
    await expect(box).toBeChecked();
  }

  const bar = page.getByRole('region', { name: 'Selected contacts' });
  await expect(bar.getByText('3 selected')).toBeVisible();
  await expectNoSeriousViolations(page, 'workspace with bulk action bar');

  await bar.getByRole('button', { name: 'Archive' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Archive 3 contacts?')).toBeVisible();
  await expect(
    dialog.getByText('This archives 3 contacts. You can restore each one afterwards.'),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Archive 3 contacts' }).click();

  const notifications = page.getByRole('region', { name: 'Notifications' });
  await expect(notifications.getByText('Archived 3 contacts.')).toBeVisible();
  await expect(table.getByText('Ada Lovelace')).toHaveCount(0);
  await expect(table.getByText('Grace Hopper')).toHaveCount(0);
  await expect(table.getByText('Alan Turing')).toHaveCount(0);

  await notifications.getByRole('button', { name: 'Undo' }).click();
  await expect(table.getByText('Ada Lovelace')).toBeVisible();
  await expect(table.getByText('Grace Hopper')).toBeVisible();
  await expect(table.getByText('Alan Turing')).toBeVisible();
});

test('column visibility and density persist across reload', async ({ page }) => {
  await gotoReady(page, '/');
  await seedContacts(page);
  await gotoReady(page, '/workspace');
  const table = page.getByRole('table', { name: 'contact records table' });
  await expect(table.getByRole('columnheader', { name: 'Email' })).toBeVisible();

  await page.getByRole('button', { name: 'Columns' }).click();
  const popover = page.getByRole('group', { name: 'Choose columns' });
  await expect(popover).toBeVisible();
  await popover.getByLabel('Email').uncheck();
  await popover.getByRole('button', { name: 'Done' }).click();
  await expect(table.getByRole('columnheader', { name: 'Email' })).toHaveCount(0);
  await expectNoSeriousViolations(page, 'workspace with columns popover used');

  await page.getByLabel('Table density').selectOption('compact');

  const stored = await page.evaluate(() => ({
    columns: JSON.parse(window.localStorage.getItem('bc.table.contact.columns') ?? '[]') as string[],
    density: window.localStorage.getItem('bc.table.contact.density'),
  }));
  expect(stored.columns).not.toContain('email');
  expect(stored.columns).toContain('name');
  expect(stored.density).toBe('compact');

  await gotoReady(page, '/workspace');
  await expect(table.getByRole('columnheader', { name: 'Email' })).toHaveCount(0);
  await expect(table.getByRole('columnheader', { name: 'Name' })).toBeVisible();

  const padding = await table.locator('tbody td').first().evaluate((cell) => getComputedStyle(cell).padding);
  expect(padding).toBe('2px 8px');
});

test('a filter with no matches shows one action and Clear filters works', async ({ page }) => {
  await gotoReady(page, '/');
  await seedContacts(page);
  await gotoReady(page, '/workspace');
  await expect(page.getByText('Ada Lovelace')).toBeVisible();

  await page.getByLabel('Search records').fill('zzz-no-such-record');
  const empty = page.getByText('Nothing matches these filters');
  await expect(empty).toBeVisible();
  await page.getByRole('button', { name: 'Clear filters' }).click();

  await expect(page.getByText('Ada Lovelace')).toBeVisible();
  await expect(page.getByText('Grace Hopper')).toBeVisible();
  await expect(empty).toHaveCount(0);
});

test('a failed deal move shows an error and retry moves it', async ({ page }) => {
  // Force transition failures without touching the mock store: patch fetch so
  // only the transition endpoint returns a 500 until switched back off.
  await page.addInitScript(() => {
    const flag = '__bcFailTransitions';
    const original = window.fetch.bind(window);
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if ((window as unknown as Record<string, boolean>)[flag] && /\/v1\/crm\/deals\/[^/]+\/transition/.test(url)) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ error: { code: 'INTERNAL', message: 'The move failed.', request_id: 'r-e2e' } }),
            { status: 500, headers: { 'content-type': 'application/json' } },
          ),
        );
      }
      return original(input, init);
    };
  });

  await gotoReady(page, '/pipeline');
  const card = page.getByRole('button', { name: /Website redesign/ });
  await expect(card).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as Record<string, boolean>).__bcFailTransitions = true;
  });

  await card.focus();
  await page.keyboard.press('Space');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Space');

  await expect(page.getByText('Website redesign could not be moved.')).toBeVisible();
  // The optimistic move rolled back: the card is still in the New column.
  await expect(page.getByRole('region', { name: /^New stage/ })).toContainText('Website redesign');

  await page.evaluate(() => {
    (window as unknown as Record<string, boolean>).__bcFailTransitions = false;
  });
  await page.getByRole('button', { name: 'Try again' }).click();

  const notifications = page.getByRole('region', { name: 'Notifications' });
  await expect(notifications.getByText('Moved Website redesign to Qualified.')).toBeVisible();
  await expect(page.getByRole('region', { name: /^Qualified stage/ })).toContainText('Website redesign');
});

test('axe finds no serious violations on the pipeline board', async ({ page }) => {
  await gotoReady(page, '/pipeline');
  await expect(page.getByRole('button', { name: /Website redesign/ })).toBeVisible();
  await expectNoSeriousViolations(page, 'pipeline board');
});
