// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/auth/navigation.ts', () => ({ goTo: vi.fn() }));
import { goTo } from '../src/lib/auth/navigation.ts';

import { InviteScreen } from '../src/components/invite/InviteScreen.tsx';
import { AUTH_FORCE_KEY } from '../src/lib/auth/config.ts';
import { WORKSPACE_CHOICE_KEY } from '../src/lib/auth/config.ts';
import { saveAuthSession } from '../src/lib/auth/session.ts';
import { server } from '../src/mocks/node.ts';
import { resetMockState } from '../src/mocks/handlers.ts';
import { resetWorkspaceMocks } from '../src/mocks/handlers-workspace.ts';

const BASE = 'http://localhost';
const INVITE_WORKSPACE = 'ws-invite-e2e';
const INVITE_EMAIL = 'invitee.person@example.test';
const MEMBER_ROLE_ID = 'c0000000-0000-4000-8000-000000000003';

function renderScreen() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <InviteScreen />
    </QueryClientProvider>,
  );
}

function jwtWith(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'none' })}.${encode(claims)}.sig`;
}

// The mock reads sub and email claims off the bearer token. Forcing oidc
// mode makes the API client attach the session token to the accept call.
function signInAs(claims: Record<string, unknown>) {
  window.localStorage.setItem(AUTH_FORCE_KEY, '1');
  saveAuthSession(
    jwtWith({ exp: Math.floor(Date.now() / 1000) + 3600, ...claims }),
    Date.now() + 3600_000,
  );
}

async function createInvite(email: string): Promise<string> {
  const response = await fetch(`${BASE}/v1/workspaces/${INVITE_WORKSPACE}/invitations`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'X-Workspace-ID': INVITE_WORKSPACE,
      'Idempotency-Key': crypto.randomUUID(),
    },
    body: JSON.stringify({ email, role_id: MEMBER_ROLE_ID }),
  });
  expect(response.status).toBe(201);
  const body = (await response.json()) as { data: { accept_url: string } };
  const token = new URL(body.data.accept_url).hash.match(/token=([^&]+)/)?.[1];
  expect(token).toBeTruthy();
  return token as string;
}

function setInviteHash(token: string) {
  window.history.replaceState(null, '', `/invite#token=${token}`);
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
  resetWorkspaceMocks();
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/invite');
});
afterEach(() => {
  server.resetHandlers();
  vi.clearAllMocks();
});

describe('InviteScreen token handling', () => {
  it('stores the fragment token, clears the URL and accepts the invite', async () => {
    const token = await createInvite(INVITE_EMAIL);
    setInviteHash(token);
    signInAs({ sub: 'invitee-1', email: INVITE_EMAIL, name: 'Invitee Person' });

    renderScreen();

    await waitFor(() => expect(goTo).toHaveBeenCalledWith('/'));
    // The fragment was consumed: the URL is clean and the stored token is gone.
    expect(window.location.hash).toBe('');
    expect(window.sessionStorage.getItem('bc.invite.token')).toBeNull();
    expect(window.localStorage.getItem(WORKSPACE_CHOICE_KEY)).toBe(INVITE_WORKSPACE);
    // The token is single use: a second accept with it answers 404.
    const again = await fetch(`${BASE}/v1/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer x' },
      body: JSON.stringify({ token }),
    });
    expect(again.status).toBe(404);
  });

  it('accepts from sessionStorage when the person returns after sign-in', async () => {
    const token = await createInvite('returning.person@example.test');
    // Simulates the state after the login round trip: token kept, hash gone.
    window.sessionStorage.setItem('bc.invite.token', token);
    signInAs({ sub: 'invitee-2', email: 'returning.person@example.test' });

    renderScreen();

    await waitFor(() => expect(goTo).toHaveBeenCalledWith('/'));
    expect(window.localStorage.getItem(WORKSPACE_CHOICE_KEY)).toBe(INVITE_WORKSPACE);
  });

  it('shows a friendly message for an unknown or used link', async () => {
    setInviteHash(`bci_${'a'.repeat(43)}`);
    signInAs({ sub: 'invitee-3', email: INVITE_EMAIL });

    renderScreen();

    expect(
      await screen.findByText('This invitation link is not valid or was already used.'),
    ).toBeInTheDocument();
    expect(goTo).not.toHaveBeenCalled();
  });

  it('shows a friendly message when the link is for another email', async () => {
    const token = await createInvite('owner.only@example.test');
    setInviteHash(token);
    signInAs({ sub: 'invitee-4', email: 'someone.else@example.test' });

    renderScreen();

    expect(
      await screen.findByText(/This invitation is for a different email address/),
    ).toBeInTheDocument();
    expect(goTo).not.toHaveBeenCalled();
  });

  it('shows a friendly message on rate limiting and offers retry', async () => {
    const token = await createInvite('patient.person@example.test');
    setInviteHash(token);
    signInAs({ sub: 'invitee-5', email: 'patient.person@example.test' });
    server.use(
      http.post(/\/v1\/invitations\/accept$/, () =>
        HttpResponse.json(
          { error: { code: 'RATE_LIMITED', message: 'Slow down.', request_id: 'r1' } },
          { status: 429 },
        ),
      ),
    );

    renderScreen();

    expect(await screen.findByText('Too many tries. Wait a minute and try again.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(goTo).not.toHaveBeenCalled();
  });
});
