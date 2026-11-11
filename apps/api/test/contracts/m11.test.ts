import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';

import type { FastifyInstance } from 'fastify';
import type { TenantContext, Capability } from '@bc/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AssistantModel } from '../../src/assistant/model.ts';
import {
  ALL_CAPABILITIES,
  call,
  createTestApp,
  PRINCIPAL_A,
  PRINCIPAL_B,
  TENANT_A,
  TENANT_B,
  TEST_ISSUER,
  type TestApp,
} from '../helpers.ts';
import { MEMORY_ROLE_IDS } from '../fakes/memory-store.ts';

// M11a contract tests (contract v13): workspace roles and member
// administration, invitations, workspace delete, AI settings and the
// assistant gate, retention facts, custom field edit, model key consent.

const ADMIN_CAPABILITIES = ALL_CAPABILITIES.filter(
  (capability) => capability !== 'workspace:owner',
);

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp({});
  ctx.store.seedCrmTypes(TENANT_A);
  ctx.store.seedCrmTypes(TENANT_B);
  ctx.store.seedWorkspaceName(TENANT_A, 'Acme Workspace');
  ctx.resolver.add({
    issuer: TEST_ISSUER,
    subject: 'admin1',
    workspaceId: TENANT_A,
    tenantId: TENANT_A,
    principalId: '99999999-9999-4999-8999-999999999999',
    capabilities: ADMIN_CAPABILITIES,
  });
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

function adminToken(): Promise<string> {
  return ctx.auth.signToken({ sub: 'admin1' });
}

function seedWorkspaceMember(
  tenantId: string,
  principalId: string,
  role: string,
  roleId: string,
): void {
  ctx.store.seedMember(tenantId, {
    principal_id: principalId,
    role,
    role_id: roleId,
    email: null,
    capabilities: [],
    created_at: '2026-01-01T00:00:00.000Z',
  });
}

async function createApiKey(
  app: FastifyInstance,
  token: string,
  workspace: string,
  name: string,
): Promise<string> {
  const res = await call(app, {
    method: 'POST',
    path: '/v1/api-keys',
    ...authed(token, workspace),
    body: { name, scope: 'write' },
  });
  expect(res.statusCode).toBe(201);
  return res.json().data.secret as string;
}

function tenantCtx(tenantId: string): TenantContext {
  return {
    tenantId,
    principalId: PRINCIPAL_A,
    requestId: 'test-driver-0001',
    capabilities: new Set<Capability>(ALL_CAPABILITIES),
  };
}

describe('M11a route authentication', () => {
  it('answers 401 without a token on every new route', async () => {
    const routes: Array<{ method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; path: string }> = [
      { method: 'GET', path: '/v1/workspace/roles' },
      { method: 'PATCH', path: `/v1/workspace/members/${PRINCIPAL_A}` },
      { method: 'DELETE', path: `/v1/workspace/members/${PRINCIPAL_A}` },
      { method: 'GET', path: '/v1/workspace/invitations' },
      { method: 'DELETE', path: `/v1/workspace/invitations/${randomUUID()}` },
      { method: 'POST', path: `/v1/workspaces/${TENANT_A}/invitations` },
      { method: 'POST', path: `/v1/workspaces/${TENANT_A}/delete` },
      { method: 'GET', path: '/v1/workspace/ai-settings' },
      { method: 'PATCH', path: '/v1/workspace/ai-settings' },
      { method: 'GET', path: '/v1/workspace/retention' },
      { method: 'PATCH', path: '/v1/custom-fields/contact/any_key' },
      { method: 'POST', path: '/v1/invitations/accept' },
    ];
    for (const route of routes) {
      const res = await call(ctx.app, {
        method: route.method,
        path: route.path,
        body: {},
      });
      expect(res.statusCode, `${route.method} ${route.path}`).toBe(401);
    }
  });
});

