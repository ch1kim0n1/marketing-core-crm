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

test('ask answers with sources and opens the cited company', async ({ page }) => {
  await gotoReady(page, '/ask');
  await expect(page.getByRole('heading', { name: 'Ask' })).toBeVisible();
  await expect(
    page.getByText('Answers come only from records you can see. The assistant cannot change anything.'),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Who works at Harbor Coffee?' }).click();

  const answer = page.getByRole('region', { name: 'Assistant answer' });
  await expect(answer).toBeVisible();
  const sources = answer.getByRole('list', { name: 'Sources' });
  await expect(sources).toBeVisible();
  await expect(sources.getByText('Company')).toBeVisible();
  await expect(sources.getByText(/Fields:/)).toBeVisible();

  const sourceLink = sources.getByRole('link', { name: 'Harbor Coffee Roasters' });
  await expect(sourceLink).toHaveAttribute('href', '/workspace?record=seed-company-harbor');

  await expectNoSeriousViolations(page, '/ask with answer');

  await sourceLink.click();

  await expect(page).toHaveURL(/\/workspace\?record=seed-company-harbor/);
  const panel = page.getByRole('complementary', { name: 'Record details' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('Harbor Coffee Roasters').first()).toBeVisible();
});

test('ask shows the no-evidence sentence for an unmatched question', async ({ page }) => {
  await gotoReady(page, '/ask');
  await page.getByLabel('Your question').fill('Is there anything about zeppelins?');
  await page.getByRole('button', { name: 'Ask', exact: true }).click();

  const answer = page.getByRole('region', { name: 'Assistant answer' });
  await expect(answer).toBeVisible();
  await expect(
    answer.getByText('I could not find an answer in the records you can see.'),
  ).toBeVisible();
});

test('export runs to ready and shows the download button', async ({ page }) => {
  await gotoReady(page, '/settings');
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();

  await page.getByRole('button', { name: 'Start export' }).click();
  await expect(page.getByText('Waiting to start')).toBeVisible();
  await expect(page.getByText('Building your export')).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Ready to download')).toBeVisible({ timeout: 15_000 });

  const download = page.getByRole('link', { name: 'Download export' });
  await expect(download).toBeVisible();
  await expect(download).toHaveAttribute('href', /\/v1\/exports\/[^/]+\/download/);
  await expect(page.getByText(/Checksum:/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Copy checksum' })).toBeVisible();
});

test('team tab shows capabilities in plain words', async ({ page }) => {
  await gotoReady(page, '/settings');
  await page.getByRole('tab', { name: 'Team and access' }).click();

  const panel = page.locator('#settings-panel-team');
  await expect(panel.getByText('Everything', { exact: true })).toBeVisible();
  await expect(panel.getByText('See records', { exact: true })).toBeVisible();
  await expect(panel.getByText('Owner', { exact: true })).toBeVisible();
  await expect(panel.getByText('Viewer', { exact: true })).toBeVisible();
  await expect(
    panel.getByText('Roles are managed by the workspace owner for now.'),
  ).toBeVisible();
});

test('activity log lists events and pages forward', async ({ page }) => {
  await gotoReady(page, '/settings');
  await page.getByRole('tab', { name: 'Activity log' }).click();

  const panel = page.locator('#settings-panel-activity');
  await expect(panel.getByText('Showing 25 events')).toBeVisible();
  await expect(panel.getByText(/Created a contact|Updated a deal|Ran an import/).first()).toBeVisible();

  await panel.getByRole('button', { name: 'Load more' }).click();
  await expect(panel.getByText('Showing 50 events')).toBeVisible();
});

test('axe finds no serious violations on ask and settings tabs', async ({ page }) => {
  await gotoReady(page, '/ask');
  await page.getByRole('button', { name: 'Which deals are open?' }).click();
  await expect(page.getByRole('region', { name: 'Assistant answer' })).toBeVisible();
  await expectNoSeriousViolations(page, '/ask with answer');

  await gotoReady(page, '/settings');
  await expectNoSeriousViolations(page, '/settings export tab');

  await page.getByRole('tab', { name: 'Team and access' }).click();
  await expect(page.locator('#settings-panel-team').getByText('Everything')).toBeVisible();
  await expectNoSeriousViolations(page, '/settings team tab');

  await page.getByRole('tab', { name: 'Activity log' }).click();
  await expect(page.locator('#settings-panel-activity').getByText('Showing 25 events')).toBeVisible();
  await expectNoSeriousViolations(page, '/settings activity tab');
});
