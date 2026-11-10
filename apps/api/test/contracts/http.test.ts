import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  call,
  createTestApp,
  TENANT_A,
  TENANT_B,
  TEST_ISSUER,
  type TestApp,
} from '../helpers.ts';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

async function createPublishedType(
  app: FastifyInstance,
  token: string,
  workspace: string,
  key = 'contact',
  schemaJson: Record<string, unknown> = { required: ['name'] },
): Promise<string> {
  const created = await call(app, {
    method: 'POST',
    path: '/v1/object-types',
    ...authed(token, workspace),
    body: { key, schema_json: schemaJson },
    idempotencyKey: `create-type-${randomUUID()}`,
  });
  expect(created.statusCode).toBe(200);
  const typeId = created.json().data.id as string;
  const published = await call(app, {
    method: 'POST',
    path: `/v1/object-types/${typeId}/publish`,
    ...authed(token, workspace),
    body: { expected_version: 1 },
    idempotencyKey: `publish-type-${randomUUID()}`,
  });
  expect(published.statusCode).toBe(200);
  expect(published.json().data.status).toBe('published');
  return typeId;
}

async function createObject(
  app: FastifyInstance,
  token: string,
  workspace: string,
  typeId: string,
  data: Record<string, unknown>,
  idempotencyKey = `obj-${randomUUID()}`,
) {
  return call(app, {
    method: 'POST',
    path: '/v1/objects',
    ...authed(token, workspace),
    body: { type_id: typeId, data },
    idempotencyKey,
  });
}

