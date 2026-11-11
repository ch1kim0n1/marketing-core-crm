import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M10 phone checks: real mobile context (touch and meta viewport) at 360 and 390 px.
test.use({ isMobile: true, hasTouch: true });

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const ROUTES = ['/', '/workspace', '/pipeline', '/segments', '/campaigns', '/ask', '/settings'];
const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';

async function open(page: Page, path: string) {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

async function noSeriousViolations(page: Page, step: string) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(serious, `axe violations on ${step}: ${JSON.stringify(serious.map((v) => v.id))}`).toHaveLength(0);
}

async function seedContact(page: Page) {
  await page.evaluate(async (typeId) => {
    const response = await fetch('/v1/objects', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Workspace-ID': 'mock-workspace',
        'Idempotency-Key': crypto.randomUUID(),
      },
      body: JSON.stringify({
        type_id: typeId,
        data: { name: 'Ada Phone', email: 'ada.phone@example.com', lifecycle_stage: 'new' },
      }),
    });
    if (!response.ok) throw new Error(`seed contact failed: ${response.status}`);
  }, CONTACT_TYPE_ID);
}

for (const route of ROUTES) {
  test(`no sideways scroll at 360 and 390 px on ${route}`, async ({ page }) => {
    await open(page, route);
    for (const width of [360, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(overflow, `${route} overflowed at ${width}px`).toBeLessThanOrEqual(1);
    }
  });
}

test('header menu opens and closes by touch and keyboard at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '/workspace');

  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  await expect(menu).toBeVisible();
  await menu.tap();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('link', { name: 'Workspace' })).toBeVisible();
  await expect(page.getByLabel('Search all records')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Commands' })).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeFocused();

  await menu.tap();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Close menu' }).tap();
  await expect(menu).toHaveAttribute('aria-expanded', 'false');
  await expect(menu).toBeFocused();
});

test('record opens as a full-screen sheet and Back closes it at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '/');
  await seedContact(page);
  await open(page, '/workspace');

  await page.getByText('Ada Phone').click();
  const panel = page.getByRole('complementary', { name: 'Record details' });
  await expect(panel).toBeVisible();
  const box = await panel.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.x).toBeLessThanOrEqual(1);
    expect(box.y).toBeLessThanOrEqual(1);
    expect(box.width).toBeGreaterThanOrEqual(389);
    expect(box.width).toBeLessThanOrEqual(391);
    expect(box.height).toBeGreaterThanOrEqual(843);
  }

  await panel.getByRole('button', { name: 'Back' }).tap();
  await expect(panel).toHaveCount(0);
});

test('pipeline board shows one snapped column and the stage picker jumps at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '/pipeline');
  await page.getByRole('button', { name: 'Board' }).tap();

  const board = page.locator('.bc-pipeline-board');
  await expect(board).toBeVisible();
  const picker = page.getByLabel('Jump to pipeline stage');
  await expect(picker).toBeVisible();

  const firstColumn = board.locator('.bc-pipeline-column').first();
  const columnBox = await firstColumn.boundingBox();
  expect(columnBox).not.toBeNull();
  if (columnBox) {
    expect(columnBox.width).toBeGreaterThan(300);
    expect(columnBox.width).toBeLessThanOrEqual(391);
  }
  const scrollable = await board.evaluate((element) => element.scrollWidth > element.clientWidth + 1);
  expect(scrollable).toBe(true);

  await picker.selectOption({ label: 'Won' });
  await expect.poll(() => board.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  const wonColumn = board.locator('.bc-pipeline-column[data-stage="won"]');
  await expect
    .poll(async () => {
      const box = await wonColumn.boundingBox();
      return box !== null && box.x >= -1 && box.x + box.width <= 391;
    })
    .toBe(true);
});

