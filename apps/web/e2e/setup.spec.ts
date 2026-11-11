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

const MESSY_CSV = 'name,email\n messy row,person@example.com\n';
const CLEAN_CSV = 'name,email\nAda Example,ada@example.com\n';

test('home card links to the one-click setup page', async ({ page }) => {
  await gotoReady(page, '/');
  const card = page.locator('section, div').filter({ hasText: 'Set up my CRM in one click' }).first();
  await expect(card.getByText(/undo all of it/)).toBeVisible();
  await card.getByRole('link', { name: 'Set up my CRM' }).click();
  await expect(page).toHaveURL(/\/setup$/);
  await expect(page.getByRole('heading', { name: /Set up my CRM/ })).toBeVisible();
  await expect(
    page.getByRole('link', { name: /Use the guided import/ }),
  ).toBeVisible();
});

test('one-click setup runs files to a result with a needs-review item and undo', async ({ page }) => {
  test.setTimeout(90_000);
  await gotoReady(page, '/setup');

  const messyPath = test.info().outputPath('messy-leads.csv');
  const cleanPath = test.info().outputPath('clean-leads.csv');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(messyPath, MESSY_CSV);
  await writeFile(cleanPath, CLEAN_CSV);

  await page.locator('input[type="file"]').setInputFiles([messyPath, cleanPath]);
  await expect(page.getByText('messy-leads.csv', { exact: true })).toBeVisible();
  await expect(page.getByText('clean-leads.csv', { exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Set up my CRM' }).click();

  // The mock worker finishes fast, so the progress view can be brief. Wait for
  // the result: counts, readiness and the needs-your-eyes section.
  await expect(
    page.getByRole('heading', { name: /Almost there|Your CRM is set up|did not finish/ }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Needs your eyes' })).toBeVisible();
  await expect(page.getByText('Usable')).toBeVisible();
  const reviewLink = page.getByRole('link', { name: 'Review' }).first();
  await expect(reviewLink).toHaveAttribute('href', /\/imports\//);

  await expectNoSeriousViolations(page, 'setup result');

  // Undo everything rolls the run back.
  await page.getByRole('button', { name: 'Undo everything' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/edited are kept/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Undo everything' }).click();
  await expect(page.getByText(/rolled back/i)).toBeVisible();
  await expect(page.getByText('This setup was undone')).toBeVisible();
});

test('setup screen works keyboard only: drop zone, start and result', async ({ page }) => {
  test.setTimeout(90_000);
  await gotoReady(page, '/setup');
  await expectNoSeriousViolations(page, 'setup pick');

  const messyPath = test.info().outputPath('kb-messy.csv');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(messyPath, MESSY_CSV);

  // Tab to the drop zone and open the picker with Enter.
  const dropzone = page.getByRole('button', { name: /Drag files here/ });
  for (let i = 0; i < 40; i += 1) {
    if (await dropzone.evaluate((el) => el === document.activeElement).catch(() => false)) break;
    await page.keyboard.press('Tab');
  }
  await expect(dropzone).toBeFocused();
  const [chooser] = await Promise.all([
    page.waitForEvent('filechooser'),
    page.keyboard.press('Enter'),
  ]);
  await chooser.setFiles(messyPath);
  await expect(page.getByText('kb-messy.csv', { exact: true })).toBeVisible();

  // Tab to the now-enabled primary action and start with Enter.
  const start = page.getByRole('button', { name: 'Set up my CRM' });
  for (let i = 0; i < 40; i += 1) {
    if (await start.evaluate((el) => el === document.activeElement).catch(() => false)) break;
    await page.keyboard.press('Tab');
  }
  await expect(start).toBeFocused();
  await expect(start).toBeEnabled();
  await page.keyboard.press('Enter');

  await expect(
    page.getByRole('heading', { name: /Almost there|Your CRM is set up|did not finish/ }),
  ).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole('heading', { name: 'Needs your eyes' })).toBeVisible();
});

test('no sideways scroll at 390 px and header fits', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/setup');
  await expectNoHorizontalOverflow(page);
  // Phone sheet keeps every link reachable.
  await page.getByRole('button', { name: 'Menu' }).click();
  for (const name of ['Import', 'Workspace', 'Pipeline', 'Segments', 'Campaigns', 'Ask', 'Approvals', 'Overview', 'Readiness', 'Playbooks', 'Settings']) {
    await expect(page.getByRole('link', { name: new RegExp(`^${name}`) }).first()).toBeVisible();
  }
});

test('header fits at desktop widths with Manage grouping', async ({ page }) => {
  for (const width of [1280, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await gotoReady(page, '/');
    await expectNoHorizontalOverflow(page);
    if (width < 1440) {
      const toggle = page.getByRole('button', { name: 'Manage' });
      await expect(toggle).toBeVisible();
      await toggle.click();
      for (const name of ['Approvals', 'Overview', 'Readiness', 'Playbooks']) {
        await expect(page.getByRole('link', { name: new RegExp(`^${name}`) })).toBeVisible();
      }
      await page.keyboard.press('Escape');
    } else {
      await expect(page.getByRole('link', { name: /^Playbooks/ })).toBeVisible();
    }
  }
});
