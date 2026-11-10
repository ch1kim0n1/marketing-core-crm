import type { components } from '@bc/contracts';

import { API_MOCK_MODE, createApi, fetchAccessToken, mutationHeaders, newIdempotencyKey, sessionHeaders } from '../api.ts';
import type { ObjectRecord } from '../crm.ts';
import { apiError } from '../screens/errors.ts';
import { MOCK_CURRENT_PRINCIPAL_ID, type CustomFieldType, type ObjectGraph, type ObjectHistory, type ObjectLineage } from './types.ts';

export type { CustomField, CustomFieldType, GraphEdge, GraphNode, ObjectGraph, ObjectHistory, ObjectHistoryEntry, ObjectLineage } from './types.ts';
export type { FieldChange, LineageField, LineageSource } from './types.ts';
export type { Schema } from './types.ts';

export type RecordPatchError = ReturnType<typeof apiError> & { current?: ObjectRecord };

function envelopeData<T>(result: { data?: unknown; error?: unknown; response?: { status?: number } }): T {
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return (result.data as { data: T }).data;
}

export async function fetchObjectHistory(objectId: string, limit = 50): Promise<ObjectHistory> {
  const api = createApi();
  const result = await api.GET('/v1/objects/{id}/history', {
    params: { path: { id: objectId }, query: { limit }, header: await sessionHeaders() },
  });
  return envelopeData<ObjectHistory>(result);
}

export async function fetchObjectLineage(objectId: string): Promise<ObjectLineage> {
  const api = createApi();
  const result = await api.GET('/v1/objects/{id}/lineage', {
    params: { path: { id: objectId }, header: await sessionHeaders() },
  });
  return envelopeData<ObjectLineage>(result);
}

export async function fetchObjectGraph(objectId: string, depth: 1 | 2): Promise<ObjectGraph> {
  const api = createApi();
  const result = await api.GET('/v1/objects/{id}/graph', {
    params: { path: { id: objectId }, query: { depth }, header: await sessionHeaders() },
  });
  return envelopeData<ObjectGraph>(result);
}

export async function fetchCustomFields(type: CustomFieldType) {
  const api = createApi();
  const result = await api.GET('/v1/custom-fields', {
    params: { query: { type }, header: await sessionHeaders() },
  });
  return envelopeData<components['schemas']['CustomField'][]>(result);
}

function currentFromPatchError(error: unknown): ObjectRecord | undefined {
  if (!error || typeof error !== 'object' || !('error' in error)) return undefined;
  const details = (error as { error?: { details?: unknown } }).error?.details;
  if (!Array.isArray(details)) return undefined;
  for (const item of details) {
    if (!item || typeof item !== 'object') continue;
    const current = (item as { current?: unknown }).current;
    if (current && typeof current === 'object' && 'id' in current) return current as ObjectRecord;
  }
  return undefined;
}

export async function patchObject(
  objectId: string,
  expectedVersion: number,
  patch: Record<string, unknown>,
): Promise<ObjectRecord> {
  const api = createApi();
  const result = await api.PATCH('/v1/objects/{id}', {
    params: { path: { id: objectId }, header: await mutationHeaders(newIdempotencyKey()) },
    body: {
      expected_version: expectedVersion,
      patch: patch as components['schemas']['ObjectPatch']['patch'],
    },
  });
  if (result.error || !result.data) {
    const info = apiError(result.error, result.response?.status);
    const current = currentFromPatchError(result.error);
    throw { ...info, status: result.response?.status, ...(current ? { current } : {}) } satisfies RecordPatchError;
  }
  return (result.data as { data: ObjectRecord }).data;
}

function tokenClaims(token: string | null): Record<string, unknown> | null {
  if (!token) return null;
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const normalized = part.replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=');
    if (typeof atob !== 'function') return null;
    const parsed = JSON.parse(atob(padded)) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// History labels "You" for the current principal. The API does not expose a
// principal id yet, so this uses a token claim when one exists and a fixed
// mock id in mock mode. Returns null when the id is unknown.
export async function currentPrincipalId(): Promise<string | null> {
  if (API_MOCK_MODE) return MOCK_CURRENT_PRINCIPAL_ID;
  const claims = tokenClaims(await fetchAccessToken());
  for (const key of ['principal_id', 'principalId', 'bc_principal_id']) {
    const value = claims?.[key];
    if (typeof value === 'string' && value) return value;
  }
  return null;
}
