import createClient from 'openapi-fetch';
import type { paths } from '@bc/contracts';

import { getAuthMode, WORKSPACE_CHOICE_KEY } from './auth/config.ts';
import { clearAuthSession, getAccessToken } from './auth/session.ts';
import { goTo } from './auth/navigation.ts';

// Mock mode is for tests and local UI work. Set NEXT_PUBLIC_API_MOCKS=1 to run
// the app against the MSW handlers in src/mocks instead of a real API.
export const API_MOCK_MODE = process.env.NEXT_PUBLIC_API_MOCKS === '1';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? '';

export function apiBaseUrl(): string {
  if (API_BASE_URL !== '') return API_BASE_URL;
  if (typeof window === 'undefined') return 'http://localhost:3001';
  return window.location.origin;
}

let devTokenPromise: Promise<string | null> | null = null;

// In oidc mode the token comes from the sign-in session. In dev mode the
// dev-only token route asks the local OIDC mock issuer; that route only works
// in development. In mock mode there is no token. No token is ever bundled
// into client code.
export function fetchAccessToken(): Promise<string | null> {
  const mode = getAuthMode();
  if (mode === 'mock') return Promise.resolve(null);
  if (mode === 'oidc') return Promise.resolve(getAccessToken());
  devTokenPromise ??= (async () => {
    try {
      const response = await fetch('/api/dev-token', { cache: 'no-store' });
      if (!response.ok) return null;
      const body = (await response.json()) as { token?: string };
      return body.token ?? null;
    } catch {
      return null;
    }
  })();
  return devTokenPromise;
}

function readWorkspaceChoice(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const id = window.localStorage.getItem(WORKSPACE_CHOICE_KEY);
    return id === null || id === '' ? null : id;
  } catch {
    return null;
  }
}

function writeWorkspaceChoice(id: string): void {
  try {
    window.localStorage.setItem(WORKSPACE_CHOICE_KEY, id);
  } catch {
    // Storage blocked; the id still serves this page load through callers.
  }
}

let workspacePromise: Promise<string> | null = null;

// Tenant ids are assigned by the database at seed time, so the workspace id
// comes from the sign-in workspace choice, the environment, or GET
// /v1/workspaces, never from source.
export function getWorkspaceId(): Promise<string> {
  const mode = getAuthMode();
  if (mode === 'oidc') {
    // Not cached: the choice can change via the account menu, and AuthGate
    // guarantees a choice exists before page content renders.
    const chosen = readWorkspaceChoice();
    if (chosen !== null) return Promise.resolve(chosen);
    // No choice stored yet (for example a preferences fetch racing AuthGate).
    // Resolve only the unambiguous case: exactly one workspace.
    return (async () => {
      const token = getAccessToken();
      const response = await fetch(`${apiBaseUrl()}/v1/workspaces`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
      });
      if (!response.ok) throw new Error('Could not resolve a workspace.');
      const body = (await response.json()) as { data?: { id?: string }[] };
      const list = body.data ?? [];
      if (list.length === 1 && list[0]?.id) {
        writeWorkspaceChoice(list[0].id);
        return list[0].id;
      }
      throw new Error('Choose a workspace to continue.');
    })();
  }
  workspacePromise ??= (async () => {
    const fromEnv = process.env.NEXT_PUBLIC_WORKSPACE_ID;
    if (fromEnv) return fromEnv;
    if (API_MOCK_MODE) return 'mock-workspace';
    try {
      const token = await fetchAccessToken();
      const response = await fetch(`${apiBaseUrl()}/v1/workspaces`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      if (!response.ok) throw new Error('workspaces request failed');
      const body = (await response.json()) as { data?: { id?: string }[] };
      const id = body.data?.[0]?.id;
      if (!id) throw new Error('no workspace in response');
      return id;
    } catch {
      throw new Error('Could not resolve a workspace. Set NEXT_PUBLIC_WORKSPACE_ID.');
    }
  })();
  return workspacePromise;
}

function isPublicAuthPath(): boolean {
  if (typeof window === 'undefined') return false;
  const path = window.location.pathname;
  return path === '/login' || path.startsWith('/auth/callback');
}

// A 401 in oidc mode means the session is gone or expired. Clear it and send
// the person back to sign-in, remembering the page to return to. This is the
// single place that reaction lives.
function handleUnauthorized(): void {
  if (getAuthMode() !== 'oidc' || isPublicAuthPath()) return;
  clearAuthSession();
  const returnTo = `${window.location.pathname}${window.location.search}`;
  goTo(`/login?next=${encodeURIComponent(returnTo)}`);
}

export function createApi() {
  return createClient<paths>({
    baseUrl: apiBaseUrl(),
    // Every request carries the bearer token and a request id. The workspace
    // header and idempotency key go through params.header per call.
    fetch: async (request) => {
      const headers = new Headers(request.headers);
      const token = await fetchAccessToken();
      if (token) headers.set('authorization', `Bearer ${token}`);
      if (!headers.has('x-request-id')) headers.set('x-request-id', crypto.randomUUID());
      const response = await fetch(new Request(request, { headers }));
      if (response.status === 401) handleUnauthorized();
      return response;
    },
  });
}

export type ApiClient = ReturnType<typeof createApi>;

// Call once per user action and reuse the returned key for every retry of that
// action, so the server can deduplicate repeated submissions.
export function newIdempotencyKey(): string {
  return crypto.randomUUID();
}

export type SessionHeaders = { 'X-Workspace-ID': string };
export type MutationHeaders = SessionHeaders & { 'Idempotency-Key': string };

export async function sessionHeaders(): Promise<SessionHeaders> {
  return { 'X-Workspace-ID': await getWorkspaceId() };
}

export async function mutationHeaders(idemKey: string): Promise<MutationHeaders> {
  return { 'X-Workspace-ID': await getWorkspaceId(), 'Idempotency-Key': idemKey };
}

export async function sha256Hex(file: Blob): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