describe('GET /health', () => {
  it('returns ok without authentication', async () => {
    const res = await call(ctx.app, { method: 'GET', path: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('ok');
    expect(res.headers['x-request-id']).toBeTruthy();
  });
});

describe('authentication and workspace boundary', () => {
  it('rejects a missing bearer token with 401', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects a malformed bearer token with 401', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token: 'not-a-jwt',
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('rejects an expired token with 401', async () => {
    const token = await ctx.auth.signToken({
      sub: 'alice',
      expiresIn: Math.floor(Date.now() / 1000) - 3600,
    });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a token without an exp claim with 401', async () => {
    const token = await ctx.auth.signToken({ sub: 'alice', includeExpiry: false });
    const res = await call(ctx.app, { method: 'GET', path: '/v1/object-types', token, workspace: TENANT_A });
    expect(res.statusCode).toBe(401);
  });

  it('rejects an HS256 token with 401', async () => {
    const { SignJWT } = await import('jose');
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', kid: 'test-key' })
      .setIssuer('https://idp.test')
      .setAudience('bc-test')
      .setSubject('alice')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode('a-shared-secret-that-is-long-enough-123'));
    const res = await call(ctx.app, { method: 'GET', path: '/v1/object-types', token, workspace: TENANT_A });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a token for the wrong audience with 401', async () => {
    const token = await ctx.auth.signToken({ sub: 'alice', audience: 'other-api' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a token for the wrong issuer with 401', async () => {
    const token = await ctx.auth.signToken({ sub: 'alice', issuer: 'https://evil.example' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a token signed by an unknown key with 401', async () => {
    const { generateKeyPair } = await import('jose');
    const { privateKey } = await generateKeyPair('RS256');
    const token = await ctx.auth.signTokenWithKey(privateKey, { sub: 'alice' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a token with an unsupported typ header with 401', async () => {
    const token = await ctx.auth.signToken({ sub: 'alice', typ: 'refresh' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('UNAUTHENTICATED');
  });

  it('accepts a token with a recognized typ header', async () => {
    const token = await ctx.auth.signToken({ sub: 'alice', typ: 'at+jwt' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(200);
  });

  it('requires X-Workspace-ID on tenant routes', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token: ctx.tokens.alice,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a malformed workspace id', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token: ctx.tokens.alice,
      workspace: 'not-a-uuid',
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a workspace the user is not a member of with 403', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token: ctx.tokens.alice,
      workspace: TENANT_B,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('rejects a valid token with no membership with 403', async () => {
    const token = await ctx.auth.signToken({ sub: 'stranger' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('GET /v1/object-types', () => {
  it('lists published object types', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'company');
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types?status=published',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.meta.request_id).toBeTruthy();
    const ids = body.data.map((t: { id: string }) => t.id);
    expect(ids).toContain(typeId);
    expect(res.headers['x-request-id']).toBe(body.meta.request_id);
  });

  it('lists drafts and published types when status is omitted', async () => {
    const draft = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'mixed-draft', schema_json: {} },
      idempotencyKey: `mixed-draft-${randomUUID()}`,
    });
    const draftId = draft.json().data.id as string;
    const publishedId = await createPublishedType(
      ctx.app,
      ctx.tokens.alice,
      TENANT_A,
      'mixed-published',
    );
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const ids = res.json().data.map((t: { id: string }) => t.id);
    expect(ids).toContain(draftId);
    expect(ids).toContain(publishedId);
  });

  it('filters object types by status', async () => {
    const draft = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'status-draft', schema_json: {} },
      idempotencyKey: `status-draft-${randomUUID()}`,
    });
    const draftId = draft.json().data.id as string;
    const publishedId = await createPublishedType(
      ctx.app,
      ctx.tokens.alice,
      TENANT_A,
      'status-published',
    );

    const drafts = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types?status=draft',
      ...authed(ctx.tokens.alice),
    });
    expect(drafts.json().data.map((t: { id: string }) => t.id)).toEqual([draftId]);

    const published = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types?status=published',
      ...authed(ctx.tokens.alice),
    });
    expect(published.json().data.map((t: { id: string }) => t.id)).toEqual([publishedId]);
  });

  it('rejects an unknown status value', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types?status=bogus',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(400);
  });

  it('denies members without object:read', async () => {
    ctx.resolver.add({
      issuer: TEST_ISSUER,
      subject: 'erin',
      workspaceId: TENANT_A,
      tenantId: TENANT_A,
      principalId: randomUUID(),
      capabilities: ['audit:read'],
    });
    const token = await ctx.auth.signToken({ sub: 'erin' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });
});

describe('POST /v1/object-types', () => {
  it('creates a draft object type', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'lead', schema_json: { type: 'object' }, fields: [{ name: 'email' }] },
      idempotencyKey: 'create-lead-1',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.key).toBe('lead');
    expect(body.data.status).toBe('draft');
    expect(body.data.version).toBe(1);
  });

  it('requires an Idempotency-Key', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'lead', schema_json: {} },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects an invalid body', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { schema_json: {} },
      idempotencyKey: 'bad-body-1',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'key' })]),
    );
  });

  it('rejects unexpected body fields', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'x', schema_json: {}, admin: true },
      idempotencyKey: 'bad-body-2',
    });
    expect(res.statusCode).toBe(400);
  });

  it('denies users without schema:write', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.carol),
      body: { key: 'lead', schema_json: {} },
      idempotencyKey: 'carol-type-1',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('replays the stored response for a duplicate key and payload', async () => {
    const body = { key: 'deal', schema_json: {} };
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: 'dup-same-1',
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: 'dup-same-1',
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.id).toBe(first.json().data.id);
    expect(second.json().data.version).toBe(1);
  });

  it('rejects a duplicate key with a different payload', async () => {
    await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'deal', schema_json: {} },
      idempotencyKey: 'dup-diff-1',
    });
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'other', schema_json: {} },
      idempotencyKey: 'dup-diff-1',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('POST /v1/object-types/:id/publish', () => {
  it('publishes a draft type', async () => {
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'publish-me', schema_json: {} },
      idempotencyKey: 'pub-setup-1',
    });
    const typeId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/object-types/${typeId}/publish`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1 },
      idempotencyKey: 'pub-call-1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.status).toBe('published');
  });

  it('returns 409 on a stale expected_version', async () => {
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'stale-pub', schema_json: {} },
      idempotencyKey: 'pub-stale-0',
    });
    const typeId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/object-types/${typeId}/publish`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 42 },
      idempotencyKey: 'pub-stale-1',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('VERSION_CONFLICT');
  });

  it('returns 404 for an unknown type id', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/object-types/${randomUUID()}/publish`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1 },
      idempotencyKey: 'pub-404-1',
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('returns 400 for a malformed id', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types/not-a-uuid/publish',
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1 },
      idempotencyKey: 'pub-400-1',
    });
    expect(res.statusCode).toBe(400);
  });

  it('denies users without schema:write', async () => {
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'pub-cap', schema_json: {} },
      idempotencyKey: 'pub-cap-setup',
    });
    const typeId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/object-types/${typeId}/publish`,
      ...authed(ctx.tokens.carol),
      body: { expected_version: 1 },
      idempotencyKey: 'pub-cap-1',
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });
});

