import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M11a settings surface against the MSW mocks: members, invitations, the
// workspace tab and the invite page.

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
const MEMBER_EMAIL = 'avery.sample@example.test';
const VIEWER_EMAIL = 'blake.example@example.test';

async function gotoReady(page: Page, path: string) {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

async function openTab(page: Page, name: string) {
  await page.getByRole('tab', { name }).click();
  await expect(page.getByRole('tab', { name })).toHaveAttribute('aria-selected', 'true');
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

test('members tab lists people and changes a role', async ({ page }) => {
  await gotoReady(page, '/settings');
  await openTab(page, 'Members');

  await expect(page.getByText(MEMBER_EMAIL)).toBeVisible();
  await expect(page.getByText('casey.example@example.test')).toBeVisible();
  await expect(page.getByText('Joined')).toBeVisible();

  const row = page.getByRole('row').filter({ hasText: MEMBER_EMAIL });
  const roleSelect = row.getByLabel(`Role for ${MEMBER_EMAIL}`);
  await roleSelect.selectOption({ label: 'Viewer' });
  await expect(roleSelect).toHaveValue('c0000000-0000-4000-8000-000000000004');
  await expect(row.getByText('See records', { exact: true })).toBeVisible();

  await expectNoSeriousViolations(page, 'members tab');
});

test('invite link is created once with copy support, then revoked', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await gotoReady(page, '/settings');
  await openTab(page, 'Members');
  await expect(page.getByText(MEMBER_EMAIL)).toBeVisible();

  // Keyboard path: tab from the email field to the role select, pick a role,
  // then tab to the create button and press Enter.
  const email = page.getByLabel('Email address');
  await email.fill('new.hire@example.test');
  const roleSelect = page.getByLabel('Invitation role');
  await roleSelect.selectOption({ label: 'Member' });
  await roleSelect.press('Tab');
  const createButton = page.getByRole('button', { name: 'Create invite link' });
  await expect(createButton).toBeFocused();
  await page.keyboard.press('Enter');

  const linkBox = page.getByRole('region', { name: 'Invitation link' });
  await expect(linkBox).toBeVisible();
  await expect(
    linkBox.getByText(
      'We do not send email. Copy this link and send it yourself. It works once and expires in 7 days.',
    ),
  ).toBeVisible();
  const linkInput = linkBox.getByRole('textbox', { name: 'Invitation link' });
  await expect(linkInput).toHaveValue(/\/invite#token=bci_/);

  await linkBox.getByRole('button', { name: 'Copy invitation link' }).click();
  await expect(linkBox.getByRole('button', { name: 'Copy invitation link' })).toContainText('Copied');

  await linkBox.getByRole('button', { name: 'Done' }).click();
  await expect(linkBox).toHaveCount(0);
  await expect(page.getByRole('textbox', { name: 'Invitation link' })).toHaveCount(0);

  const pending = page.getByRole('region', { name: 'Pending invitations' });
  await expect(pending.getByText('new.hire@example.test')).toBeVisible();
  await pending.getByRole('button', { name: 'Revoke' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByText(/stops working right away/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Revoke link' }).click();
  await expect(pending.getByText('new.hire@example.test')).toHaveCount(0);

  await expectNoSeriousViolations(page, 'invite flow');
});

test('removing a member asks for confirmation and reports the counts', async ({ page }) => {
  await gotoReady(page, '/settings');
  await openTab(page, 'Members');
  await expect(page.getByText(VIEWER_EMAIL)).toBeVisible();

  const row = page.getByRole('row').filter({ hasText: VIEWER_EMAIL });
  await row.getByRole('button', { name: 'Remove' }).click();

  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByText(
      new RegExp(`${VIEWER_EMAIL.replace('.', '\\.')} from this workspace\\? Their API keys and webhooks stop working`),
    ),
  ).toBeVisible();
  await dialog.getByRole('button', { name: `Remove ${VIEWER_EMAIL}` }).click();

  await expect(
    page.getByText(`Removed ${VIEWER_EMAIL}. 0 API keys and 0 webhooks were turned off.`),
  ).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: VIEWER_EMAIL })).toHaveCount(0);
});

test('workspace tab shows retention and deletes only with the exact name', async ({ page }) => {
  await gotoReady(page, '/settings');
  await openTab(page, 'Workspace');

  await expect(page.getByText('Workspace id: mock-workspace')).toBeVisible();
  await expect(page.getByText('Uploaded files are kept for 30 days, then removed.')).toBeVisible();
  await expect(page.getByText('The activity log is kept for 365 days.')).toBeVisible();
  await expectNoSeriousViolations(page, 'workspace tab');

  const deleteSection = page.locator('section[aria-label="Delete workspace"]');
  await deleteSection
    .getByRole('button', { name: 'Delete workspace', exact: true })
    .click();
  const dialog = page.getByRole('dialog');
  const confirm = dialog.getByRole('button', { name: 'Delete workspace' });
  await expect(confirm).toBeDisabled();

  await dialog.getByLabel(/Type the workspace name/).fill('workspace');
  await expect(confirm).toBeDisabled();
  await dialog.getByLabel(/Type the workspace name/).fill('Workspace');
  await expect(confirm).toBeEnabled();
  await confirm.click();

  // Deleting signs the person out of the workspace and lands on the picker.
  await expect(page).toHaveURL(/\/$/);
});

test('AI tab toggles the assistant and asks for terms consent', async ({ page }) => {
  await gotoReady(page, '/settings');
  await openTab(page, 'AI');

  const toggle = page.getByRole('checkbox', { name: /Let the assistant answer questions/ });
  await expect(toggle).toBeChecked();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();

  await page.getByRole('button', { name: 'Set a key' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^API key$/).fill('sk-e2e-consent-key-1234567890');
  await dialog.getByRole('button', { name: 'Save key' }).click();
  await expect(
    dialog.getByText('Confirm your provider terms before saving the key.'),
  ).toBeVisible();
  await dialog.getByRole('checkbox').check();
  await dialog.getByRole('button', { name: 'Save key' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('Using your key ending in 7890')).toBeVisible();

  await expectNoSeriousViolations(page, 'AI tab');
});

test('custom fields rename and archive from the settings tab', async ({ page }) => {
  // The seed fetch needs a real origin, so land on the app first.
  await gotoReady(page, '/');
  await page.evaluate(async () => {
    const response = await fetch('/v1/custom-fields', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Workspace-ID': 'mock-workspace',
        'Idempotency-Key': 'e2e-custom-field-seed-0001',
      },
      body: JSON.stringify({
        type: 'contact',
        key: 'plan_tier',
        label: 'Plan tier',
        kind: 'text',
      }),
    });
    if (!response.ok) throw new Error(`seed custom field failed: ${response.status}`);
  });

  await gotoReady(page, '/settings');
  await openTab(page, 'Custom fields');
  await expect(page.getByText('Plan tier')).toBeVisible();

  await page.getByRole('button', { name: 'Rename' }).click();
  await page.getByLabel('New name for Plan tier').fill('Plan level');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Plan level')).toBeVisible();

  await page.getByRole('button', { name: 'Archive' }).click();
  const archived = page.getByRole('region', { name: 'Archived fields' });
  await expect(archived.getByText('Plan level')).toBeVisible();

  await archived.getByRole('button', { name: 'Restore' }).click();
  await expect(archived).toHaveCount(0);
  await expect(page.getByText('Plan level')).toBeVisible();
});

test('settings has no sideways scroll at 390 px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gotoReady(page, '/settings');
  await openTab(page, 'Members');
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(1);
  await openTab(page, 'Workspace');
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(1);
});

