// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/auth/navigation.ts', () => ({
  goTo: vi.fn(),
}));

import { AUTH_FORCE_KEY, WORKSPACE_CHOICE_KEY } from '../src/lib/auth/config.ts';
import { goTo } from '../src/lib/auth/navigation.ts';
import { saveAuthSession, clearAuthSession, getAccessToken } from '../src/lib/auth/session.ts';
import { createApi, fetchAccessToken, getWorkspaceId } from '../src/lib/api.ts';

function jwtWith(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'none' })}.${encode(claims)}.sig`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function forceOidc() {
  window.localStorage.setItem(AUTH_FORCE_KEY, '1');
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  clearAuthSession();
  vi.mocked(goTo).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('fetchAccessToken', () => {
  it('returns null in mock mode', async () => {
    expect(await fetchAccessToken()).toBeNull();
  });

  it('returns the session token in oidc mode', async () => {
    forceOidc();
    const token = jwtWith({ sub: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 });
    saveAuthSession(token, Date.now() + 3600_000);
    expect(await fetchAccessToken()).toBe(token);
  });

  it('returns null in oidc mode without a session', async () => {
    forceOidc();
    expect(await fetchAccessToken()).toBeNull();
  });

  it('fetches the dev token in dev mode', async () => {
    vi.stubEnv('NEXT_PUBLIC_API_MOCKS', '');
    vi.stubEnv('NEXT_PUBLIC_AUTH_MODE', 'dev');
    const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
      async () => jsonResponse({ token: 'dev-token' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    expect(await fetchAccessToken()).toBe('dev-token');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('/api/dev-token');
  });
});

describe('getWorkspaceId in oidc mode', () => {
  it('returns the stored choice', async () => {
    forceOidc();
    window.localStorage.setItem(WORKSPACE_CHOICE_KEY, 'ws-42');
    await expect(getWorkspaceId()).resolves.toBe('ws-42');
  });

  it('auto-selects when the person has exactly one workspace', async () => {
    forceOidc();
    const token = jwtWith({ sub: 'u1' });
    saveAuthSession(token, Date.now() + 3600_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ data: [{ id: 'ws-only', name: 'Only', created_at: '' }] })),
    );
    await expect(getWorkspaceId()).resolves.toBe('ws-only');
    expect(window.localStorage.getItem(WORKSPACE_CHOICE_KEY)).toBe('ws-only');
  });

  it('refuses to guess when several workspaces exist', async () => {
    forceOidc();
    const token = jwtWith({ sub: 'u1' });
    saveAuthSession(token, Date.now() + 3600_000);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        jsonResponse({
          data: [
            { id: 'ws-a', name: 'A', created_at: '' },
            { id: 'ws-b', name: 'B', created_at: '' },
          ],
        }),
      ),
    );
    await expect(getWorkspaceId()).rejects.toThrow('Choose a workspace');
  });
});

describe('getWorkspaceId in mock mode', () => {
  it('keeps the env and mock defaults', async () => {
    await expect(getWorkspaceId()).resolves.toBe('mock-workspace');
  });
});

describe('401 handling in oidc mode', () => {
  it('clears the session and redirects to /login with the page to return to', async () => {
    forceOidc();
    const token = jwtWith({ sub: 'u1' });
    saveAuthSession(token, Date.now() + 3600_000);
    window.localStorage.setItem(WORKSPACE_CHOICE_KEY, 'ws-1');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: { code: 'UNAUTHORIZED' } }, 401)));

    const api = createApi();
    await api.GET('/v1/workspaces');

    expect(getAccessToken()).toBeNull();
    expect(goTo).toHaveBeenCalledWith('/login?next=%2F');
  });

  it('does not redirect while on /login', async () => {
    forceOidc();
    window.history.pushState({}, '', '/login');
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: {} }, 401)));
    const api = createApi();
    await api.GET('/v1/workspaces');
    expect(goTo).not.toHaveBeenCalled();
    window.history.pushState({}, '', '/');
  });

  it('ignores 401 in mock mode', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse({ error: {} }, 401)));
    const api = createApi();
    await api.GET('/v1/workspaces');
    expect(goTo).not.toHaveBeenCalled();
  });
});
