import { fetchAccessToken } from '../api.ts';
import { getAuthMode } from '../auth/config.ts';
import { startSignIn } from '../auth/oidc.ts';

// Session expiry tracking for the header warning (#21). The access token is a
// JWT; only its exp claim is read, without verifying the signature, and the
// token itself is never stored or logged.
//
// In mock mode there is no token, so tests drive the warning through
// localStorage['bc.session.expires'] holding an ISO timestamp. That key is
// test-only and ignored outside mock mode. In oidc mode the expiry comes from
// the sign-in session token; "Stay signed in" starts a fresh sign-in because
// the app uses short-lived tokens with no silent refresh.

export const SESSION_EXPIRES_KEY = 'bc.session.expires';
export const SESSION_WARN_BEFORE_MS = 5 * 60 * 1000;

function base64UrlToText(value: string): string | null {
  try {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

// Returns the token expiry in milliseconds since the epoch, or null when the
// token is missing, malformed or has no numeric exp claim.
export function decodeJwtExpiryMs(token: string): number | null {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  const text = base64UrlToText(parts[1]);
  if (text === null) return null;
  try {
    const payload = JSON.parse(text) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1000
      : null;
  } catch {
    return null;
  }
}

function mockExpiryMs(): number | null {
  try {
    const raw = window.localStorage.getItem(SESSION_EXPIRES_KEY);
    if (raw === null) return null;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}

// Current session expiry in ms since epoch, or null when unknown (mock mode
// without the test key, or a missing/expired token fetch).
export async function sessionExpiryMs(): Promise<number | null> {
  if (getAuthMode() === 'mock' || typeof window === 'undefined') {
    return typeof window === 'undefined' ? null : mockExpiryMs();
  }
  const token = await fetchAccessToken();
  if (!token) return null;
  return decodeJwtExpiryMs(token);
}

// Re-fetches a token without touching the cached promise in api.ts, then
// returns the new expiry. In oidc mode there is no silent refresh: the button
// starts the sign-in redirect instead, and the page comes back signed in, so
// this returns a promise that never resolves. In dev mode it re-asks the
// dev-token route. Returns null when the refresh fails.
export async function refreshSessionExpiry(): Promise<number | null> {
  if (typeof window === 'undefined') return null;
  const mode = getAuthMode();
  if (mode === 'mock') return mockExpiryMs();
  if (mode === 'oidc') {
    const returnTo = `${window.location.pathname}${window.location.search}`;
    void startSignIn(returnTo).catch(() => {
      // Discovery failed; leave the ended dialog up so the person can retry.
    });
    return new Promise<number | null>(() => {});
  }
  const token = await refreshAccessToken();
  return token ? decodeJwtExpiryMs(token) : null;
}

export async function refreshAccessToken(): Promise<string | null> {
  try {
    const response = await fetch('/api/dev-token', { cache: 'no-store' });
    if (!response.ok) return null;
    const body = (await response.json()) as { token?: string };
    return body.token ?? null;
  } catch {
    return null;
  }
}

// "4:59" style countdown text.
export function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

// Announcement levels: 3 = five minutes left, 2 = two minutes, 1 = one minute,
// 0 = expired, null = outside the warning window.
export function remainingLevel(ms: number): 0 | 1 | 2 | 3 | null {
  if (ms <= 0) return 0;
  if (ms <= 60_000) return 1;
  if (ms <= 120_000) return 2;
  if (ms <= SESSION_WARN_BEFORE_MS) return 3;
  return null;
}

export function levelMessage(level: 0 | 1 | 2 | 3): string {
  switch (level) {
    case 3:
      return 'Your session ends in 5 minutes.';
    case 2:
      return 'Your session ends in 2 minutes.';
    case 1:
      return 'Your session ends in 1 minute.';
    case 0:
      return 'Your session ended.';
  }
}
