import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { webhookUrlReason } from '../lib/integrations/words.ts';
import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';

// Mock handlers owned by lane setB (M10 custom fields, API keys, webhooks, model key).
// Add handlers here, not in handlers.ts. Read shared mock records through
// mockFindObject and mockRelationsFor from handlers.ts.
//
// The custom fields store below was written by the orchestrator so the record panel
// (lane recA) and the settings screen (lane setB) share one source. setB may extend it
// but must keep exportMockCustomFields and the GET and POST behaviour.
//
// Validation and error codes mirror apps/api (contract v12 sections 4 to 7):
// VALIDATION_ERROR 400 with details paths, NOT_FOUND 404, envelopes {data, meta}
// and {error: {code, message, request_id, details?}}. BC_SECRET_KEY counts as
// configured in mock mode, so secret-backed writes never return NOT_CONFIGURED.

type Schema = components['schemas'];
type CustomField = Schema['CustomField'];
type ApiKey = Schema['ApiKey'];
type ApiKeyCreated = Schema['ApiKeyCreated'];
type WebhookEndpoint = Schema['WebhookEndpoint'];
type WebhookCreated = Schema['WebhookCreated'];
type WebhookDelivery = Schema['WebhookDelivery'];
type ModelKeyStatus = Schema['ModelKeyStatus'];

const FIELDS_KEY = 'bc-mock-custom-fields-v1';
const API_KEYS_KEY = 'bc-mock-api-keys-v1';
const WEBHOOKS_KEY = 'bc-mock-webhooks-v1';
const DELIVERIES_KEY = 'bc-mock-webhook-deliveries-v1';
const MODEL_KEY_KEY = 'bc-mock-model-key-v1';

const TYPES = new Set(['contact', 'company', 'deal', 'lead', 'campaign']);
const KINDS = new Set(['text', 'number', 'date', 'boolean', 'select']);
const KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;
const API_KEY_SCOPES = new Set(['read', 'write']);
const WEBHOOK_EVENTS = new Set([
  'object.created',
  'object.updated',
  'object.archived',
  'object.restored',
  'relation.created',
  'relation.deleted',
  'import.rolled_back',
]);
const MAX_UNREVOKED_KEYS = 10;
const MAX_WEBHOOKS = 5;
const MAX_EVENT_TYPES = 20;
const MAX_DELIVERIES_PAGE = 100;
const API_KEY_NAME_MAX = 80;
const WEBHOOK_URL_MIN = 8;
const WEBHOOK_URL_MAX = 2048;
const MODEL_KEY_MIN = 20;
const MODEL_KEY_MAX = 300;
const MODEL_NAME_MAX = 100;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9._:-]+$/;

// ------------------------------------------------------------------ storage

const memoryStores = new Map<string, unknown>();

function loadStore<T>(key: string): T {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw !== null) return JSON.parse(raw) as T;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return (memoryStores.get(key) as T | undefined) ?? ({} as T);
}

