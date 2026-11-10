// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/lib/auth/navigation.ts', () => ({
  goTo: vi.fn(),
}));

import { AUTH_SESSION_KEY, WORKSPACE_CHOICE_KEY } from '../src/lib/auth/config.ts';
import { goTo } from '../src/lib/auth/navigation.ts';
import {
  clearAuthSession,
  decodeJwtPayload,
  getAccessToken,
  getTokenClaims,
  saveAuthSession,
  signOut,
} from '../src/lib/auth/session.ts';

function jwtWith(claims: Record<string, unknown>): string {
  const encode = (value: unknown) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encode({ alg: 'none' })}.${encode(claims)}.sig`;
}

beforeEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
  clearAuthSession();
  vi.mocked(goTo).mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('auth session', () => {
  it('returns the token while valid and null after expiry', () => {
    saveAuthSession('tok-1', Date.now() + 60_000);
    expect(getAccessToken()).toBe('tok-1');
    saveAuthSession('tok-2', Date.now() - 1);
    expect(getAccessToken()).toBeNull();
  });

  it('mirrors the session to sessionStorage and reads it back', () => {
    saveAuthSession('tok-3', Date.now() + 60_000);
    const raw = window.sessionStorage.getItem(AUTH_SESSION_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw ?? '{}') as { token?: string };
    expect(parsed.token).toBe('tok-3');
  });

  it('clearAuthSession removes memory and storage', () => {
    saveAuthSession('tok-4', Date.now() + 60_000);
    clearAuthSession();
    expect(getAccessToken()).toBeNull();
    expect(window.sessionStorage.getItem(AUTH_SESSION_KEY)).toBeNull();
  });
});

describe('decodeJwtPayload', () => {
  it('reads claims without verifying', () => {
    const token = jwtWith({ sub: 'u9', name: 'Grace', email: 'grace@example.com', exp: 123 });
    expect(decodeJwtPayload(token)).toMatchObject({ sub: 'u9', name: 'Grace' });
  });

  it('returns null for malformed tokens', () => {
    expect(decodeJwtPayload('not-a-jwt')).toBeNull();
    expect(decodeJwtPayload('a.!!!.c')).toBeNull();
  });
});

describe('getTokenClaims', () => {
  it('returns null fields without a session', () => {
    expect(getTokenClaims()).toEqual({ sub: null, name: null, email: null });
  });

  it('returns sub, name and email from the token', () => {
    saveAuthSession(jwtWith({ sub: 'u1', name: 'Ada', email: 'ada@example.com' }), Date.now() + 60_000);
    expect(getTokenClaims()).toEqual({ sub: 'u1', name: 'Ada', email: 'ada@example.com' });
  });
});

describe('signOut', () => {
  it('clears the session and workspace choice, then goes to /login', () => {
    saveAuthSession('tok', Date.now() + 60_000);
    window.localStorage.setItem(WORKSPACE_CHOICE_KEY, 'ws-1');
    signOut();
    expect(getAccessToken()).toBeNull();
    expect(window.localStorage.getItem(WORKSPACE_CHOICE_KEY)).toBeNull();
    expect(goTo).toHaveBeenCalledWith('/login');
  });
});