describe('POST /v1/objects', () => {
  it('creates an object against a published type', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A);
    const res = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, {
      name: 'Ada',
      score: 10,
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.data.type_id).toBe(typeId);
    expect(body.data.data).toEqual({ name: 'Ada', score: 10 });
    expect(body.data.version).toBe(1);
    expect(body.data.id).toBeTruthy();
  });

  it('rejects creation against a draft type', async () => {
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/object-types',
      ...authed(ctx.tokens.alice),
      body: { key: 'still-draft', schema_json: {} },
      idempotencyKey: 'draft-for-obj-1',
    });
    const typeId = created.json().data.id as string;
    const res = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    expect(res.statusCode).toBe(400);
  });

  it('returns 404 for an unknown type id', async () => {
    const res = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, randomUUID(), { name: 'x' });
    expect(res.statusCode).toBe(404);
  });

  it('rejects an invalid body', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'body-check');
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/objects',
      ...authed(ctx.tokens.alice),
      body: { type_id: typeId },
      idempotencyKey: 'obj-bad-1',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('denies users without object:create', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'cap-check');
    const res = await createObject(ctx.app, ctx.tokens.carol, TENANT_A, typeId, { name: 'x' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('replays a duplicate idempotency key and rejects a conflicting one', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'idem-obj');
    const body = { type_id: typeId, data: { name: 'Same' } };
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/objects',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: 'obj-idem-1',
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/objects',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: 'obj-idem-1',
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.id).toBe(first.json().data.id);

    const conflict = await call(ctx.app, {
      method: 'POST',
      path: '/v1/objects',
      ...authed(ctx.tokens.alice),
      body: { type_id: typeId, data: { name: 'Different' } },
      idempotencyKey: 'obj-idem-1',
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('GET /v1/objects', () => {
  it('lists objects for a type with pagination', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'paged');
    for (let i = 0; i < 3; i += 1) {
      const res = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: `n${i}` });
      expect(res.statusCode).toBe(200);
    }
    const first = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects?type_id=${typeId}&limit=2`,
      ...authed(ctx.tokens.alice),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.data).toHaveLength(2);
    expect(firstBody.meta.next_cursor).toBeTruthy();

    const second = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects?type_id=${typeId}&limit=2&cursor=${encodeURIComponent(firstBody.meta.next_cursor)}`,
      ...authed(ctx.tokens.alice),
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json();
    expect(secondBody.data).toHaveLength(1);
    expect(secondBody.meta.next_cursor).toBeNull();
    const ids = new Set([
      ...firstBody.data.map((r: { id: string }) => r.id),
      ...secondBody.data.map((r: { id: string }) => r.id),
    ]);
    expect(ids.size).toBe(3);
  });

  it('lists objects across types when type_id is omitted', async () => {
    const typeA = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'all-a');
    const typeB = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'all-b');
    await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeA, { name: 'one' });
    await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeB, { name: 'two' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/objects',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toHaveLength(2);
  });

  it('rejects an invalid limit', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'limit-check');
    for (const limit of ['0', '101', 'abc']) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: `/v1/objects?type_id=${typeId}&limit=${limit}`,
        ...authed(ctx.tokens.alice),
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('applies a JSON encoded filter AST', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'filter-ast');
    await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'Ada' });
    await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'Bob' });
    const filter = encodeURIComponent(
      JSON.stringify({
        op: 'and',
        clauses: [{ field: 'name', cmp: 'eq', value: 'Ada' }],
      }),
    );
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects?type_id=${typeId}&filter=${filter}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toHaveLength(1);
    expect(res.json().data[0].data.name).toBe('Ada');
  });

  it('rejects a malformed filter', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'filter-bad');
    for (const filter of [
      'not-json',
      encodeURIComponent(JSON.stringify({ op: 'xor', clauses: [] })),
      encodeURIComponent(
        JSON.stringify({ op: 'and', clauses: [{ field: 'Bad-Field', cmp: 'eq', value: 1 }] }),
      ),
      encodeURIComponent(JSON.stringify({ op: 'and', clauses: [{ field: 'name', cmp: 'eq' }] })),
    ]) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: `/v1/objects?type_id=${typeId}&filter=${filter}`,
        ...authed(ctx.tokens.alice),
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('denies users without object:read', async () => {
    ctx.resolver.add({
      issuer: TEST_ISSUER,
      subject: 'erin',
      workspaceId: TENANT_A,
      tenantId: TENANT_A,
      principalId: randomUUID(),
      capabilities: ['audit:read'],
    });
    const token = await ctx.auth.signToken({ sub: 'erin' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/objects',
      token,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('hides objects from other tenants', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'tenant-hide');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'hidden' });
    const objectId = created.json().data.id as string;

    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}`,
      token: ctx.tokens.bob,
      workspace: TENANT_B,
    });
    expect(res.statusCode).toBe(404);

    const bobType = await createPublishedType(ctx.app, ctx.tokens.bob, TENANT_B, 'tenant-hide');
    const bobList = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects?type_id=${bobType}`,
      token: ctx.tokens.bob,
      workspace: TENANT_B,
    });
    expect(bobList.json().data).toHaveLength(0);
  });
});

