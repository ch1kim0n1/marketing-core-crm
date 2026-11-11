import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AssistantModel } from '../../src/assistant/model.ts';
import { createStubAssistantModel } from '../../src/assistant/provider-stub.ts';
import {
  call,
  createTestApp,
  PRINCIPAL_A,
  TENANT_A,
  TENANT_B,
  type TestApp,
} from '../helpers.ts';

// M10 contract tests: object history, lineage and graph, custom fields,
// customer API keys, webhooks and the workspace model key (BYOK).

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp({});
  ctx.store.seedCrmTypes(TENANT_A);
  ctx.store.seedCrmTypes(TENANT_B);
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

async function publishedTypeId(
  app: FastifyInstance,
  token: string,
  workspace: string,
  key: string,
) {
  const res = await call(app, {
    method: 'GET',
    path: '/v1/object-types?status=published',
    ...authed(token, workspace),
  });
  expect(res.statusCode).toBe(200);
  const type = (res.json().data as Array<{ id: string; key: string }>).find(
    (t) => t.key === key,
  );
  if (type === undefined) throw new Error(`type ${key} not published`);
  return type.id;
}

async function createObject(
  app: FastifyInstance,
  token: string,
  workspace: string,
  typeKey: string,
  data: Record<string, unknown>,
): Promise<string> {
  const typeId = await publishedTypeId(app, token, workspace, typeKey);
  const res = await call(app, {
    method: 'POST',
    path: '/v1/objects',
    ...authed(token, workspace),
    body: { type_id: typeId, data },
    idempotencyKey: `obj-${randomUUID()}`,
  });
  expect(res.statusCode).toBe(200);
  return res.json().data.id as string;
}

async function patchObject(
  app: FastifyInstance,
  token: string,
  workspace: string,
  id: string,
  expectedVersion: number,
  patch: Record<string, unknown>,
) {
  return call(app, {
    method: 'PATCH',
    path: `/v1/objects/${id}`,
    ...authed(token, workspace),
    body: { expected_version: expectedVersion, patch },
    idempotencyKey: `patch-${randomUUID()}`,
  });
}

const SECRET_KEY = randomBytes(32);

describe('GET /v1/objects/{id}/history', () => {
  it('returns created and updated entries newest first with complete true', async () => {
    const objectId = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Ada',
      email: 'ada@example.com',
    });
    const patched = await patchObject(ctx.app, ctx.tokens.alice, TENANT_A, objectId, 1, {
      email: 'ada.new@example.com',
    });
    expect(patched.statusCode).toBe(200);

    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}/history`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.object_id).toBe(objectId);
    expect(data.complete).toBe(true);
    expect(data.entries).toHaveLength(2);

    const [updated, created] = data.entries;
    expect(updated.version).toBe(2);
    expect(updated.change).toBe('updated');
    expect(updated.changes).toEqual([
      { field: 'email', before: 'ada@example.com', after: 'ada.new@example.com' },
    ]);
    expect(created.version).toBe(1);
    expect(created.change).toBe('created');
    expect(created.changes).toEqual([
      { field: 'email', before: null, after: 'ada@example.com' },
      { field: 'name', before: null, after: 'Ada' },
    ]);
    expect(updated.actor_id).toBe(PRINCIPAL_A);
  });

  it('records an archived entry with empty changes', async () => {
    const objectId = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Archived Person',
    });
    const archived = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1 },
      idempotencyKey: `arch-${randomUUID()}`,
    });
    expect(archived.statusCode).toBe(200);
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}/history`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const entries = res.json().data.entries;
    expect(entries[0].change).toBe('archived');
    expect(entries[0].changes).toEqual([]);
  });

  it('requires auth, object:read and a same-tenant object', async () => {
    const objectId = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Tenant A',
    });
    const foreignId = await createObject(ctx.app, ctx.tokens.bob, TENANT_B, 'contact', {
      name: 'Tenant B',
    });

    const noToken = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}/history`,
      workspace: TENANT_A,
    });
    expect(noToken.statusCode).toBe(401);

    const denied = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}/history`,
      ...authed(ctx.tokens.erin),
    });
    expect(denied.statusCode).toBe(403);

    const foreign = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${foreignId}/history`,
      ...authed(ctx.tokens.alice),
    });
    expect(foreign.statusCode).toBe(404);

    const missing = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${randomUUID()}/history`,
      ...authed(ctx.tokens.alice),
    });
    expect(missing.statusCode).toBe(404);
  });
});

