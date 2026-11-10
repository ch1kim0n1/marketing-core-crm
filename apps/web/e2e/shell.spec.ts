import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';
const MOD = process.platform === 'darwin' ? 'Meta' : 'Control';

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
      { name: 'Ada Byron', email: 'ada.byron@example.com', lifecycle_stage: 'new' },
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

test('command palette opens with Mod+K, filters and navigates', async ({ page }) => {
  await gotoReady(page, '/');
  await page.keyboard.press(`${MOD}+k`);
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await expect(palette.getByLabel('Filter commands')).toBeFocused();

  await page.keyboard.type('pipe');
  await expect(palette.getByRole('option', { name: /Go to Pipeline/ })).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/pipeline$/);
});

test('question mark opens the shortcut sheet and Esc closes it', async ({ page }) => {
  await gotoReady(page, '/');
  const before = await page.evaluate(() => document.activeElement?.tagName);
  await page.keyboard.press('?');
  const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('Go to Pipeline')).toBeVisible();
  await expectNoSeriousViolations(page, 'shortcut sheet');

  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  const focused = await page.evaluate(() => document.activeElement?.tagName);
  expect(focused).toBe(before);
});

test('g then p navigates to Pipeline', async ({ page }) => {
  await gotoReady(page, '/');
  await page.keyboard.press('g');
  await page.keyboard.press('p');
  await expect(page).toHaveURL(/\/pipeline$/);
});

test('slash focuses quick search and shows grouped results', async ({ page }) => {
  await gotoReady(page, '/');
  await seedContacts(page);
  await page.keyboard.press('/');
  const search = page.getByRole('combobox', { name: 'Search all records' });
  await expect(search).toBeFocused();

  await search.fill('ada');
  const listbox = page.getByRole('listbox', { name: 'Search results' });
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole('group', { name: 'Contacts' })).toBeVisible();
  await expect(listbox.getByRole('option', { name: /Ada Lovelace/ })).toBeVisible();
  await expect(listbox.getByRole('option', { name: /Ada Byron/ })).toBeVisible();

  await search.fill('harbor');
  await expect(listbox.getByRole('group', { name: 'Companies' })).toBeVisible();
  await expect(listbox.getByRole('option', { name: /Harbor Coffee Roasters/ })).toBeVisible();
});

test('bell lists mock imports and the badge clears after opening', async ({ page }) => {
  await gotoReady(page, '/');
  const bell = page.getByRole('button', { name: /Notifications/ });
  await expect(bell).toContainText('2');

  await bell.click();
  const panel = page.getByRole('region', { name: 'Imports' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('contacts-october.csv')).toBeVisible();
  await expect(panel.getByText('companies-q3.csv')).toBeVisible();
  await expect(panel.getByText('leads-export.csv')).toBeVisible();
  await expect(bell).not.toContainText('2');
  await expectNoSeriousViolations(page, 'notification bell');
});

test('session banner appears before expiry and dialog at expiry', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'bc.session.expires',
      new Date(Date.now() + 4 * 60_000).toISOString(),
    );
  });
  await gotoReady(page, '/');
  await expect(page.getByText(/Your session ends in \d+:\d{2}\./)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stay signed in' })).toBeVisible();
});

test('session ended dialog shows when the session is past expiry', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem(
      'bc.session.expires',
      new Date(Date.now() - 60_000).toISOString(),
    );
  });
  await gotoReady(page, '/');
  const dialog = page.getByRole('dialog', { name: 'Your session ended' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Sign in again' })).toBeVisible();
});

test('axe is clean with the palette and bell open and header fits at 375px', async ({ page }) => {
  await gotoReady(page, '/');
  await page.keyboard.press(`${MOD}+k`);
  await expect(page.getByRole('dialog', { name: 'Command palette' })).toBeVisible();
  await expectNoSeriousViolations(page, 'command palette');
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: /Notifications/ }).click();
  await expectNoSeriousViolations(page, 'notification bell open');
  await page.keyboard.press('Escape');

  await page.setViewportSize({ width: 375, height: 800 });
  await gotoReady(page, '/');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
