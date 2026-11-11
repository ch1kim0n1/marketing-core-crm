// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { resetMockState } from '../src/mocks/handlers.ts';
import { server } from '../src/mocks/node.ts';

const BASE = 'http://localhost';
const WORKSPACE = { 'X-Workspace-ID': 'mock-workspace' };

function headers(extra: Record<string, string> = {}) {
  return { 'content-type': 'application/json', ...WORKSPACE, ...extra };
}

function idem(): { 'Idempotency-Key': string } {
  return { 'Idempotency-Key': crypto.randomUUID() };
}

async function postJson(path: string, body: unknown, extra: Record<string, string> = {}) {
  return fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: headers({ ...idem(), ...extra }),
    body: JSON.stringify(body),
  });
}

async function getJson(path: string) {
  return fetch(`${BASE}${path}`, { headers: WORKSPACE });
}

type Envelope<T> = { data: T; meta: { request_id: string } };
type ErrorEnvelope = { error: { code: string; message: string; request_id: string; details?: { path: string; reason: string }[] } };

async function createImport(filename: string): Promise<string> {
  const response = await postJson('/v1/imports', {
    filename,
    size_bytes: 128,
    sha256: 'a'.repeat(64),
  });
  expect(response.status).toBe(200);
  const body = (await response.json()) as Envelope<{ import_id: string }>;
  return body.data.import_id;
}

async function completeUpload(id: string) {
  const response = await postJson(`/v1/imports/${id}/complete-upload`, { sha256: 'a'.repeat(64) });
  expect(response.status).toBe(200);
}