// ------------------------------------------------------------- invite page
// The invite flow runs the real OIDC path like auth.spec.ts: the fake issuer
// signs the person in, the invite link is created in the Members tab, and the
// accept call joins the new workspace.

const ISSUER = 'http://localhost:58080/default';
const PERSON = { sub: 'e2e-invitee', name: 'Ivy Invitee', email: 'ivy.invitee@example.test' };

function base64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function fakeAccessToken(claims: Record<string, unknown>): string {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${base64Url({ alg: 'none', typ: 'JWT' })}.${base64Url({ ...claims, exp, iat: exp - 3600 })}.sig`;
}

async function fakeIssuer(page: Page) {
  const context = page.context();
  const escaped = ISSUER.replace(/[.:/]/g, '\\$&');
  await context.route(new RegExp(`${escaped}/\\.well-known/openid-configuration`), (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
      }),
    }),
  );
  await context.route(new RegExp(`${escaped}/authorize`), (route) => {
    const url = new URL(route.request().url());
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state') ?? '';
    return route.fulfill({
      status: 302,
      headers: { location: `${redirectUri}?code=mock-auth-code&state=${encodeURIComponent(state)}` },
      body: '',
    });
  });
  await context.route(new RegExp(`${escaped}/token`), (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        access_token: fakeAccessToken(PERSON),
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    }),
  );
}

async function signInAndCreateWorkspace(page: Page, workspaceName: string) {
  await page.addInitScript(() => {
    window.localStorage.setItem('bc.auth.force', '1');
  });
  await fakeIssuer(page);
  await gotoReady(page, '/');
  await expect(page).toHaveURL(/\/login/);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Workspace name').fill(workspaceName);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(
    page.getByRole('button', { name: `Account: ${workspaceName}` }),
  ).toBeVisible({ timeout: 15_000 });
}

test('invite link accepts and opens the workspace', async ({ page }) => {
  await signInAndCreateWorkspace(page, 'Invite Test WS');

  await gotoReady(page, '/settings');
  await openTab(page, 'Members');
  await page.getByLabel('Email address').fill(PERSON.email);
  await page.getByLabel('Invitation role').selectOption({ label: 'Member' });
  await page.getByRole('button', { name: 'Create invite link' }).click();

  const linkBox = page.getByRole('region', { name: 'Invitation link' });
  const acceptUrl = await linkBox.getByRole('textbox', { name: 'Invitation link' }).inputValue();
  expect(acceptUrl).toContain('/invite#token=bci_');

  // Opening the link stores the token, clears the fragment and accepts.
  await page.goto(acceptUrl);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
  await expect(page).toHaveURL(/\/$/, { timeout: 15_000 });
  await expect(page.getByRole('button', { name: 'Account: Invite Test WS' })).toBeVisible();

  // The token is single use: opening the same link again shows the friendly error.
  await page.goto(acceptUrl);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
  await expect(
    page.getByText('This invitation link is not valid or was already used.'),
  ).toBeVisible({ timeout: 15_000 });
});

test('invite page shows friendly errors and stays axe clean', async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.setItem('bc.auth.force', '1');
  });
  await fakeIssuer(page);
  await gotoReady(page, `/invite#token=bci_${'a'.repeat(43)}`);
  // Signed out: the gate sends the person through login and back. The invite
  // page skips workspace resolution, so sign-in lands straight on /invite.
  await expect(page).toHaveURL(/\/login\?next=/);
  await page.getByRole('button', { name: 'Sign in' }).click();

  // The stored token is retried after sign-in and fails with the 404 message.
  await expect(page).toHaveURL(/\/invite/, { timeout: 15_000 });
  await expect(
    page.getByText('This invitation link is not valid or was already used.'),
  ).toBeVisible({ timeout: 15_000 });

  const results = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  const serious = results.violations.filter(
    (violation) => violation.impact === 'serious' || violation.impact === 'critical',
  );
  expect(serious, `axe violations on /invite: ${JSON.stringify(serious.map((v) => v.id))}`).toHaveLength(0);
});
