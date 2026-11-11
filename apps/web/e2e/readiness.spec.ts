import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M11c readiness report against the MSW mocks: keyboard-only use, axe and
// phone width checks.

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

test('readiness page works keyboard only', async ({ page }) => {
  await gotoReady(page, '/readiness');
  await expect(page.getByText('Usable', { exact: true })).toBeVisible();

  // Expand the Fix now area with the keyboard and follow its action link.
  const dataQuality = page.getByRole('region', { name: 'Data quality' });
  const toggle = dataQuality.getByRole('button', { name: /Data quality/ });
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const action = dataQuality.getByRole('link', { name: 'Show contacts without an email' });
  await action.focus();
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/workspace\?/);
  expect(page.url()).toContain('type=contact');
  expect(page.url()).toContain('filter=');
});

test('snapshot saves by keyboard for an admin', async ({ page }) => {
  await gotoReady(page, '/readiness');
  const save = page.getByRole('button', { name: 'Save snapshot' });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByText('Snapshot saved.')).toBeVisible();
});

test('axe finds no serious violations on the readiness page', async ({ page }) => {
  await gotoReady(page, '/readiness');
  await expect(page.getByText('Usable', { exact: true })).toBeVisible();
  await expectNoSeriousViolations(page, 'readiness');
});

test('readiness page has no sideways scroll at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/readiness');
  await expect(page.getByText('Usable', { exact: true })).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