function saveStore<T>(key: string, value: T): void {
  memoryStores.set(key, value);
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

// ------------------------------------------------------- custom fields store

let memoryFields: Record<string, CustomField[]> = {};

function storageKey(workspace: string, type: string): string {
  return `${workspace}|${type}`;
}

function loadAll(): Record<string, CustomField[]> {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(FIELDS_KEY);
      if (raw !== null) return JSON.parse(raw) as Record<string, CustomField[]>;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return memoryFields;
}

function saveAll(all: Record<string, CustomField[]>): void {
  memoryFields = all;
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(FIELDS_KEY, JSON.stringify(all));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

/** Custom fields of one type in one mock workspace. */
export function exportMockCustomFields(workspace: string, type: string): CustomField[] {
  return loadAll()[storageKey(workspace, type)] ?? [];
}

// ------------------------------------------------------------ api key store

type StoredApiKey = ApiKey;

function loadApiKeys(): Record<string, StoredApiKey[]> {
  return loadStore<Record<string, StoredApiKey[]>>(API_KEYS_KEY);
}

function saveApiKeys(all: Record<string, StoredApiKey[]>): void {
  saveStore(API_KEYS_KEY, all);
}

function apiKeysOf(workspace: string): StoredApiKey[] {
  return loadApiKeys()[workspace] ?? [];
}

// ---------------------------------------------------------- webhook store

type StoredWebhook = {
  id: string;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: string;
  created_by: string;
  workspace: string;
};

type StoredDelivery = WebhookDelivery & { workspace: string };

function loadWebhooks(): Record<string, StoredWebhook[]> {
  return loadStore<Record<string, StoredWebhook[]>>(WEBHOOKS_KEY);
}

function saveWebhooks(all: Record<string, StoredWebhook[]>): void {
  saveStore(WEBHOOKS_KEY, all);
}

function webhooksOf(workspace: string): StoredWebhook[] {
  return loadWebhooks()[workspace] ?? [];
}

function loadDeliveries(): StoredDelivery[] {
  // loadStore falls back to {} for an empty store; deliveries are a list.
  const stored = loadStore<unknown>(DELIVERIES_KEY);
  return Array.isArray(stored) ? (stored as StoredDelivery[]) : [];
}

function saveDeliveries(all: StoredDelivery[]): void {
  saveStore(DELIVERIES_KEY, all);
}

function deliveriesOf(workspace: string, endpointId: string): StoredDelivery[] {
  return loadDeliveries()
    .filter((delivery) => delivery.workspace === workspace && delivery.endpoint_id === endpointId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
}

// The stored array and the filtered view share object references, so mutating
// a delivery here and then saving the stored array persists the change.
function storedDeliveriesOf(workspace: string, endpointId: string): { all: StoredDelivery[]; mine: StoredDelivery[] } {
  const all = loadDeliveries();
  const mine = all
    .filter((delivery) => delivery.workspace === workspace && delivery.endpoint_id === endpointId)
    .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
  return { all, mine };
}

function findWebhook(workspace: string, id: string): StoredWebhook | undefined {
  return webhooksOf(workspace).find((endpoint) => endpoint.id === id);
}

function endpointView(workspace: string, endpoint: StoredWebhook): WebhookEndpoint {
  const last = deliveriesOf(workspace, endpoint.id)[0];
  return {
    id: endpoint.id,
    url: endpoint.url,
    event_types: [...endpoint.event_types],
    active: endpoint.active,
    created_at: endpoint.created_at,
    last_delivery:
      last === undefined
        ? null
        : {
            status: last.status,
            http_status: last.last_http_status,
            at: last.delivered_at ?? last.created_at,
          },
  };
}

// -------------------------------------------------------- model key store

type StoredModelKey = { last4: string; model: string | null; updated_at: string; terms_accepted_at: string | null };

function loadModelKeys(): Record<string, StoredModelKey> {
  return loadStore<Record<string, StoredModelKey>>(MODEL_KEY_KEY);
}

function modelKeyStatus(workspace: string): ModelKeyStatus {
  const stored = loadModelKeys()[workspace];
  if (!stored) {
    return { source: 'none', provider: null, model: null, last4: null, updated_at: null, terms_accepted_at: null };
  }
  return {
    source: 'workspace',
    provider: 'openai',
    model: stored.model,
    last4: stored.last4,
    updated_at: stored.updated_at,
    terms_accepted_at: stored.terms_accepted_at,
  };
}

// ------------------------------------------------------------- randomness

function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function base64url(bytes: Uint8Array): string {
  const alphabet = BASE64URL_ALPHABET;
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    out += alphabet[b0 >> 2] ?? '';
    out += alphabet[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)] ?? '';
    if (b1 !== undefined) out += alphabet[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)] ?? '';
    if (b2 !== undefined) out += alphabet[b2 & 0x3f] ?? '';
  }
  return out;
}

