import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_TYPE_ID = '22222222-2222-4222-8222-222222222222';
const CONTACT_COMPANY_RELATION_TYPE_ID = '44444444-4444-4444-8444-444444444444';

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

async function api(page: Page, path: string, method: string, body?: unknown) {
  return page.evaluate(
    async ({ path: requestPath, method: requestMethod, body: requestBody }) => {
      const response = await fetch(requestPath, {
        method: requestMethod,
        headers: {
          'content-type': 'application/json',
          'X-Workspace-ID': 'mock-workspace',
          'Idempotency-Key': crypto.randomUUID(),
        },
        body: requestBody === undefined ? undefined : JSON.stringify(requestBody),
      });
      if (!response.ok) throw new Error(`${requestMethod} ${requestPath} failed: ${response.status}`);
      return response.json();
    },
    { path, method, body },
  );
}

async function seedRecordPanel(page: Page) {
  const company = await api(page, '/v1/objects', 'POST', {
    type_id: COMPANY_TYPE_ID,
    data: { name: 'Harbor Coffee Roasters', domain: 'harborcoffee.example.com', external_id: 'co-1' },
  });
  const contact = await api(page, '/v1/objects', 'POST', {
    type_id: CONTACT_TYPE_ID,
    data: { name: 'Ada Lovelace', email: 'ada@example.com' },
  });
  await api(page, '/v1/relations', 'POST', {
    relation_type_id: CONTACT_COMPANY_RELATION_TYPE_ID,
    source_id: contact.data.id,
    target_id: company.data.id,
  });
  await api(page, '/v1/custom-fields', 'POST', {
    type: 'contact',
    key: 'loyalty_tier',
    label: 'Loyalty tier',
    kind: 'select',
    options: ['gold', 'silver'],
  });
  return { contactId: contact.data.id as string, companyId: company.data.id as string };
}

test('record panel tabs, linked record and phone width', async ({ page }) => {
  await gotoReady(page, '/');
  await seedRecordPanel(page);
  await gotoReady(page, '/workspace');

  await expect(page.getByText('Ada Lovelace')).toBeVisible();
  await page.getByText('Ada Lovelace').click();

  const panel = page.getByRole('complementary', { name: 'Record details' });
  await expect(panel).toBeVisible();
  await expect(page.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByLabel('Loyalty tier')).toBeVisible();
  await expectNoSeriousViolations(page, 'record details tab');

  await page.getByRole('tab', { name: 'History' }).click();
  await expect(page.getByText(/Created with/)).toBeVisible();
  await expectNoSeriousViolations(page, 'record history tab');

  await page.getByRole('tab', { name: 'Source' }).click();
  await expect(page.getByText('Added by hand in Business Core.')).toBeVisible();
  await expectNoSeriousViolations(page, 'record source tab');

  await page.getByRole('tab', { name: 'Connections' }).click();
  const companyButton = page.getByRole('button', { name: 'Open Harbor Coffee Roasters' });
  await expect(companyButton).toBeVisible();
  await expect(page.getByText('contact and company')).toBeVisible();
  await expect(page.getByRole('list', { name: 'Linked records' })).toBeVisible();
  await expectNoSeriousViolations(page, 'record connections tab');

  await companyButton.press('Enter');
  await expect(page.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
  await expect(panel.getByText('Harbor Coffee Roasters').first()).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const metrics = await page.evaluate(() => {
    const panelElement = document.querySelector('.bc-detail-panel');
    return {
      viewport: window.innerWidth,
      panelScroll: panelElement?.scrollWidth ?? 0,
      panelClient: panelElement?.clientWidth ?? 0,
    };
  });
  expect(metrics.panelScroll).toBeLessThanOrEqual(metrics.panelClient + 1);
  expect(metrics.viewport).toBe(390);
});