describe('GET /v1/objects/:id', () => {
  it('returns a single object', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'get-one');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'Solo' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(objectId);
    expect(res.json().data.data).toEqual({ name: 'Solo' });
  });

  it('returns 404 for an unknown id', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${randomUUID()}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });
});

describe('PATCH /v1/objects/:id', () => {
  it('applies a shallow merge patch and bumps the version', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'patch-me', {
      required: ['name'],
    });
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, {
      name: 'Before',
      keep: 1,
    });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1, patch: { name: 'After' } },
      idempotencyKey: 'patch-1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.version).toBe(2);
    expect(res.json().data.data).toEqual({ name: 'After', keep: 1 });
  });

  it('returns 409 on a stale expected_version', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'patch-stale');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 99, patch: { name: 'y' } },
      idempotencyKey: 'patch-stale-1',
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('VERSION_CONFLICT');
  });

  it('rejects a missing patch', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'patch-bad');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1 },
      idempotencyKey: 'patch-bad-1',
    });
    expect(res.statusCode).toBe(400);
  });

  it('denies users without object:update', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'patch-cap');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.carol),
      body: { expected_version: 1, patch: { name: 'y' } },
      idempotencyKey: 'patch-cap-1',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('DELETE /v1/objects/:id', () => {
  it('soft deletes an object', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'delete-me');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1 },
      idempotencyKey: 'delete-obj-1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.version).toBe(2);
    const get = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(get.statusCode).toBe(404);
  });

  it('returns 409 on a stale expected_version', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'delete-stale');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 7 },
      idempotencyKey: 'delete-stale-1',
    });
    expect(res.statusCode).toBe(409);
  });

  it('denies users without object:archive', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'delete-cap');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'x' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.carol),
      body: { expected_version: 1 },
      idempotencyKey: 'delete-cap-1',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('POST /v1/relations', () => {
  async function twoObjects() {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'rel-endpoint');
    const a = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'src' });
    const b = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'dst' });
    return {
      sourceId: a.json().data.id as string,
      targetId: b.json().data.id as string,
    };
  }

  it('creates a relation between two objects', async () => {
    const { sourceId, targetId } = await twoObjects();
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.alice),
      body: {
        relation_type_id: randomUUID(),
        source_id: sourceId,
        target_id: targetId,
      },
      idempotencyKey: 'rel-create-1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.source_id).toBe(sourceId);
    expect(res.json().data.target_id).toBe(targetId);
  });

  it('returns 404 when an endpoint object does not exist', async () => {
    const { sourceId } = await twoObjects();
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.alice),
      body: {
        relation_type_id: randomUUID(),
        source_id: sourceId,
        target_id: randomUUID(),
      },
      idempotencyKey: 'rel-404-1',
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects an invalid body', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.alice),
      body: { relation_type_id: 'nope', source_id: 'x', target_id: 'y' },
      idempotencyKey: 'rel-bad-1',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('denies users without relation:create', async () => {
    const { sourceId, targetId } = await twoObjects();
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.carol),
      body: {
        relation_type_id: randomUUID(),
        source_id: sourceId,
        target_id: targetId,
      },
      idempotencyKey: 'rel-cap-1',
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('DELETE /v1/relations/:id', () => {
  it('deletes a relation', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'rel-del');
    const a = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 's' });
    const b = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 't' });
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.alice),
      body: {
        relation_type_id: randomUUID(),
        source_id: a.json().data.id,
        target_id: b.json().data.id,
      },
      idempotencyKey: 'rel-del-setup',
    });
    const relationId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/relations/${relationId}`,
      ...authed(ctx.tokens.alice),
      idempotencyKey: 'rel-del-1',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(relationId);
    expect(res.json().data.source_id).toBe(a.json().data.id);
    expect(res.json().data.target_id).toBe(b.json().data.id);
  });

  it('returns 404 for an unknown relation', async () => {
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/relations/${randomUUID()}`,
      ...authed(ctx.tokens.alice),
      idempotencyKey: 'rel-del-404',
    });
    expect(res.statusCode).toBe(404);
  });

  it('replays a duplicate idempotency key instead of failing on the second delete', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'rel-idem');
    const a = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 's' });
    const b = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 't' });
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.alice),
      body: {
        relation_type_id: randomUUID(),
        source_id: a.json().data.id,
        target_id: b.json().data.id,
      },
      idempotencyKey: 'rel-idem-setup',
    });
    const relationId = created.json().data.id as string;
    const path = `/v1/relations/${relationId}`;
    const first = await call(ctx.app, {
      method: 'DELETE',
      path,
      ...authed(ctx.tokens.alice),
      idempotencyKey: 'rel-idem-del',
    });
    const second = await call(ctx.app, {
      method: 'DELETE',
      path,
      ...authed(ctx.tokens.alice),
      idempotencyKey: 'rel-idem-del',
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
  });
});