function newApiKeySecret(): { keyId: string; secret: string } {
  const keyId = hex(randomBytes(8));
  const secret = base64url(randomBytes(32));
  return { keyId, secret };
}

function newSigningSecret(): string {
  return `whsec_${base64url(randomBytes(32))}`;
}

// --------------------------------------------------------------- http bits

function respond(body: Record<string, unknown>, status = 200) {
  return HttpResponse.json(body, { status, headers: { 'X-Request-ID': crypto.randomUUID() } });
}
function ok(data: unknown, status = 200) {
  return respond({ data, meta: { request_id: crypto.randomUUID() } }, status);
}
function errorBody(code: string, message: string, status: number, details?: Array<{ path: string; reason: string }>) {
  return respond({ error: { code, message, request_id: crypto.randomUUID(), ...(details ? { details } : {}) } }, status);
}
function workspaceOf(request: Request): string | null {
  return request.headers.get('X-Workspace-ID');
}

function idFromPath(request: Request, prefix: string): string {
  const path = new URL(request.url).pathname;
  return path.slice(prefix.length).replace(/\/+$/, '');
}

// The real dispatcher would deliver a queued test message within seconds.
// The mock needs two reads to show the same thing: the first deliveries list
// after POST /test reports pending, every later one reports delivered.
const seenPendingTests = new Set<string>();

// Mutates the deliveries in place inside the canonical store array, then the
// caller saves that same array. loadStore re-parses sessionStorage on every
// call, so saving a separately loaded copy would drop the mutations.
function advanceTestDeliveries(deliveries: StoredDelivery[]): boolean {
  let changed = false;
  for (const delivery of deliveries) {
    if (delivery.status !== 'pending' || delivery.event_type !== 'webhook.test') continue;
    if (!seenPendingTests.has(delivery.id)) {
      seenPendingTests.add(delivery.id);
      continue;
    }
    delivery.status = 'delivered';
    delivery.attempts = 1;
    delivery.last_http_status = 200;
    delivery.last_error = null;
    delivery.delivered_at = new Date().toISOString();
    changed = true;
  }
  return changed;
}

function deliveryView(delivery: StoredDelivery): WebhookDelivery {
  const view: WebhookDelivery = {
    id: delivery.id,
    endpoint_id: delivery.endpoint_id,
    event_type: delivery.event_type,
    status: delivery.status,
    attempts: delivery.attempts,
    last_http_status: delivery.last_http_status,
    last_error: delivery.last_error,
    created_at: delivery.created_at,
    delivered_at: delivery.delivered_at,
  };
  return view;
}

function validateEventTypes(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_EVENT_TYPES) return null;
  if (new Set(value).size !== value.length) return null;
  if (!value.every((item) => typeof item === 'string' && WEBHOOK_EVENTS.has(item))) return null;
  return value as string[];
}

function webhookUrlError(url: unknown): { path: string; reason: string } | null {
  if (typeof url !== 'string' || url.length < WEBHOOK_URL_MIN || url.length > WEBHOOK_URL_MAX) {
    return { path: 'url', reason: url === undefined ? 'required' : 'invalid' };
  }
  const reason = webhookUrlReason(url);
  return reason === null ? null : { path: 'url', reason };
}

// M11a member removal side effects: revoking a member turns off the API keys
// they created and deactivates the webhook endpoints they created, matching
// MemberAdminRepository.remove. Returns the two counts for MemberRemoved.
export function mockMemberSideEffects(
  workspace: string,
  principalId: string,
): { api_keys_revoked: number; webhooks_deactivated: number } {
  const now = new Date().toISOString();
  const keys = loadApiKeys();
  const keyList = keys[workspace] ?? [];
  let revoked = 0;
  for (const key of keyList) {
    if (key.created_by === principalId && key.revoked_at === null) {
      key.revoked_at = now;
      revoked += 1;
    }
  }
  if (revoked > 0) saveApiKeys(keys);
  const hooks = loadWebhooks();
  const hookList = hooks[workspace] ?? [];
  let deactivated = 0;
  for (const hook of hookList) {
    if (hook.created_by === principalId && hook.active) {
      hook.active = false;
      deactivated += 1;
    }
  }
  if (deactivated > 0) saveWebhooks(hooks);
  return { api_keys_revoked: revoked, webhooks_deactivated: deactivated };
}