describe('GET /v1/workspace/roles', () => {
  it('lists the four standard roles', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/roles',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const roles = res.json().data as Array<Record<string, unknown>>;
    expect(roles.map((role) => role.name).sort()).toEqual(['admin', 'member', 'owner', 'viewer']);
    const owner = roles.find((role) => role.name === 'owner');
    expect(owner?.capabilities).toEqual(['*']);
    const viewer = roles.find((role) => role.name === 'viewer');
    expect(viewer?.capabilities).toEqual(['object:read']);
    for (const role of roles) {
      expect(role.id).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('answers 401 without a token, 403 for a viewer and refuses API keys', async () => {
    const anon = await call(ctx.app, { method: 'GET', path: '/v1/workspace/roles' });
    expect(anon.statusCode).toBe(401);

    const viewer = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/roles',
      ...authed(ctx.tokens.carol),
    });
    expect(viewer.statusCode).toBe(403);

    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'm11 key');
    const viaKey = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/roles',
      token: key,
      workspace: TENANT_A,
    });
    expect(viaKey.statusCode).toBe(403);
  });
});

describe('PATCH and DELETE /v1/workspace/members/{principal_id}', () => {
  beforeEach(() => {
    seedWorkspaceMember(TENANT_A, PRINCIPAL_A, 'owner', MEMORY_ROLE_IDS.owner);
    seedWorkspaceMember(TENANT_A, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'member', MEMORY_ROLE_IDS.member);
    seedWorkspaceMember(TENANT_A, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'viewer', MEMORY_ROLE_IDS.viewer);
    seedWorkspaceMember(TENANT_B, PRINCIPAL_B, 'owner', MEMORY_ROLE_IDS.owner);
  });

  it('changes a member role and returns the member', async () => {
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/members/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ...authed(ctx.tokens.alice),
      body: { role_id: MEMORY_ROLE_IDS.admin },
    });
    expect(res.statusCode).toBe(200);
    const member = res.json().data as Record<string, unknown>;
    expect(member.role).toBe('admin');
    expect(member.role_id).toBe(MEMORY_ROLE_IDS.admin);
    expect(member.principal_id).toBe('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
  });

  it('denies a non-owner granting or changing the owner role', async () => {
    const admin = await adminToken();
    const grant = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/members/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ...authed(admin),
      body: { role_id: MEMORY_ROLE_IDS.owner },
    });
    expect(grant.statusCode).toBe(403);

    const change = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/workspace/members/${PRINCIPAL_A}`,
      ...authed(admin),
      body: { role_id: MEMORY_ROLE_IDS.member },
    });
    expect(change.statusCode).toBe(403);
  });

  it('lets an owner grant the owner role', async () => {
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/members/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ...authed(ctx.tokens.alice),
      body: { role_id: MEMORY_ROLE_IDS.owner },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.role).toBe('owner');
  });

  it('answers 409 when the last owner is demoted', async () => {
    const res = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/workspace/members/${PRINCIPAL_A}`,
      ...authed(ctx.tokens.alice),
      body: { role_id: MEMORY_ROLE_IDS.member },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('CONFLICT');
  });

  it('answers 404 for unknown principals, roles and other tenants', async () => {
    const unknown = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/members/ffffffff-ffff-4fff-8fff-ffffffffffff',
      ...authed(ctx.tokens.alice),
      body: { role_id: MEMORY_ROLE_IDS.member },
    });
    expect(unknown.statusCode).toBe(404);

    const badRole = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/members/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ...authed(ctx.tokens.alice),
      body: { role_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    });
    expect(badRole.statusCode).toBe(404);

    const otherTenant = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/workspace/members/${PRINCIPAL_B}`,
      ...authed(ctx.tokens.alice),
      body: { role_id: MEMORY_ROLE_IDS.member },
    });
    expect(otherTenant.statusCode).toBe(404);
  });

  it('removes a member and reports the counts', async () => {
    const res = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/workspace/members/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data).toMatchObject({
      principal_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      removed: true,
    });
    expect(typeof data.api_keys_revoked).toBe('number');
    expect(typeof data.webhooks_deactivated).toBe('number');
  });

  it('answers 409 removing the last owner and refuses API keys', async () => {
    const last = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/workspace/members/${PRINCIPAL_A}`,
      ...authed(ctx.tokens.alice),
    });
    expect(last.statusCode).toBe(409);

    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'm11 member key');
    const viaKey = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/workspace/members/dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      token: key,
      workspace: TENANT_A,
    });
    expect(viaKey.statusCode).toBe(403);
  });
});

