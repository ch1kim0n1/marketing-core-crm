import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M9 QA sweep: every main screen in dark mode with the largest text, and at phone width.
// Axe must find no serious or critical problem, and no page may scroll sideways.

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const ROUTES = ['/', '/workspace', '/pipeline', '/segments', '/campaigns', '/ask', '/settings'];

async function open(page: Page, path: string) {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

async function serious(page: Page) {
  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
}

for (const route of ROUTES) {
  test(`dark mode and extra large text pass axe on ${route}`, async ({ page }) => {
    await page.addInitScript(() => {
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.dataset.textSize = 'xlarge';
    });
    await open(page, route);
    await page.evaluate(() => {
      document.documentElement.dataset.theme = 'dark';
      document.documentElement.dataset.textSize = 'xlarge';
    });
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    const found = await serious(page);
    expect(found, JSON.stringify(found.map((v) => v.id))).toHaveLength(0);
  });

  test(`phone width has no sideways scroll on ${route}`, async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await open(page, route);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(1);
  });
}