describe('GET /v1/objects/{id}/lineage and /graph', () => {
  it('returns source null and per-field lineage for a manual object', async () => {
    const objectId = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Manual',
      email: 'manual@example.com',
    });
    await patchObject(ctx.app, ctx.tokens.alice, TENANT_A, objectId, 1, {
      email: 'changed@example.com',
    });
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}/lineage`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.object_id).toBe(objectId);
    expect(data.source).toBeNull();
    const fields = data.fields as Array<Record<string, unknown>>;
    expect(fields.map((field) => field.field)).toEqual(['email', 'name']);
    const email = fields.find((field) => field.field === 'email');
    expect(email?.changed_since_import).toBe(false);
    expect(email?.source_column).toBeNull();
    expect(email?.last_changed_at).toBeTruthy();
  });

  it('walks relations breadth first and uses relation type keys', async () => {
    const relationTypeId = '77777777-7777-4777-8777-777777777777';
    ctx.store.seedRelationType(TENANT_A, 'm10_link', relationTypeId);
    const root = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Root',
    });
    const middle = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Middle',
    });
    const leaf = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Leaf Person',
      email: 'leaf@example.com',
    });
    for (const [source, target] of [
      [root, middle],
      [middle, leaf],
    ] as const) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: '/v1/relations',
        ...authed(ctx.tokens.alice),
        body: { relation_type_id: relationTypeId, source_id: source, target_id: target },
        idempotencyKey: `rel-${randomUUID()}`,
      });
      expect(res.statusCode).toBe(200);
    }

    const depth1 = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${root}/graph?depth=1`,
      ...authed(ctx.tokens.alice),
    });
    expect(depth1.statusCode).toBe(200);
    const graph1 = depth1.json().data;
    expect(graph1.root_id).toBe(root);
    expect(graph1.nodes.map((n: { id: string }) => n.id).sort()).toEqual(
      [root, middle].sort(),
    );
    expect(graph1.nodes.find((n: { id: string }) => n.id === middle)?.depth).toBe(1);
    expect(graph1.edges).toHaveLength(1);
    expect(graph1.edges[0].relation_type).toBe('m10_link');
    expect(graph1.truncated).toBe(false);

    const depth2 = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${root}/graph?depth=2`,
      ...authed(ctx.tokens.alice),
    });
    const graph2 = depth2.json().data;
    expect(graph2.nodes.map((n: { id: string }) => n.id)).toContain(leaf);
    expect(graph2.nodes.find((n: { id: string }) => n.id === leaf)?.label).toBe(
      'Leaf Person',
    );
    expect(graph2.edges).toHaveLength(2);

    const badDepth = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${root}/graph?depth=3`,
      ...authed(ctx.tokens.alice),
    });
    expect(badDepth.statusCode).toBe(400);
    expect(badDepth.json().error.code).toBe('VALIDATION_ERROR');

    const foreign = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${randomUUID()}/graph`,
      ...authed(ctx.tokens.alice),
    });
    expect(foreign.statusCode).toBe(404);
  });
});

describe('/v1/custom-fields', () => {
  it('lists, adds and re-lists a select custom field', async () => {
    const empty = await call(ctx.app, {
      method: 'GET',
      path: '/v1/custom-fields?type=contact',
      ...authed(ctx.tokens.alice),
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data).toEqual([]);

    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.alice),
      body: {
        type: 'contact',
        key: 'loyalty_tier',
        label: 'Loyalty Tier',
        kind: 'select',
        options: ['gold', 'silver'],
      },
      idempotencyKey: `cf-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(201);
    const data = created.json().data;
    expect(data.field).toEqual({
      property: 'cf_loyalty_tier',
      label: 'Loyalty Tier',
      kind: 'select',
      options: ['gold', 'silver'],
      archived: false,
    });
    expect(typeof data.type_id).toBe('string');
    expect(data.type_version).toBeGreaterThanOrEqual(2);

    const listed = await call(ctx.app, {
      method: 'GET',
      path: '/v1/custom-fields?type=contact',
      ...authed(ctx.tokens.alice),
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().data).toEqual([data.field]);
  });

  it('requires Idempotency-Key, schema:write and valid input', async () => {
    const noKey = await call(ctx.app, {
      method: 'POST',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.alice),
      body: { type: 'contact', key: 'f1', label: 'F1', kind: 'text' },
    });
    expect(noKey.statusCode).toBe(400);

    const denied = await call(ctx.app, {
      method: 'POST',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.carol),
      body: { type: 'contact', key: 'f1', label: 'F1', kind: 'text' },
      idempotencyKey: `cf-${randomUUID()}`,
    });
    expect(denied.statusCode).toBe(403);

    for (const body of [
      { type: 'contact', key: 'f1', label: 'F1' },
      { type: 'contact', key: 'f1', label: 'F1', kind: 'select' },
      { type: 'contact', key: 'f1', label: 'F1', kind: 'text', options: ['a'] },
      { type: 'contact', key: 'Bad Key', label: 'F1', kind: 'text' },
      { type: 'widget', key: 'f1', label: 'F1', kind: 'text' },
    ]) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: '/v1/custom-fields',
        ...authed(ctx.tokens.alice),
        body,
        idempotencyKey: `cf-${randomUUID()}`,
      });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects a duplicate field and requires the type query', async () => {
    const body = { type: 'contact', key: 'tier', label: 'Tier', kind: 'text' };
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: `cf-${randomUUID()}`,
    });
    expect(first.statusCode).toBe(201);
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: `cf-${randomUUID()}`,
    });
    expect(second.statusCode).toBe(400);

    const noType = await call(ctx.app, {
      method: 'GET',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.alice),
    });
    expect(noType.statusCode).toBe(400);

    const deniedList = await call(ctx.app, {
      method: 'GET',
      path: '/v1/custom-fields?type=contact',
      ...authed(ctx.tokens.erin),
    });
    expect(deniedList.statusCode).toBe(403);
  });
});