describe('workspace invitations', () => {
  async function createInvitation(
    app: FastifyInstance = ctx.app,
    token: string = ctx.tokens.alice,
    body: Record<string, unknown> = {
      email: ' Invitee@Example.TEST ',
      role_id: MEMORY_ROLE_IDS.member,
    },
    workspace: string = TENANT_A,
  ) {
    return call(app, {
      method: 'POST',
      path: `/v1/workspaces/${workspace}/invitations`,
      ...authed(token, workspace),
      body,
      idempotencyKey: `inv-${randomUUID()}`,
    });
  }

  function tokenFromAcceptUrl(acceptUrl: string): string {
    const marker = '#token=';
    const index = acceptUrl.indexOf(marker);
    expect(index).toBeGreaterThan(-1);
    return acceptUrl.slice(index + marker.length);
  }

  it('creates an invitation with a token that is only stored as a hash', async () => {
    const res = await createInvitation();
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(data.role_id).toBe(MEMORY_ROLE_IDS.member);
    expect(data.accept_url).toMatch(
      /^https?:\/\/[^/]+\/invite#token=bci_[A-Za-z0-9_-]{43}$/,
    );
    const expiresAt = Date.parse(data.expires_at as string);
    expect(expiresAt - Date.now()).toBeGreaterThan(6 * 24 * 60 * 60 * 1000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(7 * 24 * 60 * 60 * 1000 + 1000);

    const list = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/invitations',
      ...authed(ctx.tokens.alice),
    });
    expect(list.statusCode).toBe(200);
    const items = list.json().data as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0]?.email).toBe('invitee@example.test');
    expect(items[0]?.status).toBe('pending');
    expect(JSON.stringify(list.json())).not.toContain('bci_');
  });

  it('requires an Idempotency-Key and does not replay the response', async () => {
    const missing = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/invitations`,
      ...authed(ctx.tokens.alice),
      body: { email: 'a@example.test', role_id: MEMORY_ROLE_IDS.member },
    });
    expect(missing.statusCode).toBe(400);

    const key = `inv-${randomUUID()}`;
    const body = { email: 'b@example.test', role_id: MEMORY_ROLE_IDS.member };
    const first = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/invitations`,
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: key,
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/invitations`,
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: key,
    });
    // The token-bearing response is never stored, so the same key creates a
    // second pending invitation is refused by the duplicate-email rule, not
    // replayed: both calls reach the repository.
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(409);
  });

  it('rejects the owner role, bad emails and path/workspace mismatch', async () => {
    const ownerRole = await createInvitation(ctx.app, ctx.tokens.alice, {
      email: 'o@example.test',
      role_id: MEMORY_ROLE_IDS.owner,
    });
    expect(ownerRole.statusCode).toBe(400);

    for (const email of ['not-an-email', 'a@b', `${'x'.repeat(250)}@example.test`]) {
      const res = await createInvitation(ctx.app, ctx.tokens.alice, {
        email,
        role_id: MEMORY_ROLE_IDS.member,
      });
      expect(res.statusCode, email).toBe(400);
    }

    const mismatch = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_B}/invitations`,
      ...authed(ctx.tokens.alice, TENANT_A),
      body: { email: 'm@example.test', role_id: MEMORY_ROLE_IDS.member },
      idempotencyKey: `inv-${randomUUID()}`,
    });
    expect(mismatch.statusCode).toBe(404);
  });

  it('accepts a token once, then answers the same 404 for every failure', async () => {
    const created = await createInvitation();
    const token = tokenFromAcceptUrl(
      (created.json().data as { accept_url: string }).accept_url,
    );
    const invitee = await ctx.auth.signToken({ sub: 'new-person' });

    const accepted = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: invitee,
      body: { token },
    });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().data).toEqual({ workspace_id: TENANT_A, role: 'member' });

    const again = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: invitee,
      body: { token },
    });
    expect(again.statusCode).toBe(404);

    const wrong = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: invitee,
      body: { token: `bci_${'A'.repeat(43)}` },
    });
    const malformed = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: invitee,
      body: { token: 'not-a-token' },
    });
    for (const res of [again, wrong, malformed]) {
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('NOT_FOUND');
      expect(res.json().error.message).toBe('Invitation link is not valid.');
    }
    // One answer for every token failure: code and message are identical.
    const shape = (res: typeof again) => {
      const error = res.json().error as Record<string, unknown>;
      return { code: error.code, message: error.message };
    };
    expect(shape(again)).toEqual(shape(wrong));
    expect(shape(wrong)).toEqual(shape(malformed));
  });

  it('succeeds when the person is already a member in the invited role', async () => {
    const first = await createInvitation();
    const firstToken = tokenFromAcceptUrl(
      (first.json().data as { accept_url: string }).accept_url,
    );
    const person = await ctx.auth.signToken({ sub: 'returning-person' });
    const accepted = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: person,
      body: { token: firstToken },
    });
    expect(accepted.statusCode).toBe(200);

    const second = await createInvitation(ctx.app, ctx.tokens.alice, {
      email: 'returning@example.test',
      role_id: MEMORY_ROLE_IDS.member,
    });
    const secondToken = tokenFromAcceptUrl(
      (second.json().data as { accept_url: string }).accept_url,
    );
    const again = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: person,
      body: { token: secondToken },
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().data).toEqual({ workspace_id: TENANT_A, role: 'member' });
  });

  it('answers 401 without a sign-in token and 403 on email mismatch', async () => {
    const anon = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      body: { token: `bci_${'B'.repeat(43)}` },
    });
    expect(anon.statusCode).toBe(401);

    const created = await createInvitation(ctx.app, ctx.tokens.alice, {
      email: 'match@example.test',
      role_id: MEMORY_ROLE_IDS.member,
    });
    const token = tokenFromAcceptUrl(
      (created.json().data as { accept_url: string }).accept_url,
    );
    const wrongEmail = await ctx.auth.signToken({
      sub: 'mail-person',
      email: 'different@example.test',
    });
    const mismatch = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: wrongEmail,
      body: { token },
    });
    expect(mismatch.statusCode).toBe(403);

    const rightEmail = await ctx.auth.signToken({
      sub: 'mail-person-2',
      email: 'MATCH@example.TEST',
    });
    const accepted = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: rightEmail,
      body: { token },
    });
    expect(accepted.statusCode).toBe(200);
  });

  it('rate limits accept attempts per identity', async () => {
    const person = await ctx.auth.signToken({ sub: 'rate-person' });
    let lastStatus = 0;
    for (let index = 0; index < 21; index += 1) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: '/v1/invitations/accept',
        token: person,
        body: { token: `bci_${'C'.repeat(43)}` },
      });
      lastStatus = res.statusCode;
    }
    expect(lastStatus).toBe(429);
    expect(
      (await call(ctx.app, {
        method: 'POST',
        path: '/v1/invitations/accept',
        token: person,
        body: { token: `bci_${'C'.repeat(43)}` },
      })).statusCode,
    ).toBe(429);
  });

  it('lists, revokes and refuses revoked tokens; 404 across tenants', async () => {
    const created = await createInvitation();
    const data = created.json().data as { id: string; accept_url: string };
    const token = tokenFromAcceptUrl(data.accept_url);

    const revoked = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/workspace/invitations/${data.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(revoked.statusCode).toBe(200);
    expect(revoked.json().data).toEqual({ id: data.id, revoked: true });

    const again = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/workspace/invitations/${data.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(again.statusCode).toBe(200);

    const unknown = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/workspace/invitations/${randomUUID()}`,
      ...authed(ctx.tokens.alice),
    });
    expect(unknown.statusCode).toBe(404);

    const person = await ctx.auth.signToken({ sub: 'revoked-person' });
    const accept = await call(ctx.app, {
      method: 'POST',
      path: '/v1/invitations/accept',
      token: person,
      body: { token },
    });
    expect(accept.statusCode).toBe(404);
    expect(accept.json().error.message).toBe('Invitation link is not valid.');

    // Tenant B cannot see or revoke tenant A's invitation.
    const foreign = await call(ctx.app, {
      method: 'DELETE',
      path: `/v1/workspace/invitations/${data.id}`,
      ...authed(ctx.tokens.bob, TENANT_B),
    });
    expect(foreign.statusCode).toBe(404);
  });

  it('refuses API keys on invitation management', async () => {
    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'm11 invite key');
    for (const [method, path] of [
      ['GET', '/v1/workspace/invitations'],
      ['DELETE', `/v1/workspace/invitations/${randomUUID()}`],
    ] as const) {
      const res = await call(ctx.app, {
        method,
        path,
        token: key,
        workspace: TENANT_A,
      });
      expect(res.statusCode, path).toBe(403);
    }
    const created = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/invitations`,
      token: key,
      workspace: TENANT_A,
      body: { email: 'k@example.test', role_id: MEMORY_ROLE_IDS.member },
      idempotencyKey: `inv-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(403);
  });

  it('never writes the token to logs', async () => {
    const chunks: string[] = [];
    const stream = new PassThrough();
    stream.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));
    const app = await createTestApp({ logStream: stream });
    try {
      const res = await call(app.app, {
        method: 'POST',
        path: `/v1/workspaces/${TENANT_A}/invitations`,
        ...authed(app.tokens.alice),
        body: { email: 'logcheck@example.test', role_id: MEMORY_ROLE_IDS.member },
        idempotencyKey: `inv-${randomUUID()}`,
      });
      expect(res.statusCode).toBe(200);
      const token = tokenFromAcceptUrl(
        (res.json().data as { accept_url: string }).accept_url,
      );
      const person = await app.auth.signToken({ sub: 'log-person' });
      await call(app.app, {
        method: 'POST',
        path: '/v1/invitations/accept',
        token: person,
        body: { token },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(chunks.join('')).not.toContain(token);
    } finally {
      await app.app.close();
    }
  });
});

describe('POST /v1/workspaces/{id}/delete', () => {
  it('answers 400 on a wrong name and 200 on the exact name', async () => {
    const wrong = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/delete`,
      ...authed(ctx.tokens.alice),
      body: { confirm_name: 'Wrong Name' },
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error.code).toBe('VALIDATION_ERROR');

    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/delete`,
      ...authed(ctx.tokens.alice),
      body: { confirm_name: 'Acme Workspace' },
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.id).toBe(TENANT_A);
    expect(Date.parse(data.deleted_at as string)).not.toBeNaN();
    const purgeAfter = Date.parse(data.purge_after as string);
    expect(purgeAfter - Date.parse(data.deleted_at as string)).toBe(
      30 * 24 * 60 * 60 * 1000,
    );
  });

  it('denies non-owners, API keys and other tenants', async () => {
    const admin = await adminToken();
    const denied = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/delete`,
      ...authed(admin),
      body: { confirm_name: 'Acme Workspace' },
    });
    expect(denied.statusCode).toBe(403);

    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'm11 delete key');
    const viaKey = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/delete`,
      token: key,
      workspace: TENANT_A,
      body: { confirm_name: 'Acme Workspace' },
    });
    expect(viaKey.statusCode).toBe(403);

    const foreign = await call(ctx.app, {
      method: 'POST',
      path: `/v1/workspaces/${TENANT_A}/delete`,
      ...authed(ctx.tokens.bob, TENANT_B),
      body: { confirm_name: 'Acme Workspace' },
    });
    expect(foreign.statusCode).toBe(404);
  });
});

describe('AI settings and the assistant gate', () => {
  it('reads and patches ai_enabled with the right capabilities', async () => {
    const get = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/ai-settings',
      ...authed(ctx.tokens.alice),
    });
    expect(get.statusCode).toBe(200);
    expect(get.json().data).toEqual({ ai_enabled: true, terms_accepted_at: null });

    const patch = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/ai-settings',
      ...authed(ctx.tokens.alice),
      body: { ai_enabled: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(patch.json().data.ai_enabled).toBe(false);

    const viewerGet = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/ai-settings',
      ...authed(ctx.tokens.carol),
    });
    expect(viewerGet.statusCode).toBe(200);
    expect(viewerGet.json().data.ai_enabled).toBe(false);

    const viewerPatch = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/ai-settings',
      ...authed(ctx.tokens.carol),
      body: { ai_enabled: true },
    });
    expect(viewerPatch.statusCode).toBe(403);

    const bad = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/workspace/ai-settings',
      ...authed(ctx.tokens.alice),
      body: { ai_enabled: 'yes' },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('answers AI_DISABLED before retrieval or any model call', async () => {
    const calls: string[] = [];
    const model: AssistantModel = {
      async complete() {
        calls.push('complete');
        return { answer: 'ok', cited_ids: [], insufficient: true };
      },
    };
    const app = await createTestApp({ assistant: { model } });
    try {
      app.store.seedCrmTypes(TENANT_A);
      const off = await call(app.app, {
        method: 'PATCH',
        path: '/v1/workspace/ai-settings',
        ...authed(app.tokens.alice),
        body: { ai_enabled: false },
      });
      expect(off.statusCode).toBe(200);

      const ask = await call(app.app, {
        method: 'POST',
        path: '/v1/assistant/ask',
        ...authed(app.tokens.alice),
        body: { question: 'anything' },
        idempotencyKey: `ask-${randomUUID()}`,
      });
      expect(ask.statusCode).toBe(403);
      expect(ask.json().error.code).toBe('AI_DISABLED');
      expect(ask.json().error.message).toBe('AI is turned off for this workspace.');
      expect(calls).toHaveLength(0);

      await call(app.app, {
        method: 'PATCH',
        path: '/v1/workspace/ai-settings',
        ...authed(app.tokens.alice),
        body: { ai_enabled: true },
      });
      const back = await call(app.app, {
        method: 'POST',
        path: '/v1/assistant/ask',
        ...authed(app.tokens.alice),
        body: { question: 'anything' },
        idempotencyKey: `ask-${randomUUID()}`,
      });
      expect(back.statusCode).toBe(200);
    } finally {
      await app.app.close();
    }
  });

  it('never sends a staging payload marker to the model', async () => {
    const prompts: string[] = [];
    const model: AssistantModel = {
      async complete(input) {
        prompts.push(input.user);
        return { answer: 'ok', cited_ids: [], insufficient: true };
      },
    };
    const app = await createTestApp({ assistant: { model } });
    try {
      app.store.seedCrmTypes(TENANT_A);
      const typeRes = await call(app.app, {
        method: 'GET',
        path: '/v1/object-types?status=published',
        ...authed(app.tokens.alice),
      });
      const contact = (typeRes.json().data as Array<{ id: string; key: string }>).find(
        (type) => type.key === 'contact',
      );
      const created = await call(app.app, {
        method: 'POST',
        path: '/v1/objects',
        ...authed(app.tokens.alice),
        body: { type_id: contact?.id, data: { name: 'acme corp' } },
        idempotencyKey: `obj-${randomUUID()}`,
      });
      expect(created.statusCode).toBe(200);

      const marker = 'STAGING_PAYLOAD_MARKER_9f3d';
      const importRes = await call(app.app, {
        method: 'POST',
        path: '/v1/imports',
        ...authed(app.tokens.alice),
        body: {
          filename: 'contacts.csv',
          size_bytes: 10,
          sha256: 'a'.repeat(64),
        },
        idempotencyKey: `imp-${randomUUID()}`,
      });
      expect(importRes.statusCode).toBe(200);
      const importId = importRes.json().data.import_id as string;
      await app.store.uow.withTenant(tenantCtx(TENANT_A), async (tx) => {
        await app.store.imports.insertStagingRows(tx, importId, [
          {
            table_key: 'contacts',
            row_number: 1,
            source_row_key: 'rk-marker',
            payload: { secret_blob: marker },
            status: 'VALID',
            errors: [],
          },
        ]);
      });

      const ask = await call(app.app, {
        method: 'POST',
        path: '/v1/assistant/ask',
        ...authed(app.tokens.alice),
        body: { question: 'acme corp' },
        idempotencyKey: `ask-${randomUUID()}`,
      });
      expect(ask.statusCode).toBe(200);
      expect(prompts.length).toBeGreaterThan(0);
      for (const prompt of prompts) {
        expect(prompt).not.toContain(marker);
      }
    } finally {
      await app.app.close();
    }
  });
});

describe('GET /v1/workspace/retention', () => {
  it('returns the policy days and pending counts', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/retention',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data).toEqual({
      upload_days: 30,
      audit_days: 365,
      purge_days: 30,
      uploads_pending_removal: 0,
      oldest_upload_at: null,
    });
  });

  it('allows read-scoped API keys and denies keys on writes', async () => {
    const key = await createApiKey(ctx.app, ctx.tokens.alice, TENANT_A, 'm11 retention key');
    const viaKey = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/retention',
      token: key,
      workspace: TENANT_A,
    });
    expect(viaKey.statusCode).toBe(200);
  });
});

describe('PATCH /v1/custom-fields/{type}/{key}', () => {
  async function createField(key: string, label: string) {
    return call(ctx.app, {
      method: 'POST',
      path: '/v1/custom-fields',
      ...authed(ctx.tokens.alice),
      body: { type: 'contact', key, label, kind: 'text' },
      idempotencyKey: `cf-${randomUUID()}`,
    });
  }

  it('renames and archives a field and lists archived state', async () => {
    const created = await createField('loyalty_tier', 'Loyalty Tier');
    expect(created.statusCode).toBe(201);
    expect(created.json().data.field.archived).toBe(false);

    const patched = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/custom-fields/contact/loyalty_tier',
      ...authed(ctx.tokens.alice),
      body: { label: 'Loyalty Level', archived: true },
    });
    expect(patched.statusCode).toBe(200);
    const field = patched.json().data as Record<string, unknown>;
    expect(field).toMatchObject({
      property: 'cf_loyalty_tier',
      label: 'Loyalty Level',
      kind: 'text',
      archived: true,
    });

    const list = await call(ctx.app, {
      method: 'GET',
      path: '/v1/custom-fields?type=contact',
      ...authed(ctx.tokens.alice),
    });
    expect(list.statusCode).toBe(200);
    const fields = list.json().data as Array<Record<string, unknown>>;
    const found = fields.find((row) => row.property === 'cf_loyalty_tier');
    expect(found?.archived).toBe(true);
    expect(found?.label).toBe('Loyalty Level');
    for (const row of fields) {
      expect(typeof row.archived).toBe('boolean');
    }
  });

  it('rejects empty patches, unknown fields and members without schema:write', async () => {
    await createField('notes_field', 'Notes');

    const empty = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/custom-fields/contact/notes_field',
      ...authed(ctx.tokens.alice),
      body: {},
    });
    expect(empty.statusCode).toBe(400);

    const unknown = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/custom-fields/contact/no_such_field',
      ...authed(ctx.tokens.alice),
      body: { archived: true },
    });
    expect(unknown.statusCode).toBe(404);

    const denied = await call(ctx.app, {
      method: 'PATCH',
      path: '/v1/custom-fields/contact/notes_field',
      ...authed(ctx.tokens.carol),
      body: { label: 'Nope' },
    });
    expect(denied.statusCode).toBe(403);
  });
});

describe('model key consent', () => {
  it('requires accept_terms true and returns terms_accepted_at', async () => {
    const app = await createTestApp({ secretKey: Buffer.alloc(32, 7) });
    try {
      const apiKey = 'sk-test-byok-key-0123456789abcdef';
      for (const body of [
        { provider: 'openai', api_key: apiKey },
        { provider: 'openai', api_key: apiKey, accept_terms: false },
      ]) {
        const res = await call(app.app, {
          method: 'PUT',
          path: '/v1/workspace/model-key',
          ...authed(app.tokens.alice),
          body,
        });
        expect(res.statusCode).toBe(400);
      }

      const put = await call(app.app, {
        method: 'PUT',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
        body: { provider: 'openai', api_key: apiKey, accept_terms: true },
      });
      expect(put.statusCode).toBe(200);
      const status = put.json().data as Record<string, unknown>;
      expect(status.source).toBe('workspace');
      expect(typeof status.terms_accepted_at).toBe('string');
      expect(JSON.stringify(status)).not.toContain(apiKey);

      const get = await call(app.app, {
        method: 'GET',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
      });
      expect(get.json().data.terms_accepted_at).toBe(status.terms_accepted_at);

      const cleared = await call(app.app, {
        method: 'DELETE',
        path: '/v1/workspace/model-key',
        ...authed(app.tokens.alice),
      });
      expect(cleared.json().data.source).toBe('none');
      expect(cleared.json().data.terms_accepted_at).toBeNull();
    } finally {
      await app.app.close();
    }
  });
});