export function resetIntegrationMocks(): void {
  memoryStores.clear();
  seenPendingTests.clear();
  saveAll({});
  saveStore(API_KEYS_KEY, {});
  saveStore(WEBHOOKS_KEY, {});
  saveStore(DELIVERIES_KEY, []);
  saveStore(MODEL_KEY_KEY, {});
}

export const integrationHandlers: RequestHandler[] = [
  // -------------------------------------------------------- custom fields
  http.get(/\/v1\/custom-fields$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const type = new URL(request.url).searchParams.get('type') ?? '';
    if (!TYPES.has(type)) return errorBody('VALIDATION_ERROR', 'Choose a record type.', 400, [{ path: 'type', reason: 'invalid' }]);
    return ok(exportMockCustomFields(workspace, type));
  }),
  http.post(/\/v1\/custom-fields$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const type = typeof body?.type === 'string' ? body.type : '';
    const key = typeof body?.key === 'string' ? body.key : '';
    const label = typeof body?.label === 'string' ? body.label.trim() : '';
    const kind = typeof body?.kind === 'string' ? body.kind : '';
    const options = Array.isArray(body?.options) ? (body.options as unknown[]).filter((o): o is string => typeof o === 'string') : undefined;
    if (!TYPES.has(type)) return errorBody('VALIDATION_ERROR', 'Choose a record type.', 400, [{ path: 'type', reason: 'invalid' }]);
    if (!KEY_PATTERN.test(key)) {
      return errorBody('VALIDATION_ERROR', 'Use lowercase letters, numbers and underscores, starting with a letter.', 400, [{ path: 'key', reason: 'pattern' }]);
    }
    if (label === '' || label.length > 60) return errorBody('VALIDATION_ERROR', 'Give the field a name of 1 to 60 characters.', 400, [{ path: 'label', reason: 'length' }]);
    if (!KINDS.has(kind)) return errorBody('VALIDATION_ERROR', 'Choose a field kind.', 400, [{ path: 'kind', reason: 'invalid' }]);
    if (kind === 'select' && (!options || options.length === 0)) {
      return errorBody('VALIDATION_ERROR', 'A choice list needs at least one option.', 400, [{ path: 'options', reason: 'required' }]);
    }
    if (kind !== 'select' && options !== undefined) {
      return errorBody('VALIDATION_ERROR', 'Only choice lists take options.', 400, [{ path: 'options', reason: 'not_allowed' }]);
    }
    const all = loadAll();
    const list = all[storageKey(workspace, type)] ?? [];
    const property = `cf_${key}`;
    if (list.some((f) => f.property === property)) {
      return errorBody('VALIDATION_ERROR', 'A field with this name already exists.', 400, [{ path: 'key', reason: 'exists' }]);
    }
    if (list.length >= 30) return errorBody('VALIDATION_ERROR', 'This record type already has 30 custom fields.', 400);
    const field: CustomField = {
      property,
      label,
      kind: kind as CustomField['kind'],
      archived: false,
      ...(kind === 'select' ? { options } : {}),
    };
    all[storageKey(workspace, type)] = [...list, field];
    saveAll(all);
    return ok({ field, type_id: crypto.randomUUID(), type_version: list.length + 2 }, 201);
  }),

  // M11a: rename and archive. The key in the path has no cf_ prefix.
  http.patch(/\/v1\/custom-fields\/[^/]+\/[^/]+$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const path = new URL(request.url).pathname;
    const match = /^\/v1\/custom-fields\/([^/]+)\/([^/]+)$/.exec(path);
    const type = match?.[1] ?? '';
    const key = match?.[2] ?? '';
    if (!TYPES.has(type)) return errorBody('VALIDATION_ERROR', 'Choose a record type.', 400, [{ path: 'type', reason: 'invalid' }]);
    if (!KEY_PATTERN.test(key)) {
      return errorBody('VALIDATION_ERROR', 'Use lowercase letters, numbers and underscores, starting with a letter.', 400, [{ path: 'key', reason: 'pattern' }]);
    }
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const hasLabel = body !== null && 'label' in body;
    const hasArchived = body !== null && 'archived' in body;
    if (!hasLabel && !hasArchived) {
      return errorBody('VALIDATION_ERROR', 'Send at least one field to change.', 400, [{ path: 'body', reason: 'at_least_one_field_required' }]);
    }
    if (hasLabel && (typeof body?.label !== 'string' || body.label.trim() === '' || body.label.trim().length > 60)) {
      return errorBody('VALIDATION_ERROR', 'Give the field a name of 1 to 60 characters.', 400, [{ path: 'label', reason: 'length' }]);
    }
    if (hasArchived && typeof body?.archived !== 'boolean') {
      return errorBody('VALIDATION_ERROR', 'archived must be true or false', 400, [{ path: 'archived', reason: 'invalid' }]);
    }
    const all = loadAll();
    const storage = storageKey(workspace, type);
    const list = all[storage] ?? [];
    const index = list.findIndex((field) => field.property === `cf_${key}`);
    if (index < 0) return errorBody('NOT_FOUND', 'Custom field not found', 404);
    const field = list[index] as CustomField;
    if (hasLabel) field.label = (body?.label as string).trim();
    if (hasArchived) field.archived = body?.archived as boolean;
    all[storage] = list;
    saveAll(all);
    return ok(field);
  }),

  // ------------------------------------------------------------- api keys
  http.get(/\/v1\/api-keys$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    return ok(apiKeysOf(workspace));
  }),
  http.post(/\/v1\/api-keys$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const name = typeof body?.name === 'string' ? body.name : '';
    const scope = typeof body?.scope === 'string' ? body.scope : '';
    if (name.length < 1 || name.length > API_KEY_NAME_MAX) {
      return errorBody('VALIDATION_ERROR', 'An API key name must be 1 to 80 characters', 400, [{ path: 'name', reason: name === '' ? 'required' : 'invalid' }]);
    }
    if (!API_KEY_SCOPES.has(scope)) {
      return errorBody('VALIDATION_ERROR', 'API key scope must be read or write', 400, [{ path: 'scope', reason: scope === '' ? 'required' : 'invalid' }]);
    }
    const all = loadApiKeys();
    const list = all[workspace] ?? [];
    if (list.filter((key) => key.revoked_at === null).length >= MAX_UNREVOKED_KEYS) {
      return errorBody('VALIDATION_ERROR', 'At most 10 active API keys can exist', 400);
    }
    const generated = newApiKeySecret();
    const record: StoredApiKey = {
      id: crypto.randomUUID(),
      name,
      prefix: `bck_${generated.keyId}`,
      scope: scope as ApiKey['scope'],
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      created_at: new Date().toISOString(),
      last_used_at: null,
      revoked_at: null,
    };
    all[workspace] = [record, ...list];
    saveApiKeys(all);
    const created: ApiKeyCreated = { ...record, secret: `bck_${generated.keyId}_${generated.secret}` };
    return ok(created, 201);
  }),
  http.delete(/\/v1\/api-keys\/[^/]+$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const id = idFromPath(request, '/v1/api-keys/');
    const all = loadApiKeys();
    const list = all[workspace] ?? [];
    const index = list.findIndex((key) => key.id === id);
    if (index < 0) return errorBody('NOT_FOUND', 'API key not found', 404);
    const record = list[index] as StoredApiKey;
    if (record.revoked_at === null) {
      record.revoked_at = new Date().toISOString();
      saveApiKeys(all);
    }
    return ok(record);
  }),

  // -------------------------------------------------------------- webhooks
  http.get(/\/v1\/webhooks$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    return ok(webhooksOf(workspace).map((endpoint) => endpointView(workspace, endpoint)));
  }),
  http.post(/\/v1\/webhooks$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const urlProblem = webhookUrlError(body?.url);
    if (urlProblem) {
      return errorBody('VALIDATION_ERROR', 'Webhook URL is not allowed', 400, [urlProblem]);
    }
    const eventTypes = validateEventTypes(body?.event_types);
    if (eventTypes === null) {
      return errorBody('VALIDATION_ERROR', `Webhook event types must be 1 to ${MAX_EVENT_TYPES} unique values from the supported list`, 400, [{ path: 'event_types', reason: 'invalid' }]);
    }
    const all = loadWebhooks();
    const list = all[workspace] ?? [];
    if (list.length >= MAX_WEBHOOKS) {
      return errorBody('VALIDATION_ERROR', 'At most 5 webhook endpoints can exist', 400);
    }
    const endpoint: StoredWebhook = {
      id: crypto.randomUUID(),
      url: body?.url as string,
      event_types: eventTypes,
      active: true,
      created_at: new Date().toISOString(),
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      workspace,
    };
    all[workspace] = [endpoint, ...list];
    saveWebhooks(all);
    const created: WebhookCreated = {
      ...endpointView(workspace, endpoint),
      signing_secret: newSigningSecret(),
    };
    return ok(created, 201);
  }),
  http.patch(/\/v1\/webhooks\/[^/]+$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const id = idFromPath(request, '/v1/webhooks/');
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const hasActive = body !== null && 'active' in body;
    const hasEvents = body !== null && 'event_types' in body;
    if (!hasActive && !hasEvents) {
      return errorBody('VALIDATION_ERROR', 'Send at least one field to change.', 400, [{ path: 'body', reason: 'at_least_one_field_required' }]);
    }
    if (hasActive && typeof body?.active !== 'boolean') {
      return errorBody('VALIDATION_ERROR', 'active must be true or false', 400, [{ path: 'active', reason: 'invalid' }]);
    }
    let eventTypes: string[] | undefined;
    if (hasEvents) {
      const parsed = validateEventTypes(body?.event_types);
      if (parsed === null) {
        return errorBody('VALIDATION_ERROR', `Webhook event types must be 1 to ${MAX_EVENT_TYPES} unique values from the supported list`, 400, [{ path: 'event_types', reason: 'invalid' }]);
      }
      eventTypes = parsed;
    }
    const all = loadWebhooks();
    const list = all[workspace] ?? [];
    const endpoint = list.find((item) => item.id === id);
    if (!endpoint) return errorBody('NOT_FOUND', 'Webhook endpoint not found', 404);
    if (hasActive) endpoint.active = body?.active as boolean;
    if (eventTypes) endpoint.event_types = eventTypes;
    all[workspace] = list;
    saveWebhooks(all);
    return ok(endpointView(workspace, endpoint));
  }),
  http.delete(/\/v1\/webhooks\/[^/]+$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const id = idFromPath(request, '/v1/webhooks/');
    const all = loadWebhooks();
    const list = all[workspace] ?? [];
    if (!list.some((endpoint) => endpoint.id === id)) {
      return errorBody('NOT_FOUND', 'Webhook endpoint not found', 404);
    }
    all[workspace] = list.filter((endpoint) => endpoint.id !== id);
    saveWebhooks(all);
    saveDeliveries(loadDeliveries().filter((delivery) => !(delivery.workspace === workspace && delivery.endpoint_id === id)));
    return ok({ id, deleted: true });
  }),
  http.get(/\/v1\/webhooks\/[^/]+\/deliveries$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const id = idFromPath(request, '/v1/webhooks/').replace(/\/deliveries$/, '');
    if (!findWebhook(workspace, id)) return errorBody('NOT_FOUND', 'Webhook endpoint not found', 404);
    const limitParam = new URL(request.url).searchParams.get('limit');
    let limit = 20;
    if (limitParam !== null) {
      const parsed = /^\d+$/.test(limitParam) ? Number(limitParam) : Number.NaN;
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_DELIVERIES_PAGE) {
        return errorBody('VALIDATION_ERROR', 'Invalid limit', 400, [{ path: 'limit', reason: 'must be an integer between 1 and 100' }]);
      }
      limit = parsed;
    }
    const { all, mine } = storedDeliveriesOf(workspace, id);
    if (advanceTestDeliveries(mine)) saveDeliveries(all);
    return ok(mine.slice(0, limit).map(deliveryView));
  }),
  http.post(/\/v1\/webhooks\/[^/]+\/test$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const id = idFromPath(request, '/v1/webhooks/').replace(/\/test$/, '');
    const endpoint = findWebhook(workspace, id);
    if (!endpoint) return errorBody('NOT_FOUND', 'Webhook endpoint not found', 404);
    const now = new Date().toISOString();
    const delivery: StoredDelivery = {
      id: crypto.randomUUID(),
      endpoint_id: endpoint.id,
      event_type: 'webhook.test',
      status: 'pending',
      attempts: 0,
      last_http_status: null,
      last_error: null,
      created_at: now,
      delivered_at: null,
      workspace,
    };
    saveDeliveries([...loadDeliveries(), delivery]);
    return ok(deliveryView(delivery), 202);
  }),

  // ------------------------------------------------------------ model key
  http.get(/\/v1\/workspace\/model-key$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    return ok(modelKeyStatus(workspace));
  }),
  http.put(/\/v1\/workspace\/model-key$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const provider = typeof body?.provider === 'string' ? body.provider : '';
    const apiKey = typeof body?.api_key === 'string' ? body.api_key : '';
    const model = body?.model;
    if (body?.accept_terms !== true) {
      return errorBody('VALIDATION_ERROR', 'Confirm the provider terms before saving the key.', 400, [{ path: 'accept_terms', reason: 'required' }]);
    }
    if (provider !== 'openai') {
      return errorBody('VALIDATION_ERROR', 'provider must be openai', 400, [{ path: 'provider', reason: provider === '' ? 'required' : 'invalid' }]);
    }
    if (apiKey.length < MODEL_KEY_MIN || apiKey.length > MODEL_KEY_MAX || /\s/.test(apiKey)) {
      return errorBody('VALIDATION_ERROR', 'api_key must be 20 to 300 characters with no spaces', 400, [{ path: 'api_key', reason: apiKey === '' ? 'required' : 'invalid' }]);
    }
    let modelValue: string | null = null;
    if (model !== undefined && model !== null) {
      if (typeof model !== 'string' || model.length < 1 || model.length > MODEL_NAME_MAX || !MODEL_NAME_PATTERN.test(model)) {
        return errorBody('VALIDATION_ERROR', 'model must be 1 to 100 letters, numbers, dots, dashes, colons or underscores', 400, [{ path: 'model', reason: 'invalid' }]);
      }
      modelValue = model;
    }
    const now = new Date().toISOString();
    const all = loadModelKeys();
    all[workspace] = {
      last4: apiKey.slice(-4),
      model: modelValue,
      updated_at: now,
      terms_accepted_at: now,
    };
    saveStore(MODEL_KEY_KEY, all);
    return ok(modelKeyStatus(workspace));
  }),
  http.delete(/\/v1\/workspace\/model-key$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const all = loadModelKeys();
    delete all[workspace];
    saveStore(MODEL_KEY_KEY, all);
    return ok(modelKeyStatus(workspace));
  }),
];
