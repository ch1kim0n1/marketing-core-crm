import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from '../api.ts';
import { apiError } from '../screens/errors.ts';

type Schema = components['schemas'];

export type CustomField = Schema['CustomField'];
export type CustomFieldCreate = Schema['CustomFieldCreate'];
export type CustomFieldCreated = Schema['CustomFieldCreated'];
export type ApiKey = Schema['ApiKey'];
export type ApiKeyCreate = Schema['ApiKeyCreate'];
export type ApiKeyCreated = Schema['ApiKeyCreated'];
export type WebhookEndpoint = Schema['WebhookEndpoint'];
export type WebhookCreate = Schema['WebhookCreate'];
export type WebhookCreated = Schema['WebhookCreated'];
export type WebhookPatch = Schema['WebhookPatch'];
export type WebhookDelivery = Schema['WebhookDelivery'];
export type ModelKeyStatus = Schema['ModelKeyStatus'];
export type ModelKeySet = Schema['ModelKeySet'];

export type CustomFieldKind = CustomField['kind'];
export type CustomFieldType = CustomFieldCreate['type'];
export type ApiKeyScope = ApiKey['scope'];
export type WebhookEventType = WebhookCreate['event_types'][number];

// ------------------------------------------------------------- custom fields

export async function listCustomFields(type: CustomFieldType): Promise<CustomField[]> {
  const api = createApi();
  const result = await api.GET('/v1/custom-fields', {
    params: { query: { type }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createCustomField(input: CustomFieldCreate): Promise<CustomFieldCreated> {
  const api = createApi();
  const result = await api.POST('/v1/custom-fields', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// M11a: rename and archive. The field key (without the cf_ prefix) and the
// record type go in the path; label and archived are the only writable parts.
export async function updateCustomField(
  type: CustomFieldType,
  key: string,
  patch: { label?: string; archived?: boolean },
): Promise<CustomField> {
  const api = createApi();
  const result = await api.PATCH('/v1/custom-fields/{type}/{key}', {
    params: { path: { type, key }, header: await mutationHeaders(newIdempotencyKey()) },
    body: patch,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ---------------------------------------------------------------- api keys

export async function listApiKeys(): Promise<ApiKey[]> {
  const api = createApi();
  const result = await api.GET('/v1/api-keys', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createApiKey(input: ApiKeyCreate): Promise<ApiKeyCreated> {
  const api = createApi();
  const result = await api.POST('/v1/api-keys', {
    params: { header: await sessionHeaders() },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function revokeApiKey(id: string): Promise<ApiKey> {
  const api = createApi();
  const result = await api.DELETE('/v1/api-keys/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ---------------------------------------------------------------- webhooks

export async function listWebhooks(): Promise<WebhookEndpoint[]> {
  const api = createApi();
  const result = await api.GET('/v1/webhooks', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createWebhook(input: WebhookCreate): Promise<WebhookCreated> {
  const api = createApi();
  const result = await api.POST('/v1/webhooks', {
    params: { header: await sessionHeaders() },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function updateWebhook(id: string, patch: WebhookPatch): Promise<WebhookEndpoint> {
  const api = createApi();
  const result = await api.PATCH('/v1/webhooks/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
    body: patch,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function deleteWebhook(id: string): Promise<{ id: string; deleted: true }> {
  const api = createApi();
  const result = await api.DELETE('/v1/webhooks/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listWebhookDeliveries(endpointId: string, limit = 10): Promise<WebhookDelivery[]> {
  const api = createApi();
  const result = await api.GET('/v1/webhooks/{id}/deliveries', {
    params: { path: { id: endpointId }, query: { limit }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function sendWebhookTest(endpointId: string): Promise<WebhookDelivery> {
  const api = createApi();
  const result = await api.POST('/v1/webhooks/{id}/test', {
    params: { path: { id: endpointId }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// -------------------------------------------------------------- model key

export async function getModelKey(): Promise<ModelKeyStatus> {
  const api = createApi();
  const result = await api.GET('/v1/workspace/model-key', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function setModelKey(input: ModelKeySet): Promise<ModelKeyStatus> {
  const api = createApi();
  const result = await api.PUT('/v1/workspace/model-key', {
    params: { header: await sessionHeaders() },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function removeModelKey(): Promise<ModelKeyStatus> {
  const api = createApi();
  const result = await api.DELETE('/v1/workspace/model-key', {
    params: { header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}
