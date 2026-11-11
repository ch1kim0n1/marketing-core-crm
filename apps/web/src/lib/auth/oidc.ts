import {
  AUTH_PENDING_KEY,
  oidcAudience,
  oidcClientId,
  oidcIssuer,
  oidcLogoutStyle,
} from './config.ts';
import { decodeJwtPayload, saveAuthSession } from './session.ts';

// OpenID Connect authorization code flow with PKCE. Public client, provider
// neutral: endpoints come from the issuer's discovery document. No new
// dependency; Web Crypto and fetch do the work.

export type OidcEndpoints = {
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  endSessionEndpoint: string | null;
};

export type PendingSignIn = {
  state: string;
  verifier: string;
  returnTo: string;
};

export type CallbackResult =
  | { ok: true; returnTo: string }
  | { ok: false; code: 'denied' | 'state' | 'exchange' | 'unreachable'; message: string };

let discoveryCache: Promise<OidcEndpoints> | null = null;

export function resetDiscoveryCache(): void {
  discoveryCache = null;
}

export async function discoverEndpoints(): Promise<OidcEndpoints> {
  discoveryCache ??= (async () => {
    const issuer = oidcIssuer();
    if (issuer === '') {
      throw new Error('Sign-in is not configured. Set NEXT_PUBLIC_OIDC_ISSUER.');
    }
    const response = await fetch(`${issuer}/.well-known/openid-configuration`, {
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Could not reach the sign-in service.');
    const doc = (await response.json()) as Record<string, unknown>;
    const authorizationEndpoint = doc.authorization_endpoint;
    const tokenEndpoint = doc.token_endpoint;
    if (typeof authorizationEndpoint !== 'string' || typeof tokenEndpoint !== 'string') {
      throw new Error('The sign-in service returned an incomplete configuration.');
    }
    const endSessionEndpoint = doc.end_session_endpoint;
    return {
      issuer,
      authorizationEndpoint,
      tokenEndpoint,
      endSessionEndpoint: typeof endSessionEndpoint === 'string' ? endSessionEndpoint : null,
    };
  })();
  try {
    return await discoveryCache;
  } catch (error) {
    discoveryCache = null;
    throw error;
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function createState(): string {
  return base64UrlEncode(randomBytes(16));
}

// S256 challenge for a verifier (RFC 7636 section 4.2).
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64UrlEncode(new Uint8Array(digest));
}

// 32 random bytes give a 43 character base64url verifier, inside the
// 43 to 128 character range the spec allows.
export async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64UrlEncode(randomBytes(32));
  return { verifier, challenge: await pkceChallenge(verifier) };
}

function readPending(): PendingSignIn | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.sessionStorage.getItem(AUTH_PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingSignIn>;
    if (typeof parsed.state !== 'string' || typeof parsed.verifier !== 'string') return null;
    return {
      state: parsed.state,
      verifier: parsed.verifier,
      returnTo: typeof parsed.returnTo === 'string' && parsed.returnTo !== '' ? parsed.returnTo : '/',
    };
  } catch {
    return null;
  }
}

function writePending(pending: PendingSignIn): void {
  try {
    window.sessionStorage.setItem(AUTH_PENDING_KEY, JSON.stringify(pending));
  } catch {
    // Without storage the callback cannot verify state; sign-in will fail
    // closed on the other side.
  }
}

function clearPending(): void {
  try {
    window.sessionStorage.removeItem(AUTH_PENDING_KEY);
  } catch {
    // Ignore.
  }
}

export function callbackRedirectUri(): string {
  return `${window.location.origin}/auth/callback`;
}

// The authorize request URL, built in one place so tests can check every
// parameter. NEXT_PUBLIC_OIDC_AUDIENCE overrides the audience; the default is
// the client id, which is what the API expects from the mock issuer.
export function authorizeRequestUrl(
  endpoints: Pick<OidcEndpoints, 'authorizationEndpoint'>,
  state: string,
  challenge: string,
): string {
  const url = new URL(endpoints.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', oidcClientId());
  url.searchParams.set('redirect_uri', callbackRedirectUri());
  url.searchParams.set('scope', 'openid profile email');
  url.searchParams.set('audience', oidcAudience() || oidcClientId());
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  return url.toString();
}

// Starts the authorization code flow: discovery, PKCE pair, state, then a
// full-page redirect to the issuer. The page to return to is remembered.
export async function startSignIn(returnTo: string): Promise<void> {
  const endpoints = await discoverEndpoints();
  const state = createState();
  const { verifier, challenge } = await createPkcePair();
  writePending({ state, verifier, returnTo: returnTo.startsWith('/') ? returnTo : '/' });
  window.location.assign(authorizeRequestUrl(endpoints, state, challenge));
}

function expiresAtFor(token: string, expiresInSeconds: unknown): number {
  const payload = decodeJwtPayload(token);
  const exp = payload?.exp;
  if (typeof exp === 'number' && Number.isFinite(exp)) return exp * 1000;
  if (typeof expiresInSeconds === 'number' && Number.isFinite(expiresInSeconds) && expiresInSeconds > 0) {
    return Date.now() + expiresInSeconds * 1000;
  }
  return Date.now() + 60 * 60 * 1000;
}

// Handles the redirect back from the issuer. Verifies state against what
// startSignIn stored, exchanges the code, saves the session and clears the
// verifier. Pure enough to unit test with a mocked fetch.
export async function handleAuthCallback(search: URLSearchParams): Promise<CallbackResult> {
  const providerError = search.get('error');
  if (providerError !== null) {
    clearPending();
    return { ok: false, code: 'denied', message: 'Sign-in did not finish. Try again.' };
  }
  const pending = readPending();
  const code = search.get('code');
  const state = search.get('state');
  if (pending === null || code === null || state === null || state !== pending.state) {
    clearPending();
    return {
      ok: false,
      code: 'state',
      message: 'The sign-in response did not match. Try again.',
    };
  }
  const endpoints = await discoverEndpoints().catch(() => null);
  if (endpoints === null) {
    return { ok: false, code: 'unreachable', message: 'Could not reach the sign-in service. Try again.' };
  }
  let tokenResponse: Response;
  try {
    tokenResponse = await fetch(endpoints.tokenEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: oidcClientId(),
        audience: oidcAudience() || oidcClientId(),
        redirect_uri: callbackRedirectUri(),
        code,
        code_verifier: pending.verifier,
      }),
    });
  } catch {
    return { ok: false, code: 'unreachable', message: 'Could not reach the sign-in service. Try again.' };
  }
  if (!tokenResponse.ok) {
    return { ok: false, code: 'exchange', message: 'Sign-in failed. Try again.' };
  }
  const body = (await tokenResponse.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof body.access_token !== 'string' || body.access_token === '') {
    return { ok: false, code: 'exchange', message: 'Sign-in failed. Try again.' };
  }
  saveAuthSession(body.access_token, expiresAtFor(body.access_token, body.expires_in));
  clearPending();
  return { ok: true, returnTo: pending.returnTo };
}

// Where sign-out should send the browser. Auth0 style builds the tenant
// /v2/logout URL; standard style uses the discovery document's
// end_session_endpoint when the provider advertises one. Null means there is
// nowhere provider-side to go, so the caller falls back to /login.
export async function oidcLogoutUrl(): Promise<string | null> {
  const issuer = oidcIssuer();
  if (issuer === '') return null;
  const returnTo = `${window.location.origin}/login`;
  if (oidcLogoutStyle() === 'auth0') {
    const url = new URL(`${issuer}/v2/logout`);
    url.searchParams.set('client_id', oidcClientId());
    url.searchParams.set('returnTo', returnTo);
    return url.toString();
  }
  const endpoints = await discoverEndpoints().catch(() => null);
  const endSession = endpoints?.endSessionEndpoint ?? null;
  if (endSession === null) return null;
  const url = new URL(endSession);
  url.searchParams.set('client_id', oidcClientId());
  url.searchParams.set('post_logout_redirect_uri', returnTo);
  return url.toString();
}
