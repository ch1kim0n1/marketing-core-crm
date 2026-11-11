import { AUTH_SESSION_KEY, WORKSPACE_CHOICE_KEY, getAuthMode } from './config.ts';
import { goTo } from './navigation.ts';

// OIDC session state for auth mode 'oidc'. The access token lives in memory
// and is mirrored to sessionStorage so a reload keeps the person signed in for
// the tab session. It is never written to localStorage, logs or the URL.
// Storage access is wrapped because browsers can block it.

export type AuthSession = {
  token: string;
  // Milliseconds since epoch. After this the token is treated as absent.
  expiresAt: number;
};

let memorySession: AuthSession | null = null;

function safeSessionStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function safeLocalStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function saveAuthSession(token: string, expiresAt: number): void {
  memorySession = { token, expiresAt };
  const storage = safeSessionStorage();
  if (storage === null) return;
  try {
    storage.setItem(AUTH_SESSION_KEY, JSON.stringify({ token, expiresAt }));
  } catch {
    // Storage full or blocked; the in-memory copy still serves this page.
  }
}

export function clearAuthSession(): void {
  memorySession = null;
  const storage = safeSessionStorage();
  if (storage === null) return;
  try {
    storage.removeItem(AUTH_SESSION_KEY);
  } catch {
    // Ignore storage failures on the way out.
  }
}

function readStoredSession(): AuthSession | null {
  if (memorySession !== null) return memorySession;
  const storage = safeSessionStorage();
  if (storage === null) return null;
  try {
    const raw = storage.getItem(AUTH_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { token?: unknown; expiresAt?: unknown };
    if (typeof parsed.token !== 'string' || typeof parsed.expiresAt !== 'number') {
      return null;
    }
    memorySession = { token: parsed.token, expiresAt: parsed.expiresAt };
    return memorySession;
  } catch {
    return null;
  }
}

// Returns the access token while it is valid, null when missing or expired.
export function getAccessToken(): string | null {
  const session = readStoredSession();
  if (session === null) return null;
  if (session.expiresAt <= Date.now()) return null;
  return session.token;
}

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

// Decodes the JWT payload without verifying the signature. Display and timing
// only; the API verifies the token for real.
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length < 2 || !parts[1]) return null;
  const text = base64UrlToText(parts[1]);
  if (text === null) return null;
  try {
    const payload = JSON.parse(text) as unknown;
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return null;
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

// Claims used for display: the person's name or email, and the subject id.
export function getTokenClaims(): { sub: string | null; name: string | null; email: string | null } {
  const token = getAccessToken();
  if (token === null) return { sub: null, name: null, email: null };
  const payload = decodeJwtPayload(token);
  const read = (key: string): string | null => {
    const value = payload?.[key];
    return typeof value === 'string' && value !== '' ? value : null;
  };
  return { sub: read('sub'), name: read('name'), email: read('email') };
}

// Ends the session and returns to sign-in. The workspace choice is cleared
// too so a different person signing in next does not inherit it. In oidc mode
// the browser first visits the provider logout URL when one can be built.
export function signOut(): void {
  clearAuthSession();
  const storage = safeLocalStorage();
  if (storage !== null) {
    try {
      storage.removeItem(WORKSPACE_CHOICE_KEY);
    } catch {
      // Storage may be blocked; the choice is ignored when unreadable anyway.
    }
  }
  if (getAuthMode() === 'oidc') {
    // Dynamic import keeps the session module free of a static cycle with oidc.ts.
    void import('./oidc.ts')
      .then((mod) => mod.oidcLogoutUrl())
      .then((url) => goTo(url ?? '/login'))
      .catch(() => goTo('/login'));
    return;
  }
  goTo('/login');
}