async function status(id: string) {
  const response = await getJson(`/v1/imports/${id}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as Envelope<Record<string, unknown>>).data;
}

beforeAll(() => server.listen());
afterAll(() => server.close());
beforeEach(() => {
  resetMockState();
});

describe('custom fields mock', () => {
  it('lists empty, creates a field and rejects a bad key', async () => {
    const empty = await getJson('/v1/custom-fields?type=contact');
    expect(empty.status).toBe(200);
    expect(((await empty.json()) as Envelope<unknown[]>).data).toEqual([]);

    const created = await postJson('/v1/custom-fields', {
      type: 'contact',
      key: 'renewal_date',
      label: 'Renewal date',
      kind: 'date',
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as Envelope<{ field: { property: string; label: string; kind: string } }>;
    expect(createdBody.data.field.property).toBe('cf_renewal_date');
    expect(createdBody.data.field.kind).toBe('date');

    const list = await getJson('/v1/custom-fields?type=contact');
    const fields = ((await list.json()) as Envelope<{ property: string }[]>).data;
    expect(fields.map((field) => field.property)).toEqual(['cf_renewal_date']);

    const badKey = await postJson('/v1/custom-fields', {
      type: 'contact',
      key: 'Bad Key!',
      label: 'Bad',
      kind: 'text',
    });
    expect(badKey.status).toBe(400);
    expect(((await badKey.json()) as ErrorEnvelope).error.code).toBe('VALIDATION_ERROR');

    const noOptions = await postJson('/v1/custom-fields', {
      type: 'contact',
      key: 'tier',
      label: 'Tier',
      kind: 'select',
    });
    expect(noOptions.status).toBe(400);
    expect(((await noOptions.json()) as ErrorEnvelope).error.details?.[0]?.path).toBe('options');

    const missingWorkspace = await fetch(`${BASE}/v1/custom-fields?type=contact`);
    expect(missingWorkspace.status).toBe(400);
  });
});

describe('api keys mock', () => {
  it('creates a key once, lists the prefix and revokes idempotently', async () => {
    const empty = await getJson('/v1/api-keys');
    expect(((await empty.json()) as Envelope<unknown[]>).data).toEqual([]);

    const created = await postJson('/v1/api-keys', { name: 'Reports', scope: 'read' });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as Envelope<{ prefix: string; secret: string; scope: string }>;
    expect(createdBody.data.secret).toMatch(/^bck_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(createdBody.data.secret.startsWith(`${createdBody.data.prefix}_`)).toBe(true);
    expect(createdBody.data.scope).toBe('read');

    const list = await getJson('/v1/api-keys');
    const keys = ((await list.json()) as Envelope<Record<string, unknown>[]>).data;
    expect(keys).toHaveLength(1);
    expect(keys[0]?.prefix).toBe(createdBody.data.prefix);
    expect(keys[0]).not.toHaveProperty('secret');

    const id = keys[0]?.id as string;
    const revoked = await fetch(`${BASE}/v1/api-keys/${id}`, { method: 'DELETE', headers: WORKSPACE });
    expect(revoked.status).toBe(200);
    const revokedBody = (await revoked.json()) as Envelope<{ revoked_at: string | null }>;
    expect(revokedBody.data.revoked_at).not.toBeNull();

    const again = await fetch(`${BASE}/v1/api-keys/${id}`, { method: 'DELETE', headers: WORKSPACE });
    expect(again.status).toBe(200);

    const missing = await fetch(`${BASE}/v1/api-keys/${crypto.randomUUID()}`, {
      method: 'DELETE',
      headers: WORKSPACE,
    });
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as ErrorEnvelope).error.code).toBe('NOT_FOUND');
  });

  it('rejects a bad scope and caps unrevoked keys at 10', async () => {
    const bad = await postJson('/v1/api-keys', { name: 'x', scope: 'admin' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as ErrorEnvelope).error.details?.[0]?.path).toBe('scope');

    for (let index = 0; index < 10; index += 1) {
      const response = await postJson('/v1/api-keys', { name: `key-${index}`, scope: 'write' });
      expect(response.status).toBe(201);
    }
    const eleventh = await postJson('/v1/api-keys', { name: 'one too many', scope: 'read' });
    expect(eleventh.status).toBe(400);
    expect(((await eleventh.json()) as ErrorEnvelope).error.message).toContain('10');
  });
});

describe('webhooks mock', () => {
  it('creates an endpoint, tests it pending then delivered, and deletes it', async () => {
    const badUrl = await postJson('/v1/webhooks', {
      url: 'http://example.com/hook',
      event_types: ['object.created'],
    });
    expect(badUrl.status).toBe(400);
    expect(((await badUrl.json()) as ErrorEnvelope).error.details?.[0]?.reason).toBe('scheme_not_allowed');

    const noEvents = await postJson('/v1/webhooks', {
      url: 'https://example.com/hook',
      event_types: [],
    });
    expect(noEvents.status).toBe(400);

    const created = await postJson('/v1/webhooks', {
      url: 'https://example.com/hook',
      event_types: ['object.created', 'object.updated'],
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as Envelope<{
      id: string;
      signing_secret: string;
      active: boolean;
      last_delivery: unknown;
    }>;
    expect(createdBody.data.signing_secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);
    expect(createdBody.data.active).toBe(true);
    expect(createdBody.data.last_delivery).toBeNull();
    const endpointId = createdBody.data.id;

    const list = await getJson('/v1/webhooks');
    const endpoints = ((await list.json()) as Envelope<Record<string, unknown>[]>).data;
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]).not.toHaveProperty('signing_secret');

    const patched = await fetch(`${BASE}/v1/webhooks/${endpointId}`, {
      method: 'PATCH',
      headers: headers(),
      body: JSON.stringify({ active: false }),
    });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as Envelope<{ active: boolean }>).data.active).toBe(false);

    const tested = await postJson(`/v1/webhooks/${endpointId}/test`, {});
    expect(tested.status).toBe(202);
    const testDelivery = ((await tested.json()) as Envelope<{ status: string; event_type: string }>).data;
    expect(testDelivery.status).toBe('pending');
    expect(testDelivery.event_type).toBe('webhook.test');

    const firstList = await getJson(`/v1/webhooks/${endpointId}/deliveries`);
    const first = ((await firstList.json()) as Envelope<{ status: string }[]>).data;
    expect(first[0]?.status).toBe('pending');

    const secondList = await getJson(`/v1/webhooks/${endpointId}/deliveries`);
    const second = ((await secondList.json()) as Envelope<{ status: string; last_http_status: number | null }[]>).data;
    expect(second[0]?.status).toBe('delivered');
    expect(second[0]?.last_http_status).toBe(200);

    const deleted = await fetch(`${BASE}/v1/webhooks/${endpointId}`, { method: 'DELETE', headers: WORKSPACE });
    expect(deleted.status).toBe(200);
    expect(((await deleted.json()) as Envelope<{ deleted: boolean }>).data.deleted).toBe(true);

    const gone = await getJson(`/v1/webhooks/${endpointId}/deliveries`);
    expect(gone.status).toBe(404);
  });
});

describe('model key mock', () => {
  it('reports none, stores a workspace key and clears back to none', async () => {
    const initial = await getJson('/v1/workspace/model-key');
    expect(((await initial.json()) as Envelope<{ source: string }>).data.source).toBe('none');

    const short = await fetch(`${BASE}/v1/workspace/model-key`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ provider: 'openai', api_key: 'too-short', accept_terms: true }),
    });
    expect(short.status).toBe(400);

    const noConsent = await fetch(`${BASE}/v1/workspace/model-key`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ provider: 'openai', api_key: 'sk-test-abcdefghijklmnop' }),
    });
    expect(noConsent.status).toBe(400);

    const set = await fetch(`${BASE}/v1/workspace/model-key`, {
      method: 'PUT',
      headers: headers(),
      body: JSON.stringify({ provider: 'openai', api_key: 'sk-test-abcdefghijklmnop', model: 'gpt-4.1-mini', accept_terms: true }),
    });
    expect(set.status).toBe(200);
    const status = ((await set.json()) as Envelope<{ source: string; last4: string; model: string | null }>).data;
    expect(status.source).toBe('workspace');
    expect(status.last4).toBe('mnop');
    expect(status.model).toBe('gpt-4.1-mini');

    const listed = await getJson('/v1/workspace/model-key');
    const listedBody = (await listed.json()) as Envelope<{ source: string; last4: string }>;
    expect(listedBody.data.source).toBe('workspace');
    expect(JSON.stringify(listedBody)).not.toContain('sk-test-abcdefghijklmnop');

    const cleared = await fetch(`${BASE}/v1/workspace/model-key`, { method: 'DELETE', headers: WORKSPACE });
    expect(cleared.status).toBe(200);
    expect(((await cleared.json()) as Envelope<{ source: string }>).data.source).toBe('none');
  });
});

describe('detected source in import profiles', () => {
  it('marks hubspot and pipedrive file names on the mocked profile', async () => {
    const hubspotId = await createImport('f14_hubspot_contacts.csv');
    await completeUpload(hubspotId);
    await status(hubspotId);
    const profile = await getJson(`/v1/imports/${hubspotId}/profile`);
    expect(profile.status).toBe(200);
    const hubspotProfile = (await profile.json()) as Envelope<{
      tables: { detected_source?: { system: string; object: string; confidence: number } }[];
    }>;
    expect(hubspotProfile.data.tables[0]?.detected_source).toEqual({
      system: 'hubspot',
      object: 'contacts',
      confidence: 1,
    });

    const pipedriveId = await createImport('f15_pipedrive_persons.csv');
    await completeUpload(pipedriveId);
    await status(pipedriveId);
    const pipedriveProfile = (await getJson(`/v1/imports/${pipedriveId}/profile`)).json() as Promise<
      Envelope<{ tables: { detected_source?: { system: string; object: string } }[] }>
    >;
    const pipedriveBody = await pipedriveProfile;
    expect(pipedriveBody.data.tables[0]?.detected_source?.system).toBe('pipedrive');
    expect(pipedriveBody.data.tables[0]?.detected_source?.object).toBe('persons');

    const plainId = await createImport('plain-export.csv');
    await completeUpload(plainId);
    await status(plainId);
    const plainProfile = (await (await getJson(`/v1/imports/${plainId}/profile`)).json()) as Envelope<{
      tables: { detected_source?: unknown }[];
    }>;
    expect(plainProfile.data.tables[0]?.detected_source).toBeUndefined();
  });
});
