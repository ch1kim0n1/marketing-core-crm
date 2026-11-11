import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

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

test('custom fields: add a choice-list field for contacts', async ({ page }) => {
  await gotoReady(page, '/settings');
  await page.getByRole('tab', { name: 'Custom fields' }).click();

  const panel = page.locator('#settings-panel-custom-fields');
  await expect(panel.getByText('Archiving hides a field from record forms.')).toBeVisible();
  await expect(panel.getByText('No custom fields yet')).toBeVisible();

  await panel.getByRole('button', { name: 'Add a field' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Field name/).fill('Renewal date');
  await expect(dialog.getByLabel(/Field key/)).toHaveValue('renewal_date');
  await dialog.getByLabel(/Field kind/).selectOption('select');
  await dialog.getByLabel(/Options, one per line/).fill('This year\nNext year');
  await dialog.getByRole('button', { name: 'Add field' }).click();

  await expect(dialog).not.toBeVisible();
  await expect(panel.getByText('Renewal date')).toBeVisible();
  await expect(panel.getByText('cf_renewal_date')).toBeVisible();
  await expect(panel.getByText('This year, Next year')).toBeVisible();
});

test('api keys: create once, copy warning, then revoke', async ({ page }) => {
  await gotoReady(page, '/settings');
  await page.getByRole('tab', { name: 'API keys' }).click();

  const panel = page.locator('#settings-panel-api-keys');
  await expect(panel.getByText('No API keys yet')).toBeVisible();

  await panel.getByRole('button', { name: 'Create a key' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Key name').fill('Nightly sync');
  await dialog.getByRole('radio', { name: /Read and write/ }).check();
  await dialog.getByRole('button', { name: 'Create key' }).click();

  await expect(
    page.getByText('Copy this key now. You will not see it again.'),
  ).toBeVisible();
  const secret = page.locator('dialog code').filter({ hasText: /^bck_/ });
  await expect(secret).toBeVisible();
  await expect(page.getByText(/Authorization: Bearer bck_/)).toBeVisible();
  await expect(page.getByText(/You will not see it again/)).toBeVisible();

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText(/^bck_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/)).toHaveCount(0);
  await expect(panel.getByText('Nightly sync')).toBeVisible();
  await expect(panel.getByText('Read and write')).toBeVisible();

  await panel.getByRole('button', { name: 'Revoke' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm.getByText(/will stop working/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Revoke key' }).click();
  await expect(panel.getByText('Revoked')).toBeVisible();
});

test('webhooks: add an endpoint, send a test, then delete', async ({ page }) => {
  await gotoReady(page, '/settings');
  await page.getByRole('tab', { name: 'Webhooks' }).click();

  const panel = page.locator('#settings-panel-webhooks');
  await expect(panel.getByText('No webhooks yet')).toBeVisible();

  await panel.getByRole('button', { name: 'Add a webhook' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Address that receives events/).fill('https://example.com/hooks/business-core');
  await dialog.getByRole('checkbox', { name: /An import is undone/ }).check();
  await dialog.getByRole('button', { name: 'Add webhook' }).click();

  await expect(
    page.getByText('Copy this signing secret now. You will not see it again.'),
  ).toBeVisible();
  await expect(page.locator('dialog code').filter({ hasText: /^whsec_/ })).toBeVisible();
  await expect(page.getByText(/HMAC-SHA256/).first()).toBeVisible();

  await page.getByRole('button', { name: 'Done' }).click();
  await expect(panel.getByText('https://example.com/hooks/business-core')).toBeVisible();
  await expect(panel.getByText('On', { exact: true })).toBeVisible();

  await panel.getByRole('button', { name: 'Send test' }).click();
  await expect(panel.getByText(/Test message queued/)).toBeVisible();

  await panel.getByRole('button', { name: 'Recent deliveries' }).click();
  await expect(panel.getByText('Waiting to send').or(panel.getByText('Delivered')).first()).toBeVisible();

  await panel.getByRole('button', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog');
  await expect(confirm.getByText(/delivery history is removed/)).toBeVisible();
  await confirm.getByRole('button', { name: 'Delete webhook' }).click();
  await expect(panel.getByText('No webhooks yet')).toBeVisible();
});

test('ai provider key: set, see the ending, then remove', async ({ page }) => {
  await gotoReady(page, '/settings');
  await page.getByRole('tab', { name: 'AI', exact: true }).click();

  const panel = page.locator('#settings-panel-ai');
  await expect(panel.getByText('No AI key set')).toBeVisible();
  await expect(
    panel.getByText('Record text from your questions is sent to the AI provider under the key that is set.'),
  ).toBeVisible();

  await panel.getByRole('button', { name: 'Set a key' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^API key$/).fill('sk-e2e-synthetic-key-0000abcd');
  await dialog.getByLabel(/Model \(optional\)/).fill('gpt-4.1-mini');
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Save key' }).click();

  await expect(dialog).not.toBeVisible();
  await expect(panel.getByText('Using your key ending in abcd')).toBeVisible();
  await expect(panel.getByText(/gpt-4\.1-mini/)).toBeVisible();

  await panel.getByRole('button', { name: 'Remove key' }).click();
  const confirm = page.getByRole('dialog');
  await confirm.getByRole('button', { name: 'Remove key' }).click();
  await expect(panel.getByText('No AI key set')).toBeVisible();
});

test('axe finds no serious violations on every settings tab', async ({ page }) => {
  await gotoReady(page, '/settings');
  await expectNoSeriousViolations(page, '/settings export tab');

  for (const [tab, marker] of [
    ['Custom fields', 'Archiving hides a field from record forms.'],
    ['API keys', 'No API keys yet'],
    ['Webhooks', 'recomputing the signature'],
    ['AI', 'No AI key set'],
  ] as const) {
    await page.getByRole('tab', { name: tab }).click();
    await expect(page.locator('[role="tabpanel"]:not([hidden])').getByText(marker).first()).toBeVisible();
    await expectNoSeriousViolations(page, `/settings ${tab} tab`);
  }
});

test('settings has no sideways scroll at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/settings');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();

  const overflow = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.clientWidth + 1);

  for (const tab of ['Custom fields', 'API keys', 'Webhooks', 'AI']) {
    await page.getByRole('tab', { name: tab }).click();
    const panelOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(panelOverflow.scrollWidth, `sideways scroll on ${tab}`).toBeLessThanOrEqual(
      panelOverflow.clientWidth + 1,
    );
  }
});
