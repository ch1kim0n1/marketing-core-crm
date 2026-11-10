import createClient from 'openapi-fetch';
import type { paths } from '@bc/contracts';

export const WORKSPACE_ID = '00000000-0000-4000-8000-00000000aa01';

export function createApi() {
  return createClient<paths>({
    baseUrl: typeof window === 'undefined' ? 'http://localhost' : window.location.origin,
  });
}

export type ApiClient = ReturnType<typeof createApi>;

export function idempotencyKey(): string {
  return crypto.randomUUID();
}

export function workspaceHeaders(): { 'X-Workspace-ID': string } {
  return { 'X-Workspace-ID': WORKSPACE_ID };
}

export async function sha256Hex(file: Blob): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}
