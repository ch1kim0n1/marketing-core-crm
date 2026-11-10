import { AxeBuilder } from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';

// M8 auth flow, run against the MSW mock API with the real OIDC code path.
// localStorage['bc.auth.force'] = '1' (test-only flag) switches the app to
// oidc mode; page.route fakes the issuer: discovery, an authorize endpoint
// that redirects straight back to /auth/callback, and a token endpoint that
// returns a JWT-shaped access token.

const ISSUER = 'http://localhost:58080/default';
const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];

const PERSON = { sub: 'e2e-person', name: 'Ada Lovelace', email: 'ada@example.com' };

function base64Url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function fakeAccessToken(claims: Record<string, unknown> = PERSON): string {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return `${base64Url({ alg: 'none', typ: 'JWT' })}.${base64Url({ ...claims, exp, iat: exp - 3600 })}.sig`;
}

type FakeIssuerOptions = {
  wrongState?: boolean;
  claims?: Record<string, unknown>;
};

async function fakeIssuer(page: Page, options: FakeIssuerOptions = {}) {
  // Route on the browser context: MSW's service worker issues the fetch
  // itself for unhandled requests, and page.route does not see those.
  const context = page.context();
  const escaped = ISSUER.replace(/[.:/]/g, '\\$&');
  await context.route(new RegExp(`${escaped}/\\.well-known/openid-configuration`), (route) =>
    route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
        jwks_uri: `${ISSUER}/jwks`,
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['none'],
      }),
    }),
  );
  await context.route(new RegExp(`${escaped}/authorize`), (route) => {
    const url = new URL(route.request().url());
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const state = options.wrongState
      ? 'forged-state'
      : (url.searchParams.get('state') ?? '');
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
        access_token: fakeAccessToken(options.claims ?? PERSON),
        token_type: 'Bearer',
        expires_in: 3600,
      }),
    }),
  );
}

async function gotoReady(page: Page, path = '/') {
  await page.goto(path);
  await page.waitForFunction(() => document.documentElement.getAttribute('data-msw-ready') === 'true');
}

async function forceOidc(page: Page) {
  await page.addInitScript(() => {
    window.localStorage.setItem('bc.auth.force', '1');
  });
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

// Drives the whole sign-in: /login, fake issuer round trip, then waits for
// the workspace step. The mock API starts every person with zero workspaces.
async function signInToWorkspaceStep(page: Page) {
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByLabel('Workspace name')).toBeVisible({ timeout: 15_000 });
}

test('unauthenticated visit goes to /login and passes axe', async ({ page }) => {
  await forceOidc(page);
  await fakeIssuer(page);
  await gotoReady(page, '/');
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeFocused();
  await expectNoSeriousViolations(page, '/login');
});

test('sign in, create a workspace, land in the app, sign out', async ({ page }) => {
  await forceOidc(page);
  await fakeIssuer(page);
  await gotoReady(page, '/');
  await expect(page).toHaveURL(/\/login/);

  await signInToWorkspaceStep(page);
  await expect(page.getByRole('heading', { name: 'Create your workspace' })).toBeVisible();
  await expectNoSeriousViolations(page, 'create workspace step');

  await page.getByLabel('Workspace name').fill('Test Workspace');
  await page.getByRole('button', { name: 'Create workspace' }).click();

  const accountButton = page.getByRole('button', { name: 'Account: Test Workspace' });
  await expect(accountButton).toBeVisible({ timeout: 15_000 });
  await expect(page.getByLabel('Workspace name')).toHaveCount(0);

  await accountButton.click();
  await expect(page.getByText(PERSON.name)).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page).toHaveURL(/\/login/);
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
});

test('a state mismatch shows a plain error with Try again', async ({ page }) => {
  await forceOidc(page);
  await fakeIssuer(page, { wrongState: true });
  await gotoReady(page, '/');
  await expect(page).toHaveURL(/\/login/);

  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('The sign-in response did not match. Try again.')).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByRole('link', { name: 'Try again' })).toBeVisible();
});

test('phone width has no sideways scroll on /login or the create step', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await forceOidc(page);
  await fakeIssuer(page);
  await gotoReady(page, '/');
  await expect(page).toHaveURL(/\/login/);
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(1);

  await signInToWorkspaceStep(page);
  expect(await noSidewaysScroll(page)).toBeLessThanOrEqual(1);
});
