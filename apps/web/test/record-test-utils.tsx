import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, type RenderResult } from '@testing-library/react';
import { expect } from 'vitest';
import type { ReactElement } from 'react';

import type { ObjectRecord } from '../src/lib/crm.ts';

export const BASE = 'http://localhost';
export const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };
export const CONTACT_TYPE_ID = '11111111-1111-4111-8111-111111111111';
export const COMPANY_TYPE_ID = '22222222-2222-4222-8222-222222222222';
export const CONTACT_COMPANY_RELATION_TYPE_ID = '44444444-4444-4444-8444-444444444444';

export function idem() {
  return { 'Idempotency-Key': crypto.randomUUID() };
}

export function headers(extra: Record<string, string> = {}) {
  return { 'content-type': 'application/json', ...WORKSPACE, ...extra };
}

export async function apiGet(path: string) {
  return fetch(`${BASE}${path}`, { headers: headers() });
}

export async function apiPost(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

export async function apiPatch(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'PATCH',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

export async function apiDelete(path: string, body: unknown) {
  return fetch(`${BASE}${path}`, {
    method: 'DELETE',
    headers: headers(idem()),
    body: JSON.stringify(body),
  });
}

export async function createObject(typeId: string, data: Record<string, unknown>): Promise<ObjectRecord> {
  const response = await apiPost('/v1/objects', { type_id: typeId, data });
  expect(response.status).toBe(200);
  const body = (await response.json()) as { data: ObjectRecord };
  return body.data;
}

export async function createCustomField(
  type: string,
  key: string,
  label: string,
  kind: string,
  options?: string[],
) {
  const response = await apiPost('/v1/custom-fields', {
    type,
    key,
    label,
    kind,
    ...(options ? { options } : {}),
  });
  expect(response.status).toBe(201);
  return response;
}

export function renderWithClient(ui: ReactElement): RenderResult {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}