async function createApiKey(
  app: FastifyInstance,
  token: string,
  workspace: string,
  name: string,
  scope: 'read' | 'write',
): Promise<{ id: string; secret: string; prefix: string }> {
  const res = await call(app, {
    method: 'POST',
    path: '/v1/api-keys',
    ...authed(token, workspace),
    body: { name, scope },
  });
  expect(res.statusCode).toBe(201);
  const data = res.json().data;
  return { id: data.id as string, secret: data.secret as string, prefix: data.prefix as string };
}

describe('/v1/api-keys', () => {
  it('creates a key, lists it without the secret, and authenticates requests', async () => {
    const objectId = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Key Target',
    });
    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'ci bot', 'read');
    expect(key.secret).toMatch(/^bck_[a-f0-9]{16}_[A-Za-z0-9_-]{43}$/);
    expect(key.prefix).toBe(`bck_${key.secret.split('_')[1]}`);

    const list = await call(ctx.app, {
      method: 'GET',
      path: '/v1/api-keys',
      ...authed(ctx.tokens.alice),
    });
    expect(list.statusCode).toBe(200);
    const items = list.json().data as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]?.prefix).toBe(key.prefix);
    expect(items[0]).not.toHaveProperty('secret');
    expect(JSON.stringify(items)).not.toContain(key.secret);

    // Read scope can list objects, with or without the workspace header.
    for (const workspace of [TENANT_A, undefined] as const) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: '/v1/objects',
        token: key.secret,
        ...(workspace !== undefined ? { workspace } : {}),
      });
      expect(res.statusCode).toBe(200);
    }

    // A different workspace header is refused.
    const wrongWorkspace = await call(ctx.app, {
      method: 'GET',
      path: '/v1/objects',
      token: key.secret,
      workspace: TENANT_B,
    });
    expect(wrongWorkspace.statusCode).toBe(403);

    // Read scope cannot write or manage keys.
    const patch = await patchObject(ctx.app, key.secret, TENANT_A, objectId, 1, {
      name: 'Changed',
    });
    expect(patch.statusCode).toBe(403);
    const manage = await call(ctx.app, {
      method: 'GET',
      path: '/v1/api-keys',
      token: key.secret,
      workspace: TENANT_A,
    });
    expect(manage.statusCode).toBe(403);
    expect(manage.json().error.message).toContain('API keys cannot manage workspace settings');
  });

  it('lets a write key patch objects but never manage keys', async () => {
    const objectId = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, 'contact', {
      name: 'Write Target',
    });
    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'writer', 'write');
    const patched = await patchObject(ctx.app, key.secret, TENANT_A, objectId, 1, {
      name: 'Updated By Key',
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().data.data.name).toBe('Updated By Key');

    const manage = await call(ctx.app, {
      method: 'POST',
      path: '/v1/api-keys',
      token: key.secret,
      workspace: TENANT_A,
      body: { name: 'nested', scope: 'read' },
    });
    expect(manage.statusCode).toBe(403);
  });

  it('revokes a key and the secret stops working', async () => {
    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'temp', 'read');
    const revoked = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/api-keys/${key.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data.revoked_at).not.toBeNull();

    const after = await call(ctx.app, {
      method: 'GET',
      path: '/v1/objects',
      token: key.secret,
      workspace: TENANT_A,
    });
    expect(after.statusCode).toBe(401);
  });

  it('hides the secret from lists and logs', async () => {
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        chunks.push(chunk.toString());
        done();
      },
    });
    const logged = await createTestApp({ logStream: stream });
    try {
      logged.store.seedCrmTypes(TENANT_A);
      const key = await createApiKey(logged.app, logged.tokens.alice, TENANT_A, 'quiet', 'read');
      await call(logged.app, {
        method: 'GET',
        path: '/v1/objects',
        token: key.secret,
        workspace: TENANT_A,
      });
      await call(logged.app, {
        method: 'DELETE',
        path: `/v1/api-keys/${key.id}`,
        ...authed(logged.tokens.alice),
      });
      await logged.app.close();
      expect(chunks.join('')).not.toContain(key.secret);
      // Sanity: the stream really captured request logs.
      expect(chunks.join('')).toContain('incoming request');
    } finally {
      await logged.app.close();
    }
  });

  it('denies members without workspace:admin and rejects bad tokens', async () => {
    for (const token of [ctx.tokens.carol, ctx.tokens.dave]) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: '/v1/api-keys',
        ...authed(token),
      });
      expect(res.statusCode).toBe(403);
      const created = await call(ctx.app, {
        method: 'POST',
        path: '/v1/api-keys',
        ...authed(token),
        body: { name: 'nope', scope: 'read' },
      });
      expect(created.statusCode).toBe(403);
    }

    const noToken = await call(ctx.app, {
      method: 'GET',
      path: '/v1/api-keys',
      workspace: TENANT_A,
    });
    expect(noToken.statusCode).toBe(401);

    for (const bad of ['bck_malformed', 'bck_0123456789abcdef_short']) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: '/v1/objects',
        token: bad,
        workspace: TENANT_A,
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it('rate limits a key at 120 requests per minute', async () => {
    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'busy', 'read');
    for (let index = 0; index < 120; index += 1) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: '/v1/objects',
        token: key.secret,
        workspace: TENANT_A,
      });
      expect(res.statusCode).toBe(200);
    }
    const limited = await call(ctx.app, {
      method: 'GET',
      path: '/v1/objects',
      token: key.secret,
      workspace: TENANT_A,
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('RATE_LIMITED');
  });

  it('returns 404 revoking another tenant key id', async () => {
    const bobKey = await createApiKey(ctx.app, ctx.tokens.bob, TENANT_B, 'bob key', 'read');
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/api-keys/${bobKey.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('/v1/webhooks', () => {
  async function webhookApp() {
    const app = await createTestApp({ secretKey: SECRET_KEY });
    app.store.seedCrmTypes(TENANT_A);
    app.store.seedCrmTypes(TENANT_B);
    return app;
  }

  it('creates an endpoint, shows the signing secret once, and lists safely', async () => {
    const app = await webhookApp();
    try {
      const created = await call(app.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(app.tokens.alice),
        body: { url: 'https://example.com/hook', event_types: ['object.created'] },
      });
      expect(created.statusCode).toBe(201);
      const data = created.json().data;
      expect(data.url).toBe('https://example.com/hook');
      expect(data.event_types).toEqual(['object.created']);
      expect(data.active).toBe(true);
      expect(data.last_delivery).toBeNull();
      expect(data.signing_secret).toMatch(/^whsec_[A-Za-z0-9_-]{43}$/);

      const list = await call(app.app, {
        method: 'GET',
        path: '/v1/webhooks',
        ...authed(app.tokens.alice),
      });
      expect(list.statusCode).toBe(200);
      const items = list.json().data as Array<Record<string, unknown>>;
      expect(items).toHaveLength(1);
      expect(items[0]).not.toHaveProperty('signing_secret');
      expect(JSON.stringify(items)).not.toContain(data.signing_secret);
      return data.id as string;
    } finally {
      await app.app.close();
    }
  });

  it('rejects unsafe URLs with VALIDATION_ERROR', async () => {
    const app = await webhookApp();
    try {
      for (const url of [
        'http://127.0.0.1/hook',
        'http://localhost/hook',
        'https://10.0.0.5/hook',
        'https://user:pass@example.com/hook',
        'ftp://example.com/hook',
      ]) {
        const res = await call(app.app, {
          method: 'POST',
          path: '/v1/webhooks',
          ...authed(app.tokens.alice),
          body: { url, event_types: ['object.created'] },
        });
        expect(res.statusCode, url).toBe(400);
        expect(res.json().error.code).toBe('VALIDATION_ERROR');
      }
      // Plain http needs the insecure opt-in.
      const http = await call(app.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(app.tokens.alice),
        body: { url: 'http://example.com/hook', event_types: ['object.created'] },
      });
      expect(http.statusCode).toBe(400);
    } finally {
      await app.app.close();
    }
  });

  it('allows http only with webhookAllowInsecure and needs secret storage', async () => {
    const insecure = await createTestApp({ secretKey: SECRET_KEY, webhookAllowInsecure: true });
    try {
      const res = await call(insecure.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(insecure.tokens.alice),
        body: { url: 'http://example.com/hook', event_types: ['object.created'] },
      });
      expect(res.statusCode).toBe(201);
    } finally {
      await insecure.app.close();
    }

    const noSecrets = await createTestApp({});
    try {
      const res = await call(noSecrets.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(noSecrets.tokens.alice),
        body: { url: 'https://example.com/hook', event_types: ['object.created'] },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('NOT_CONFIGURED');
    } finally {
      await noSecrets.app.close();
    }
  });

  it('patches, tests, lists deliveries and deletes an endpoint', async () => {
    const app = await webhookApp();
    try {
      const created = await call(app.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(app.tokens.alice),
        body: { url: 'https://example.com/hook', event_types: ['object.created', 'object.updated'] },
      });
      const id = created.json().data.id as string;

      const patched = await call(app.app, {
        method: 'PATCH',
        path: `/v1/webhooks/${id}`,
        ...authed(app.tokens.alice),
        body: { active: false, event_types: ['object.updated'] },
      });
      expect(patched.statusCode).toBe(200);
      expect(patched.json().data.active).toBe(false);
      expect(patched.json().data.event_types).toEqual(['object.updated']);

      const tested = await call(app.app, {
        method: 'POST',
        path: `/v1/webhooks/${id}/test`,
        ...authed(app.tokens.alice),
      });
      expect(tested.statusCode).toBe(202);
      const delivery = tested.json().data;
      expect(delivery.status).toBe('pending');
      expect(delivery.event_type).toBe('webhook.test');
      expect(delivery.endpoint_id).toBe(id);

      const deliveries = await call(app.app, {
        method: 'GET',
        path: `/v1/webhooks/${id}/deliveries`,
        ...authed(app.tokens.alice),
      });
      expect(deliveries.statusCode).toBe(200);
      const items = deliveries.json().data as Array<Record<string, unknown>>;
      expect(items).toHaveLength(1);
      expect(items[0]?.id).toBe(delivery.id);

      const deleted = await call(app.app, {
        method: 'DELETE',
        path: `/v1/webhooks/${id}`,
        ...authed(app.tokens.alice),
      });
      expect(deleted.statusCode).toBe(200);
      expect(deleted.json().data).toEqual({ id, deleted: true });

      const gone = await call(app.app, {
        method: 'GET',
        path: `/v1/webhooks/${id}/deliveries`,
        ...authed(app.tokens.alice),
      });
      expect(gone.statusCode).toBe(404);
    } finally {
      await app.app.close();
    }
  });

  it('isolates endpoints per tenant and denies members without workspace:admin', async () => {
    const app = await webhookApp();
    try {
      const bobCreated = await call(app.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(app.tokens.bob, TENANT_B),
        body: { url: 'https://example.com/bob', event_types: ['object.created'] },
      });
      expect(bobCreated.statusCode).toBe(201);
      const bobId = bobCreated.json().data.id as string;

      for (const [method, path, body] of [
        ['GET', `/v1/webhooks/${bobId}/deliveries`, undefined],
        ['PATCH', `/v1/webhooks/${bobId}`, { active: false }],
        ['DELETE', `/v1/webhooks/${bobId}`, undefined],
        ['POST', `/v1/webhooks/${bobId}/test`, undefined],
      ] as const) {
        const res = await call(app.app, {
          method,
          path,
          ...authed(app.tokens.alice),
          ...(body !== undefined ? { body } : {}),
        });
        expect(res.statusCode, `${method} ${path}`).toBe(404);
      }

      const denied = await call(app.app, {
        method: 'GET',
        path: '/v1/webhooks',
        ...authed(app.tokens.carol),
      });
      expect(denied.statusCode).toBe(403);
      const deniedCreate = await call(app.app, {
        method: 'POST',
        path: '/v1/webhooks',
        ...authed(app.tokens.carol),
        body: { url: 'https://example.com/x', event_types: ['object.created'] },
      });
      expect(deniedCreate.statusCode).toBe(403);

      const noToken = await call(app.app, {
        method: 'GET',
        path: '/v1/webhooks',
        workspace: TENANT_A,
      });
      expect(noToken.statusCode).toBe(401);
    } finally {
      await app.app.close();
    }
  });
});

