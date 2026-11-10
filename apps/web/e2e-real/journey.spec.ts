import { randomUUID } from 'node:crypto';

import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// Full-stack journey with no mocks: sign in at the OIDC issuer, create a workspace, see the
// first-run tour, import a CSV through the real API and worker, and find the contacts in the
// workspace. Each run uses a fresh person, so it never depends on earlier data.

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

async function signIn(page: Page, subject: string) {
  await page.goto('/');
  await expect(page).toHaveURL(/\/login/);
  // On a cold dev server the button can show before the page is ready to react, so click
  // again until the browser has really left for the issuer.
  await expect(async () => {
    await page.getByRole('button', { name: 'Sign in' }).click({ timeout: 2_000 });
    await expect(page).toHaveURL(/58080/, { timeout: 4_000 });
  }).toPass({ timeout: 60_000 });
  // The mock issuer shows its own login form.
  await page.locator('input[name="username"]').fill(subject);
  await page.locator('input[type="submit"]').click();
}

test('new person signs in, creates a workspace, imports a file and finds the contacts', async ({ page }) => {
  const subject = `e2e-${randomUUID().slice(0, 8)}`;
  await signIn(page, subject);

  // First sign-in: no workspace yet, so the app asks for a name.
  await expect(page.getByRole('heading', { name: 'Create your workspace' })).toBeVisible({ timeout: 20_000 });
  const serious = async (label: string) => {
    const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
    const bad = results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(bad, `${label}: ${JSON.stringify(bad.map((v) => v.id))}`).toHaveLength(0);
  };
  await serious('create workspace');
  await page.getByLabel('Workspace name').fill('Acme Studio');
  await page.getByRole('button', { name: 'Create workspace' }).click();

  // The tour shows once for a new person.
  const tour = page.getByRole('dialog');
  await expect(tour).toBeVisible({ timeout: 20_000 });
  await page.keyboard.press('Escape');
  await expect(tour).toBeHidden();

  // Import through the real API and worker.
  await expect(page.getByRole('heading', { name: /Bring your data/ })).toBeVisible();
  await page.getByRole('button', { name: 'Import a file' }).click();
  await page.locator('input[type="file"]').setInputFiles('public/samples/contacts-sample.csv');
  await expect(page.getByRole('heading', { name: 'Review what we found' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Continue to mapping' }).click();
  await expect(page.getByRole('heading', { name: 'Map your columns' })).toBeVisible();
  await page.getByRole('button', { name: 'Save mapping' }).click();
  await expect(page.getByText('Mapping saved. Now check every row.')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Check my data' }).click();
  await expect(page.getByRole('heading', { name: 'Check your data' })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Approve and import' }).click();
  await expect(page.getByRole('heading', { name: 'Import finished' })).toBeVisible({ timeout: 90_000 });

  // The records are really in this workspace.
  await page.getByRole('link', { name: 'Open your workspace' }).click();
  await expect(page).toHaveURL(/\/workspace/);
  await expect(page.getByRole('heading', { level: 1, name: 'Workspace' })).toBeVisible();
  await expect(page.getByRole('row').nth(1)).toBeVisible({ timeout: 30_000 });
  await serious('workspace');

  // A reload keeps the person signed in and in the same workspace.
  await page.reload();
  await expect(page.getByRole('heading', { level: 1, name: 'Workspace' })).toBeVisible({ timeout: 20_000 });

  // Sign out goes back to the login page and the app is closed to anonymous visitors.
  await page.getByRole('button', { name: /^Account:/ }).click();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await page.goto('/workspace');
  await expect(page).toHaveURL(/\/login/);
});

test('a second person cannot see the first person\'s workspace', async ({ browser }) => {
  const a = await (await browser.newContext()).newPage();
  const b = await (await browser.newContext()).newPage();
  const name = `Private ${randomUUID().slice(0, 6)}`;

  await signIn(a, `e2e-a-${randomUUID().slice(0, 6)}`);
  await expect(a.getByRole('heading', { name: 'Create your workspace' })).toBeVisible({ timeout: 20_000 });
  await a.getByLabel('Workspace name').fill(name);
  await a.getByRole('button', { name: 'Create workspace' }).click();
  await expect(a.getByRole('button', { name: new RegExp(name) })).toBeVisible({ timeout: 20_000 });

  await signIn(b, `e2e-b-${randomUUID().slice(0, 6)}`);
  await expect(b.getByRole('heading', { name: 'Create your workspace' })).toBeVisible({ timeout: 20_000 });
  await expect(b.getByText(name)).toHaveCount(0);
});
