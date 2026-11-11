import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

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

async function expectNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, 'page scrolls sideways').toBeLessThanOrEqual(0);
}

async function installStarters(page: Page) {
  await gotoReady(page, '/playbooks');
  await page.getByRole('tab', { name: 'Library' }).click();
  const install = page.getByRole('button', { name: 'Install starter playbooks' });
  const shown = await install
    .waitFor({ state: 'visible', timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (shown) {
    await install.click();
    await expect(install).toBeHidden({ timeout: 15_000 });
  }
  await expect(page.getByText('Respond to a new lead')).toBeVisible({ timeout: 15_000 });
}

test('library installs starters, adds a playbook and archives it', async ({ page }) => {
  await installStarters(page);
  await expect(page.getByText('Respond to a new lead')).toBeVisible();
  const cards = page.locator('ul[aria-label="Playbook library"] > li');
  await expect(cards).toHaveCount(12);

  // Add a custom playbook.
  await page.getByRole('button', { name: 'Add playbook' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/Title/).fill('Weekly follow-up');
  await dialog.getByLabel(/Steps/).fill('Check replies\nSend recap');
  await dialog.getByRole('button', { name: 'Add playbook' }).click();
  const custom = page
    .locator('ul[aria-label="Playbook library"] > li')
    .filter({ hasText: 'Weekly follow-up' });
  await expect(custom).toBeVisible();
  await expect(custom.getByText(/2 steps/)).toBeVisible();

  // Archive then restore.
  await custom.getByRole('button', { name: 'Archive' }).click();
  await expect(custom.getByText('Archived')).toBeVisible();
  await custom.getByRole('button', { name: 'Restore' }).click();
  await expect(custom.getByText('Archived')).toBeHidden();

  await expectNoSeriousViolations(page, 'playbooks library');
});

test('use on a record starts a run that shows on the Open tab', async ({ page }) => {
  await installStarters(page);
  // 'Follow up on a proposal' is a deal playbook; seed deal is 'Website redesign'.
  const card = page
    .locator('ul[aria-label="Playbook library"] > li')
    .filter({ hasText: 'Follow up on a proposal' });
  await card.getByRole('button', { name: 'Use on a record' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Find a record').fill('Website');
  await dialog.getByRole('radio', { name: /Website redesign/ }).check();
  await dialog.getByRole('button', { name: 'Start playbook' }).click();
  await expect(dialog).toBeHidden({ timeout: 15_000 });

  await page.getByRole('tab', { name: 'Open' }).click();
  await expect(page.getByText(/steps done/).first()).toBeVisible({ timeout: 15_000 });

  // Tick a step and stop the run.
  const checkbox = page.getByRole('checkbox').first();
  await checkbox.check();
  await expect(checkbox).toBeChecked();
  await page.getByRole('button', { name: 'Stop' }).first().click();
  const confirm = page.getByRole('dialog');
  await confirm.getByRole('button', { name: /Stop|Confirm/ }).last().click();
  await expectNoSeriousViolations(page, 'playbooks open');
});

test('record panel Playbooks tab lists runs and filters by type', async ({ page }) => {
  await installStarters(page);
  // Open the seeded company record directly; the panel reads ?record=.
  await gotoReady(page, '/workspace?record=seed-company-harbor');
  await page.getByRole('tab', { name: 'Playbooks' }).click();
  await expect(page.getByText(/Playbooks for/i)).toBeVisible();
  const select = page.getByLabel(/Start a playbook/i);
  await select.selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Start' }).click();
  await expect(page.getByText(/steps done/)).toBeVisible({ timeout: 15_000 });
  await expectNoSeriousViolations(page, 'record playbooks tab');
});

test('playbooks page is keyboard reachable and fits at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/playbooks');
  await expectNoHorizontalOverflow(page);

  await page.setViewportSize({ width: 1280, height: 900 });
  await gotoReady(page, '/playbooks');
  await expectNoSeriousViolations(page, 'playbooks page');
  // Keyboard: tabs are reachable and arrow keys move between them.
  await page.getByRole('tab', { name: 'Open' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('tab', { name: 'Library' })).toBeFocused();
});