describe('GET /v1/audit', () => {
  it('lists audit events recorded by writes', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'audit-me');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'audited' });
    const objectId = created.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/audit?resource_id=${objectId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const events = res.json().data;
    expect(events.length).toBeGreaterThanOrEqual(1);
    const createEvent = events.find(
      (e: { capability: string; target_id: string }) =>
        e.capability === 'object:create' && e.target_id === objectId,
    );
    expect(createEvent).toBeTruthy();
    expect(createEvent.request_id).toBeTruthy();
  });

  it('filters audit events by resource_id', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'audit-filter');
    const a = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'one' });
    await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'two' });
    const objectId = a.json().data.id as string;
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/audit?resource_id=${objectId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    for (const event of res.json().data) {
      expect(event.target_id).toBe(objectId);
    }
  });

  it('denies users without audit:read', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/audit',
      token: ctx.tokens.dave,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('does not leak audit events across tenants', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'audit-tenant');
    await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'secret' });
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/audit',
      token: ctx.tokens.bob,
      workspace: TENANT_B,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toHaveLength(0);
  });

  it('paginates audit events with a cursor', async () => {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'audit-page');
    const created = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'paged' });
    const objectId = created.json().data.id as string;
    await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 1, patch: { name: 'paged-2' } },
      idempotencyKey: 'audit-page-patch',
    });
    await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/objects/${objectId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: 2 },
      idempotencyKey: 'audit-page-delete',
    });

    const first = await call(ctx.app, {
      method: 'GET',
      path: `/v1/audit?resource_id=${objectId}&limit=2`,
      ...authed(ctx.tokens.alice),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.data).toHaveLength(2);
    expect(firstBody.meta.next_cursor).toBeTruthy();

    const second = await call(ctx.app, {
      method: 'GET',
      path: `/v1/audit?resource_id=${objectId}&limit=2&cursor=${encodeURIComponent(firstBody.meta.next_cursor)}`,
      ...authed(ctx.tokens.alice),
    });
    expect(second.statusCode).toBe(200);
    const secondBody = second.json();
    expect(secondBody.data).toHaveLength(1);
    expect(secondBody.meta.next_cursor).toBeNull();
    const ids = new Set([
      ...firstBody.data.map((e: { id: string }) => e.id),
      ...secondBody.data.map((e: { id: string }) => e.id),
    ]);
    expect(ids.size).toBe(3);
  });
});

