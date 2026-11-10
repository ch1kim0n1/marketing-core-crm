// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTH_PENDING_KEY,
  AUTH_SESSION_KEY,
} from '../src/lib/auth/config.ts';
import {
  createPkcePair,
  handleAuthCallback,
  pkceChallenge,
  resetDiscoveryCache,
} from '../src/lib/auth/oidc.ts';
import { clearAuthSession, getAccessToken, getTokenClaims } from '../src/lib/auth/session.ts';

const ISSUER = 'https://issuer.test';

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

function stubIssuerFetch(tokenBody: unknown = { access_token: 'tok', expires_in: 3600 }) {
  const fetchMock = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async (input) => {
    const url = String(input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return jsonResponse({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/authorize`,
        token_endpoint: `${ISSUER}/token`,
      });
    }
    if (url === `${ISSUER}/token`) return jsonResponse(tokenBody);
    return jsonResponse({ error: 'not_found' }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_OIDC_ISSUER', ISSUER);
  resetDiscoveryCache();
  window.sessionStorage.clear();
  clearAuthSession();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('pkceChallenge', () => {
  it('matches the RFC 7636 test vector', async () => {
    const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
    await expect(pkceChallenge(verifier)).resolves.toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });
});

describe('createPkcePair', () => {
  it('produces a 43 character verifier and a matching challenge', async () => {
    const { verifier, challenge } = await createPkcePair();
    expect(verifier).toHaveLength(43);
    expect(challenge).toHaveLength(43);
    await expect(pkceChallenge(verifier)).resolves.toBe(challenge);
  });
});

describe('handleAuthCallback', () => {
  it('rejects a state mismatch and clears the pending sign-in', async () => {
    window.sessionStorage.setItem(
      AUTH_PENDING_KEY,
      JSON.stringify({ state: 'right-state', verifier: 'v', returnTo: '/' }),
    );
    const result = await handleAuthCallback(
      new URLSearchParams({ code: 'abc', state: 'wrong-state' }),
    );
    expect(result).toMatchObject({ ok: false, code: 'state' });
    expect(window.sessionStorage.getItem(AUTH_PENDING_KEY)).toBeNull();
  });

  it('rejects when no sign-in is pending', async () => {
    const result = await handleAuthCallback(new URLSearchParams({ code: 'abc', state: 's' }));
    expect(result).toMatchObject({ ok: false, code: 'state' });
  });

  it('rejects a provider error', async () => {
    const result = await handleAuthCallback(new URLSearchParams({ error: 'access_denied' }));
    expect(result).toMatchObject({ ok: false, code: 'denied' });
  });

  it('exchanges the code, stores the session and returns to the remembered page', async () => {
    const token = jwtWith({ sub: 'u1', name: 'Ada', email: 'ada@example.com', exp: 4_000_000_000 });
    const fetchMock = stubIssuerFetch({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
    window.sessionStorage.setItem(
      AUTH_PENDING_KEY,
      JSON.stringify({ state: 'state-1', verifier: 'verifier-1', returnTo: '/workspace' }),
    );

    const result = await handleAuthCallback(new URLSearchParams({ code: 'the-code', state: 'state-1' }));

    expect(result).toEqual({ ok: true, returnTo: '/workspace' });
    expect(getAccessToken()).toBe(token);
    expect(getTokenClaims()).toEqual({ sub: 'u1', name: 'Ada', email: 'ada@example.com' });
    expect(window.sessionStorage.getItem(AUTH_PENDING_KEY)).toBeNull();
    const stored = JSON.parse(window.sessionStorage.getItem(AUTH_SESSION_KEY) ?? '{}') as {
      token?: string;
      expiresAt?: number;
    };
    expect(stored.token).toBe(token);
    expect(stored.expiresAt).toBe(4_000_000_000 * 1000);

    const tokenCall = fetchMock.mock.calls.find(([input]) => String(input) === `${ISSUER}/token`);
    expect(tokenCall).toBeDefined();
    const body = tokenCall?.[1]?.body;
    expect(String(body)).toContain('code_verifier=verifier-1');
    expect(String(body)).toContain('grant_type=authorization_code');
  });

  it('fails cleanly when the token endpoint rejects', async () => {
    const badFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/.well-known/openid-configuration')) {
        return jsonResponse({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
        });
      }
      return jsonResponse({ error: 'invalid_grant' }, 400);
    });
    vi.stubGlobal('fetch', badFetch);
    window.sessionStorage.setItem(
      AUTH_PENDING_KEY,
      JSON.stringify({ state: 's', verifier: 'v', returnTo: '/' }),
    );
    const result = await handleAuthCallback(new URLSearchParams({ code: 'c', state: 's' }));
    expect(result).toMatchObject({ ok: false, code: 'exchange' });
    expect(getAccessToken()).toBeNull();
  });
});
