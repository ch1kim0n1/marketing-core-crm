import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// Empty storageState clears the shared bc.tour.suppress key so the tour shows.
test.use({ storageState: { cookies: [], origins: [] } });

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const HEADLINES = [
  'Bring your file in',
  'We show what we found',
  'You check it and approve it',
  'Your records appear, with their source',
  'You can always undo',
];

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

function waitForTourPatch(page: Page) {
  return page.waitForResponse(
    (response) =>
      response.url().includes('/v1/me/preferences') && response.request().method() === 'PATCH',
  );
}

test('first load shows the tour and arrow keys walk all five scenes', async ({ page }) => {
  await gotoReady(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(HEADLINES[0]);

  for (const headline of HEADLINES.slice(1)) {
    await page.keyboard.press('ArrowRight');
    await expect(dialog).toContainText(headline);
  }
  await expect(dialog).toContainText('Step 5 of 5');
  await expect(dialog.getByRole('button', { name: 'Import a file' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Try the demo workspace' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Start empty' })).toBeVisible();

  await expectNoSeriousViolations(page, 'tour last scene');
});

test('Esc skips the tour and a reload does not show it again', async ({ page }) => {
  await gotoReady(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  const patched = waitForTourPatch(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await patched;

  await page.reload();
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('the replay event opens the tour again', async ({ page }) => {
  await gotoReady(page);
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  const patched = waitForTourPatch(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await patched;

  await page.evaluate(() => window.dispatchEvent(new Event('bc:replay-tour')));
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(HEADLINES[0]);
});

test('the tour passes axe in dark mode', async ({ page }) => {
  await gotoReady(page);
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark';
  });
  await expectNoSeriousViolations(page, 'tour dark mode');
});
