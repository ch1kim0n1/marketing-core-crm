import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M11b governed agent surface against the MSW mocks: approvals queue,
// management overview, agent rules in settings and the Ask propose tab.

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

function noSidewaysScroll(page: Page) {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

test('approvals queue approves a plan by keyboard only', async ({ page }) => {
  await gotoReady(page, '/approvals');
  const card = page.locator('article[aria-label="Update Website redesign amount"]');
  await expect(card).toBeVisible();
  await expect(card.getByText('Waiting for review')).toBeVisible();

  // Keyboard only: focus the Approve button and press Enter, no mouse.
  const approve = card.getByRole('button', { name: 'Approve' });
  await approve.focus();
  await page.keyboard.press('Enter');

  // The decided plan leaves Open and shows Done under Decided.
  await expect(card).toBeHidden();
  await page.getByRole('tab', { name: 'Decided' }).click();
  const decided = page.locator('article[aria-label="Update Website redesign amount"]');
  await expect(decided.getByText('Done', { exact: true }).first()).toBeVisible();
  await expect(decided.getByRole('button', { name: 'Undo' })).toBeVisible();
});

test('approvals queue rejects a plan with a reason', async ({ page }) => {
  await gotoReady(page, '/approvals');
  const card = page.locator('article[aria-label="Move SEO audit to Proposal"]');
  await card.getByRole('button', { name: 'Reject' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText('Reject this plan?')).toBeVisible();
  await dialog.getByLabel('Reason (optional)').fill('Wrong stage for now.');
  await dialog.getByRole('button', { name: 'Reject plan' }).click();

  await page.getByRole('tab', { name: 'Decided' }).click();
  const decided = page.locator('article[aria-label="Move SEO audit to Proposal"]');
  await expect(decided.getByText('Rejected', { exact: true }).first()).toBeVisible();
  await expect(decided.getByText('Wrong stage for now.')).toBeVisible();
});

test('approvals queue undoes a done plan after confirmation', async ({ page }) => {
  await gotoReady(page, '/approvals');
  await page.getByRole('tab', { name: 'Decided' }).click();
  const card = page.locator('article[aria-label="Raise Spring email series budget"]');
  await card.getByRole('button', { name: 'Undo' }).click();

  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Undo this plan?' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Undo plan' }).click();
  await expect(card.getByText('Undone', { exact: true }).first()).toBeVisible();
});

test('ask propose changes returns a plan card', async ({ page }) => {
  await gotoReady(page, '/ask');
  await page.getByRole('tab', { name: 'Propose changes' }).click();
  const box = page.getByLabel('What should the assistant change?');
  await box.fill('move the retainer deal to won');
  await expect(page.getByText('29 of 1000 characters')).toBeVisible();
  await page.getByRole('button', { name: 'Propose changes' }).click();

  const card = page.locator('article[aria-label^="Assistant plan:"]');
  await expect(card).toBeVisible();
  await expect(card.getByText('Assistant', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Approve' })).toBeVisible();
});

test('settings agent tab saves delegation rules', async ({ page }) => {
  await gotoReady(page, '/settings?tab=agent');
  await expect(page.getByRole('tab', { name: 'Agent' })).toHaveAttribute('aria-selected', 'true');
  const agentPanel = page.locator('#settings-panel-agent');
  await expect(agentPanel.getByText('Add records', { exact: true })).toBeVisible();
  await expect(agentPanel.getByText('Move deal stages', { exact: true })).toBeVisible();

  const permission = page.getByLabel('Permission for Edit records');
  await permission.selectOption({ label: 'Run by itself' });
  const limit = page.getByLabel('Daily limit for Edit records');
  await expect(limit).toBeVisible();
  await limit.fill('50');
  await page.getByRole('button', { name: 'Save rules' }).click();
  await expect(page.getByText('Rules saved.')).toBeVisible();
});

test('overview renders people, agent work and activity', async ({ page }) => {
  await gotoReady(page, '/overview');
  const people = page.getByRole('region', { name: 'People' });
  await expect(people).toBeVisible();
  await expect(people.getByText('avery.sample@example.test')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Agent work' })).toBeVisible();
  await expect(page.getByText('Plans waiting')).toBeVisible();
  await expect(page.getByRole('region', { name: 'Recent activity' })).toBeVisible();
});

test('approvals nav link shows the open count badge', async ({ page }) => {
  await gotoReady(page, '/overview');
  // Approvals sits inside the Manage group below 1440px.
  await page.getByRole('button', { name: 'Manage' }).click();
  const link = page.getByRole('link', { name: 'Approvals' });
  await expect(link).toContainText('2');
});

test('axe finds no serious violations on approvals, overview and agent settings', async ({ page }) => {
  await gotoReady(page, '/approvals');
  await expect(page.getByText('Update Website redesign amount')).toBeVisible();
  await expectNoSeriousViolations(page, '/approvals');

  await gotoReady(page, '/overview');
  await expect(page.getByRole('region', { name: 'People' })).toBeVisible();
  await expectNoSeriousViolations(page, '/overview');

  await gotoReady(page, '/settings?tab=agent');
  await expect(page.locator('#settings-panel-agent').getByText('Add records', { exact: true })).toBeVisible();
  await expectNoSeriousViolations(page, 'settings agent tab');
});

test('approvals and overview do not scroll sideways at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/approvals');
  await expect(page.getByText('Update Website redesign amount')).toBeVisible();
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0);

  await gotoReady(page, '/overview');
  await expect(page.getByRole('region', { name: 'People' })).toBeVisible();
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(0);
});
