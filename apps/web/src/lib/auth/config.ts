// Auth mode and OIDC client configuration. Everything here is NEXT_PUBLIC so
// it is visible in the browser bundle; none of it is secret. The OIDC client
// id doubles as the audience the API expects.

export type AuthMode = 'oidc' | 'dev' | 'mock';

// Test-only escape hatch: Playwright sets localStorage['bc.auth.force'] to '1'
// to run the real OIDC sign-in flow while the MSW mock API stays active.
export const AUTH_FORCE_KEY = 'bc.auth.force';
export const AUTH_SESSION_KEY = 'bc.auth.session';
export const AUTH_PENDING_KEY = 'bc.auth.pending';
export const WORKSPACE_CHOICE_KEY = 'bc.workspace';

function forceOidc(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(AUTH_FORCE_KEY) === '1';
  } catch {
    return false;
  }
}

// Mode from environment alone, safe to call during SSR and hydration.
export function getEnvAuthMode(): AuthMode {
  const explicit = process.env.NEXT_PUBLIC_AUTH_MODE;
  if (explicit === 'oidc' || explicit === 'dev' || explicit === 'mock') return explicit;
  if (process.env.NEXT_PUBLIC_API_MOCKS === '1') return 'mock';
  if (process.env.NODE_ENV === 'development' && !process.env.NEXT_PUBLIC_OIDC_ISSUER) {
    return 'dev';
  }
  return 'oidc';
}

// Runtime mode. The test-only force flag can only upgrade mock API mode to
// oidc; it never downgrades an explicitly configured mode in production
// builds because localStorage is per browser anyway.
export function getAuthMode(): AuthMode {
  if (forceOidc()) return 'oidc';
  return getEnvAuthMode();
}

// Browser-reachable issuer URL. In development the local docker OIDC mock is
// the default so `pnpm dev` works without extra env. Production requires the
// env var; an empty issuer makes sign-in fail with a plain message.
export function oidcIssuer(): string {
  const issuer = process.env.NEXT_PUBLIC_OIDC_ISSUER;
  if (issuer) return issuer.replace(/\/+$/, '');
  if (process.env.NODE_ENV === 'development') return 'http://localhost:58080/default';
  return '';
}

export function oidcClientId(): string {
  return process.env.NEXT_PUBLIC_OIDC_CLIENT_ID || 'bc-dev';
}
