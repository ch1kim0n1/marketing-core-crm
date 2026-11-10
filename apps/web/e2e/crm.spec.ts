import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';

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

// Seeds three synthetic contacts so the new segment has real members to page.
async function seedContacts(page: Page) {
  await page.evaluate(async (typeId) => {
    const headers = {
      'content-type': 'application/json',
      'X-Workspace-ID': 'mock-workspace',
      'Idempotency-Key': crypto.randomUUID(),
    };
    const rows = [
      { name: 'Ada Lovelace', email: 'ada@example.com', lifecycle_stage: 'qualified' },
      { name: 'Grace Hopper', email: 'grace@example.com', lifecycle_stage: 'qualified' },
      { name: 'Alan Turing', email: 'alan@example.com', lifecycle_stage: 'new' },
    ];
    for (const data of rows) {
      const response = await fetch('/v1/objects', {
        method: 'POST',
        headers,
        body: JSON.stringify({ type_id: typeId, data }),
      });
      if (!response.ok) throw new Error(`seed contact failed: ${response.status}`);
    }
  }, CONTACT_TYPE_ID);
}

test('W2: build a segment, save it, see members, create a campaign with it', async ({ page }) => {
  await gotoReady(page, '/');
  await seedContacts(page);

  await page.goto('/segments');
  await expect(page.getByRole('heading', { name: 'Segments' })).toBeVisible();
  await expect(page.getByText('Qualified contacts')).toBeVisible();

  await page.getByLabel('Segment name').fill('Paying stage');
  await page.getByLabel('Field for condition 1').selectOption('lifecycle_stage');
  await page.getByLabel('Value for condition 1').fill('qualified');
  await page.getByRole('button', { name: 'Add condition' }).click();
  await page.getByLabel('Field for condition 2').selectOption('email');
  await page.getByLabel('Operator for condition 2').selectOption('is_not_empty');

  await expect(
    page.getByText('Contacts where Stage equals qualified AND Email is not empty'),
  ).toBeVisible();

  await page.getByRole('button', { name: 'Save segment' }).click();

  const members = page.getByRole('region', { name: 'Members of Paying stage' });
  await expect(members.getByText('2 members')).toBeVisible();
  await expect(members.getByText('Ada Lovelace')).toBeVisible();
  await expect(members.getByText('Grace Hopper')).toBeVisible();
  await expect(members.getByText('Alan Turing')).toHaveCount(0);
  await expectNoSeriousViolations(page, 'segments');

  await page.getByRole('link', { name: 'Campaigns' }).click();
  await expect(page.getByRole('heading', { name: 'Campaigns' })).toBeVisible();
  await expect(page.getByText('Spring email series')).toBeVisible();

  await page.getByLabel('Campaign name').fill('Spring push');
  await page.getByLabel('Channel').selectOption('email');
  await page.getByLabel('Status').selectOption('active');
  await page.getByLabel('Budget').fill('500');
  await page.getByLabel('Audience segment').selectOption({ label: 'Paying stage' });
  await page.getByRole('button', { name: 'Create campaign' }).click();

  const detail = page.getByRole('complementary', { name: 'Campaign details' });
  // The breadcrumb and the panel title both show the campaign name.
  await expect(detail.getByText('Spring push').first()).toBeVisible();
  await expect(detail.getByText(/Paying stage · 2 members/)).toBeVisible();
  await expect(detail.getByText('$500.00')).toBeVisible();
  await expect(detail.getByText('Not tracked yet')).toHaveCount(2);
  await expectNoSeriousViolations(page, 'campaigns');
});

test('has no serious axe violations on segments and campaigns', async ({ page }) => {
  await gotoReady(page, '/segments');
  await expect(page.getByText('Qualified contacts')).toBeVisible();
  await expectNoSeriousViolations(page, 'segments list');

  await page.goto('/campaigns');
  await expect(page.getByText('Spring email series')).toBeVisible();
  await expectNoSeriousViolations(page, 'campaigns list');
});