describe('/v1/workspace/model-key', () => {
  it('reports none, then server, then workspace and never the key', async () => {
    const app = await createTestApp({ secretKey: SECRET_KEY, assistant: { model: createStubAssistantModel() } });
    try {
      const none = await call(app.app, {
        method: 'GET',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
      });
      // A configured server provider shows as server before any workspace key.
      expect(none.statusCode).toBe(200);
      expect(none.json().data).toEqual({
        source: 'server',
        provider: 'openai',
        model: 'gpt-4.1-mini',
        last4: null,
        updated_at: null,
        terms_accepted_at: null,
      });

      const apiKey = 'sk-test-byok-key-0123456789abcdef';
      const put = await call(app.app, {
        method: 'PUT',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
        body: { provider: 'openai', api_key: apiKey, model: 'gpt-4.1', accept_terms: true },
      });
      expect(put.statusCode).toBe(200);
      const status = put.json().data;
      expect(status).toMatchObject({
        source: 'workspace',
        provider: 'openai',
        model: 'gpt-4.1',
        last4: 'cdef',
      });
      expect(status.updated_at).toBeTruthy();
      expect(JSON.stringify(status)).not.toContain(apiKey);

      const get = await call(app.app, {
        method: 'GET',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
      });
      expect(get.statusCode).toBe(200);
      expect(get.json().data.last4).toBe('cdef');
      expect(JSON.stringify(get.json())).not.toContain(apiKey);

      const cleared = await call(app.app, {
        method: 'DELETE',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
      });
      expect(cleared.statusCode).toBe(200);
      expect(cleared.json().data.source).toBe('server');
    } finally {
      await app.app.close();
    }
  });

  it('returns 503 NOT_CONFIGURED on PUT without BC_SECRET_KEY', async () => {
    const app = await createTestApp({});
    try {
      const res = await call(app.app, {
        method: 'PUT',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
        body: {
          provider: 'openai',
          api_key: 'sk-test-byok-key-0123456789abcdef',
          accept_terms: true,
        },
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('NOT_CONFIGURED');
    } finally {
      await app.app.close();
    }
  });

  it('denies members without workspace:admin and validates input', async () => {
    const app = await createTestApp({ secretKey: SECRET_KEY });
    try {
      const denied = await call(app.app, {
        method: 'GET',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.carol),
      });
      expect(denied.statusCode).toBe(403);

      for (const body of [
        { provider: 'openai', api_key: 'short' },
        { provider: 'anthropic', api_key: 'sk-test-byok-key-0123456789abcdef' },
        { provider: 'openai', api_key: 'has space in it 0123456789abcdef' },
        { provider: 'openai' },
      ]) {
        const res = await call(app.app, {
          method: 'PUT',
          path: '/v1/workspace/model-key',
          ...authed(app.tokens.alice),
          body,
        });
        expect(res.statusCode, JSON.stringify(body)).toBe(400);
        expect(res.json().error.code).toBe('VALIDATION_ERROR');
      }
    } finally {
      await app.app.close();
    }
  });
});

describe('assistant BYOK model selection', () => {
  it('uses the workspace key when set and the server model after clearing', async () => {
    const serverCalls: string[] = [];
    const serverModel: AssistantModel = {
      async complete() {
        serverCalls.push('server');
        return { answer: 'server answer', cited_ids: [], insufficient: true };
      },
    };
    const byokCalls: Array<{ apiKey: string; model: string }> = [];
    let byokObjectId = '';
    const byokModel: AssistantModel = {
      async complete() {
        return {
          answer: 'byok answer',
          cited_ids: [byokObjectId],
          insufficient: false,
        };
      },
    };
    const app = await createTestApp({
      assistant: { model: serverModel },
      secretKey: SECRET_KEY,
      modelForKey: (apiKey, model) => {
        byokCalls.push({ apiKey, model });
        return byokModel;
      },
    });
    try {
      app.store.seedCrmTypes(TENANT_A);
      byokObjectId = await createObject(app.app, app.tokens.alice, TENANT_A, 'contact', {
        name: 'acme corp',
      });
      const apiKey = 'sk-byok-workspace-key-0123456789';
      const put = await call(app.app, {
        method: 'PUT',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
        body: { provider: 'openai', api_key: apiKey, model: 'gpt-4.1', accept_terms: true },
      });
      expect(put.statusCode).toBe(200);

      const askBody = { question: 'acme corp' };
      const first = await call(app.app, {
        method: 'POST',
        path: '/v1/assistant/ask',
        ...authed(app.tokens.alice),
        body: askBody,
        idempotencyKey: `ask-${randomUUID()}`,
      });
      expect(first.statusCode).toBe(200);
      expect(byokCalls).toEqual([{ apiKey, model: 'gpt-4.1' }]);
      expect(serverCalls).toHaveLength(0);
      expect(first.json().data.abstained).toBe(false);
      expect(first.json().data.citations[0].object_id).toBe(byokObjectId);

      const cleared = await call(app.app, {
        method: 'DELETE',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
      });
      expect(cleared.statusCode).toBe(200);

      const second = await call(app.app, {
        method: 'POST',
        path: '/v1/assistant/ask',
        ...authed(app.tokens.alice),
        body: askBody,
        idempotencyKey: `ask-${randomUUID()}`,
      });
      expect(second.statusCode).toBe(200);
      expect(serverCalls).toHaveLength(1);
      expect(byokCalls).toHaveLength(1);
      expect(second.json().data.abstained).toBe(true);
      expect(second.json().data.abstain_reason).toBe('no_evidence');
    } finally {
      await app.app.close();
    }
  });
});