test('command palette dialog fits the phone viewport at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '/workspace');

  await page.getByRole('button', { name: 'Menu', exact: true }).tap();
  await page.getByRole('button', { name: 'Commands' }).tap();
  const dialog = page.getByRole('dialog', { name: 'Command palette' });
  await expect(dialog).toBeVisible();
  const box = await dialog.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(391);
    expect(box.width).toBeLessThanOrEqual(390 - 16 + 1);
    expect(box.height).toBeLessThanOrEqual(Math.ceil(844 * 0.9) + 1);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('visible controls in the main area are at least 44 px tall at 360 px', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await open(page, '/workspace');

  const offenders = await page.locator('main').evaluate((main) => {
    const selector = [
      'a[href]',
      'button',
      'input',
      'select',
      'textarea',
      '[role="button"]',
      '[role="link"]',
      '[role="tab"]',
      '[role="checkbox"]',
      '[role="switch"]',
      '[role="combobox"]',
      '[role="option"]',
    ].join(', ');
    const found: { tag: string; label: string; height: number; width: number }[] = [];
    const seen = new Set<Element>();
    for (const element of main.querySelectorAll(selector)) {
      if (seen.has(element)) continue;
      seen.add(element);
      const html = element as HTMLElement;
      const rect = html.getBoundingClientRect();
      const style = getComputedStyle(html);
      if (rect.width === 0 || rect.height === 0) continue;
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') continue;
      if (html.closest('[hidden], [aria-hidden="true"]')) continue;
      // A checkbox or radio counts through its label, which is the touch target.
      const label = html.matches('input[type="checkbox"], input[type="radio"]') ? html.closest('label') : null;
      if (label !== null && label.getBoundingClientRect().height >= 43.5) continue;
      if (rect.height < 43.5) {
        found.push({
          tag: html.tagName.toLowerCase(),
          label:
            html.getAttribute('aria-label') ??
            html.textContent?.trim().slice(0, 60) ??
            html.getAttribute('href') ??
            '',
          height: Math.round(rect.height * 10) / 10,
          width: Math.round(rect.width * 10) / 10,
        });
      }
    }
    return found;
  });

  expect(offenders, JSON.stringify(offenders)).toHaveLength(0);
});

test('pipeline list hint is fully visible at 375 px', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await open(page, '/pipeline');

  // Narrow screens default to the list view, where the hint used to be
  // clipped inside the horizontal table scroller.
  const hint = page.getByText(
    'Use the stage menu to move a deal. The board view supports drag and drop and keyboard moves.',
  );
  await expect(hint).toBeVisible();
  const box = await hint.boundingBox();
  expect(box).not.toBeNull();
  if (box) {
    expect(box.x).toBeGreaterThanOrEqual(-1);
    expect(box.x + box.width).toBeLessThanOrEqual(376);
  }
  // The hint sits outside the scroll container so it cannot be clipped.
  const insideScroller = await hint.evaluate(
    (element) => element.closest('.bc-table-scroll') !== null,
  );
  expect(insideScroller).toBe(false);
});

test('notification badge sits on the bell icon in the phone menu at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '/workspace');

  const menu = page.getByRole('button', { name: 'Menu', exact: true });
  await menu.tap();
  await expect(menu).toHaveAttribute('aria-expanded', 'true');

  const bell = page.getByRole('button', { name: /Notifications/ });
  await expect(bell).toContainText('2');
  const badge = bell.locator('span span').filter({ hasText: '2' }).first();
  const badgeBox = await badge.boundingBox();
  const bellBox = await bell.boundingBox();
  expect(badgeBox).not.toBeNull();
  expect(bellBox).not.toBeNull();
  if (badgeBox && bellBox) {
    // The badge hugs the icon at the left of the full-width row, not the
    // far right edge of the button.
    expect(badgeBox.x - bellBox.x).toBeLessThan(80);
    expect(badgeBox.y - bellBox.y).toBeLessThan(40);
  }
});

test('axe has no serious or critical issue at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, '/workspace');
  await noSeriousViolations(page, 'workspace');
  await open(page, '/pipeline');
  await page.getByRole('button', { name: 'Board' }).tap();
  await expect(page.getByLabel('Jump to pipeline stage')).toBeVisible();
  await noSeriousViolations(page, 'pipeline board');
});
