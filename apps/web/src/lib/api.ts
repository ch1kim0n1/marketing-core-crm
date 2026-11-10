import createClient from 'openapi-fetch';
import type { paths } from '@bc/contracts';

// Mock mode is for tests and local UI work. Set NEXT_PUBLIC_API_MOCKS=1 to run
// the app against the MSW handlers in src/mocks instead of a real API.
export const API_MOCK_MODE = process.env.NEXT_PUBLIC_API_MOCKS === '1';

const API_BASE_URL = process.env.NEXT_PUBLIC_API_URL ?? '';

export function apiBaseUrl(): string {
  if (API_BASE_URL !== '') return API_BASE_URL;
  if (typeof window === 'undefined') return 'http://localhost:3001';
  return window.location.origin;
}

let tokenPromise: Promise<string | null> | null = null;

// The dev token route only works in development and asks the local OIDC mock
// issuer for a token. No token is ever bundled into client code.
export function fetchAccessToken(): Promise<string | null> {
  if (API_MOCK_MODE) return Promise.resolve(null);
  tokenPromise ??= (async () => {
    try {
      const response = await fetch('/api/dev-token', { cache: 'no-store' });
      if (!response.ok) return null;
      const body = (await response.json()) as { token?: string };
      return body.token ?? null;
    } catch {
      return null;
    }
  })();
  return tokenPromise;
}

let workspacePromise: Promise<string> | null = null;

// Tenant ids are assigned by the database at seed time, so the workspace id
// comes from the environment or from GET /v1/workspaces, never from source.
export function getWorkspaceId(): Promise<string> {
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
      return fetch(new Request(request, { headers }));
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