describe('GET /v1/objects/{id}/relations', () => {
  async function objectWithRelation() {
    const typeId = await createPublishedType(ctx.app, ctx.tokens.alice, TENANT_A, 'rel-list');
    const a = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'src' });
    const b = await createObject(ctx.app, ctx.tokens.alice, TENANT_A, typeId, { name: 'dst' });
    const sourceId = a.json().data.id as string;
    const targetId = b.json().data.id as string;
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/relations',
      ...authed(ctx.tokens.alice),
      body: {
        relation_type_id: randomUUID(),
        source_id: sourceId,
        target_id: targetId,
      },
      idempotencyKey: `rel-list-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(200);
    return { sourceId, targetId, relation: created.json().data as Record<string, unknown> };
  }

  it('lists relations where the object is source or target', async () => {
    const { sourceId, targetId, relation } = await objectWithRelation();
    for (const objectId of [sourceId, targetId]) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: `/v1/objects/${objectId}/relations`,
        ...authed(ctx.tokens.alice),
      });
      expect(res.statusCode).toBe(200);
      const data = res.json().data as Array<Record<string, unknown>>;
      expect(data).toHaveLength(1);
      expect(data[0]?.id).toBe(relation.id);
      expect(data[0]?.source_id).toBe(sourceId);
      expect(data[0]?.target_id).toBe(targetId);
      expect(res.json().meta.request_id).toBe(res.headers['x-request-id']);
    }
  });

  it('excludes relations whose other endpoint is archived', async () => {
    const { sourceId, targetId } = await objectWithRelation();
    const target = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${targetId}`,
      ...authed(ctx.tokens.alice),
    });
    const archived = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/objects/${targetId}`,
      ...authed(ctx.tokens.alice),
      body: { expected_version: target.json().data.version },
      idempotencyKey: `rel-list-arch-${randomUUID()}`,
    });
    expect(archived.statusCode).toBe(200);
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${sourceId}/relations`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data).toEqual([]);
  });

  it('returns 404 for an unknown object', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${randomUUID()}/relations`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('returns 404 for another tenant object', async () => {
    const { sourceId } = await objectWithRelation();
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${sourceId}/relations`,
      token: ctx.tokens.bob,
      workspace: TENANT_B,
    });
    expect(res.statusCode).toBe(404);
  });

  it('rejects a missing bearer token with 401', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${randomUUID()}/relations`,
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
  });

  it('denies users without object:read', async () => {
    const { sourceId } = await objectWithRelation();
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/objects/${sourceId}/relations`,
      ...authed(ctx.tokens.erin),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });
});

describe('response envelope and request id', () => {
  it('echoes a client supplied x-request-id', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/health',
      headers: { 'x-request-id': 'client-req-42' },
    });
    expect(res.headers['x-request-id']).toBe('client-req-42');
    expect(res.json().meta.request_id).toBe('client-req-42');
  });

  it('returns X-Request-ID on error responses', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/object-types',
    });
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.json().error.request_id).toBe(res.headers['x-request-id']);
  });

  it('returns an envelope for unknown routes', async () => {
    const res = await call(ctx.app, { method: 'GET', path: '/v1/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });
});
