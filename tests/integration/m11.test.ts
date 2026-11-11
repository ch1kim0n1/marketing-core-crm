import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { WORKSPACE_HEADER } from '../../apps/api/src/tenancy.ts';
import type { ArtifactStore, RetentionJobStore } from '../../packages/contracts/src/index.ts';
import { createRetentionJobStore } from '../../packages/db/src/index.ts';
import { adminDatabaseUrl } from './harness/config.ts';
import { loadFixture } from './harness/fixtures.ts';
import {
  createImportHarness,
  fixtureFile,
  importToComplete,
  startImport,
  type ImportHarness,
  type ImportSession,
} from './harness/imports.ts';
import { field, ir } from './imports/irs.ts';

// M11a end to end on real Postgres: standard roles, invitations by link,
// member role changes and removal, workspace delete and purge_tenant, the
// retention job and the AI settings switch. The harness uses the
// directory-backed tenant resolver so membership changes are visible to the
// API exactly like production.

const SECRET_KEY = randomBytes(32).toString('base64');
const MODEL_API_KEY = `sk-qa11-${'b'.repeat(30)}wxyz`;
const WEB_PUBLIC_URL = 'https://app.qa11.test';

let h: ImportHarness;
let team: ImportSession;
let keep: ImportSession;
let del: ImportSession;
let ret: ImportSession;
let cap: ImportSession;
let ai: ImportSession;
let logText = '';

const logSink = new Writable({
  write(chunk, _encoding, callback) {
    logText += chunk.toString('utf8');
    callback();
  },
});

beforeAll(async () => {
  h = await createImportHarness({
    slugs: ['m11-team', 'm11-keep', 'm11-del', 'm11-ret', 'm11-cap', 'm11-ai'],
    directoryResolver: true,
    secretKey: SECRET_KEY,
    logStream: logSink,
    webPublicUrl: WEB_PUBLIC_URL,
  });
  team = h.session('m11-team');
  keep = h.session('m11-keep');
  del = h.session('m11-del');
  ret = h.session('m11-ret');
  cap = h.session('m11-cap');
  ai = h.session('m11-ai');
});

afterAll(async () => {
  await h.close();
});

// ---------------------------------------------------------------- helpers

function dataOf<T>(res: { json(): unknown }): T {
  return (res.json() as { data: T }).data;
}

function errorParts(res: { json(): unknown }): { code: string; message: string } {
  const error = (res.json() as { error: { code: string; message: string } }).error;
  return { code: error.code, message: error.message };
}

type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'DELETE';

// Calls outside the tenant preHandler shape: bearer token only, optional
// X-Workspace-ID. Used for /v1/workspaces and /v1/invitations/accept.
function callIdentity(
  token: string | null,
  method: HttpMethod,
  path: string,
  options: {
    workspaceId?: string;
    body?: unknown;
    idemKey?: string;
  } = {},
) {
  const headers: Record<string, string> = {};
  if (token !== null) headers.authorization = `Bearer ${token}`;
  if (options.workspaceId !== undefined) headers[WORKSPACE_HEADER] = options.workspaceId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.idemKey !== undefined) headers['idempotency-key'] = options.idemKey;
  return h.app.inject({
    method,
    url: path,
    headers,
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
}

// API key calls with a bck_ token, matching contract m10 section 5.
function callKey(
  token: string,
  method: HttpMethod,
  path: string,
  options: { workspaceId?: string; body?: unknown; idemKey?: string } = {},
) {
  return callIdentity(token, method, path, options);
}

interface RoleData {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly string[];
}

interface MemberData {
  readonly principal_id: string;
  readonly role: string;
  readonly role_id: string;
  readonly email: string | null;
  readonly capabilities: readonly string[];
}

interface InvitationData {
  readonly id: string;
  readonly email: string;
  readonly role_id: string;
  readonly role: string;
  readonly status: string;
  readonly created_by: string;
  readonly created_at: string;
  readonly expires_at: string;
}

interface CreatedInvitation {
  readonly id: string;
  readonly expires_at: string;
  readonly role_id: string;
  readonly accept_url: string;
}

async function rolesOf(s: ImportSession): Promise<RoleData[]> {
  const res = await h.call(s, 'GET', '/v1/workspace/roles');
  expect(res.statusCode).toBe(200);
  return dataOf<RoleData[]>(res);
}

function roleIdOf(roles: readonly RoleData[], name: string): string {
  const role = roles.find((entry) => entry.name === name);
  if (role === undefined) throw new Error(`role ${name} missing`);
  return role.id;
}

async function membersOf(s: ImportSession): Promise<MemberData[]> {
  const res = await h.call(s, 'GET', '/v1/workspace/members');
  expect(res.statusCode).toBe(200);
  return dataOf<MemberData[]>(res);
}

async function createInvitation(
  s: ImportSession,
  email: string,
  roleId: string,
): Promise<CreatedInvitation> {
  const res = await h.call(s, 'POST', `/v1/workspaces/${s.tenant.tenantId}/invitations`, {
    body: { email, role_id: roleId },
    idemKey: `inv-${randomUUID()}`,
  });
  expect(res.statusCode).toBe(200);
  return dataOf<CreatedInvitation>(res);
}

function tokenFromAcceptUrl(acceptUrl: string): string {
  const match = /#token=(bci_[A-Za-z0-9_-]{43})$/.exec(acceptUrl);
  if (match === null) throw new Error(`accept_url has no invitation token: ${acceptUrl}`);
  return match[1] as string;
}

async function importF01Contacts(s: ImportSession) {
  const fixture = await loadFixture('f01');
  return importToComplete(h, s, fixtureFile(fixture, 'f01_contacts.csv'), (artifactId) =>
    ir({
      artifactId,
      table: 'f01_contacts',
      targetType: 'contact',
      key: ['email'],
      fields: [
        field('Full Name', 'name'),
        field('Email', 'email', 'trim_lower'),
        field('Stage', 'lifecycle_stage'),
      ],
    }),
  );
}

// ---------------------------------------------------------------- roles

describe('m11 standard roles', () => {
  it('lists the four seeded roles with contract capabilities', async () => {
    const roles = await rolesOf(team);
    expect(roles.map((role) => role.name).sort()).toEqual([
      'admin',
      'member',
      'owner',
      'viewer',
    ]);
    const byName = new Map(roles.map((role) => [role.name, role]));

    expect(byName.get('owner')?.capabilities).toEqual(['*']);

    const admin = byName.get('admin');
    expect(admin?.capabilities).toContain('workspace:admin');
    expect(admin?.capabilities).not.toContain('workspace:owner');
    expect(admin?.capabilities).toContain('object:read');
    expect(admin?.capabilities).toContain('audit:read');

    const member = byName.get('member');
    expect(member?.capabilities).toEqual(
      expect.arrayContaining(['object:read', 'object:create', 'object:update', 'import:create', 'agent:plan']),
    );
    expect(member?.capabilities).not.toContain('audit:read');
    expect(member?.capabilities).not.toContain('workspace:admin');
    expect(member?.capabilities).not.toContain('workspace:owner');

    expect(byName.get('viewer')?.capabilities).toEqual(['object:read']);
  });

  it('shows the seeded owner as the only member', async () => {
    const members = await membersOf(team);
    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      principal_id: team.tenant.principalId,
      role: 'owner',
      email: null,
    });
  });
});

// ---------------------------------------------------------------- invitations and membership

describe('m11 invitations and membership', () => {
  const MEMBER_EMAIL = 'member@m11.example';
  const MEMBER_TOKEN = 'qat-m11-member';
  const memberSubject = 'm11-member-subject';
  let memberPrincipalId = '';
  let memberApiKey = '';
  let memberWebhookId = '';
  let invitationToken = '';

  it('creates an invitation whose link carries a single-use token', async () => {
    const roles = await rolesOf(team);
    const memberRoleId = roleIdOf(roles, 'member');

    const created = await createInvitation(team, ` ${MEMBER_EMAIL.toUpperCase()} `, memberRoleId);
    invitationToken = tokenFromAcceptUrl(created.accept_url);
    expect(created.accept_url.startsWith(`${WEB_PUBLIC_URL}/invite#token=`)).toBe(true);
    expect(created.role_id).toBe(memberRoleId);
    const ttlMs = Date.parse(created.expires_at) - Date.now();
    expect(ttlMs).toBeGreaterThan(6.5 * 24 * 60 * 60 * 1000);
    expect(ttlMs).toBeLessThan(7.5 * 24 * 60 * 60 * 1000);

    // The same pending email cannot be invited twice.
    const duplicate = await h.call(team, 'POST', `/v1/workspaces/${team.tenant.tenantId}/invitations`, {
      body: { email: MEMBER_EMAIL, role_id: memberRoleId },
      idemKey: `inv-${randomUUID()}`,
    });
    expect(duplicate.statusCode).toBe(409);

    // The owner role can never be invited.
    const ownerRoleId = roleIdOf(roles, 'owner');
    const ownerInvite = await h.call(team, 'POST', `/v1/workspaces/${team.tenant.tenantId}/invitations`, {
      body: { email: 'boss@m11.example', role_id: ownerRoleId },
      idemKey: `inv-${randomUUID()}`,
    });
    expect(ownerInvite.statusCode).toBe(400);
    expect(errorParts(ownerInvite).code).toBe('VALIDATION_ERROR');

    // A path id that differs from the workspace header is a plain 404.
    const wrongWorkspace = await h.call(team, 'POST', `/v1/workspaces/${randomUUID()}/invitations`, {
      body: { email: 'other@m11.example', role_id: memberRoleId },
      idemKey: `inv-${randomUUID()}`,
    });
    expect(wrongWorkspace.statusCode).toBe(404);

    // The pending list shows the normalized email and never the token.
    const list = await h.call(team, 'GET', '/v1/workspace/invitations');
    expect(list.statusCode).toBe(200);
    const pending = dataOf<InvitationData[]>(list);
    const mine = pending.find((entry) => entry.email === MEMBER_EMAIL);
    expect(mine).toMatchObject({ role: 'member', status: 'pending', role_id: memberRoleId });
    expect(JSON.stringify(list.json())).not.toContain(invitationToken);
    expect(JSON.stringify(list.json())).not.toContain('bci_');
  });

  let wrongTokenParts: { code: string; message: string } = { code: '', message: '' };

  it('rejects a wrong token with the same 404 an invalid token gets', async () => {
    h.addIdentity('qat-m11-stranger', { subject: 'm11-stranger-subject' });
    const wrong = await callIdentity('qat-m11-stranger', 'POST', '/v1/invitations/accept', {
      body: { token: `bci_${'A'.repeat(43)}` },
    });
    expect(wrong.statusCode).toBe(404);
    expect(errorParts(wrong)).toEqual({
      code: 'NOT_FOUND',
      message: 'Invitation link is not valid.',
    });
    wrongTokenParts = errorParts(wrong);
  });

  it('lets the invited identity accept once and join as a member', async () => {
    h.addIdentity(MEMBER_TOKEN, { subject: memberSubject, email: MEMBER_EMAIL });
    const accepted = await callIdentity(MEMBER_TOKEN, 'POST', '/v1/invitations/accept', {
      body: { token: invitationToken },
    });
    expect(accepted.statusCode).toBe(200);
    expect(dataOf<{ workspace_id: string; role: string }>(accepted)).toEqual({
      workspace_id: team.tenant.tenantId,
      role: 'member',
    });

    // The token is single use: the same 404 as a wrong token.
    const again = await callIdentity(MEMBER_TOKEN, 'POST', '/v1/invitations/accept', {
      body: { token: invitationToken },
    });
    expect(again.statusCode).toBe(404);
    expect(errorParts(again)).toEqual(wrongTokenParts);

    // The workspace now shows up for the new member.
    const workspaces = await callIdentity(MEMBER_TOKEN, 'GET', '/v1/workspaces');
    expect(workspaces.statusCode).toBe(200);
    const ids = dataOf<Array<{ id: string }>>(workspaces).map((entry) => entry.id);
    expect(ids).toContain(team.tenant.tenantId);

    const memberSession: ImportSession = { slug: 'm11-team', tenant: team.tenant, token: MEMBER_TOKEN };
    memberPrincipalId = (
      await membersOf(team)
    ).find((member) => member.email === MEMBER_EMAIL)?.principal_id ?? '';
    expect(memberPrincipalId).not.toBe('');

    // Member reads records but cannot manage the workspace.
    const objects = await h.call(memberSession, 'GET', '/v1/objects');
    expect(objects.statusCode).toBe(200);
    for (const [method, path, body] of [
      ['GET', '/v1/workspace/roles', undefined],
      ['POST', `/v1/workspaces/${team.tenant.tenantId}/invitations`, { email: 'x@m11.example', role_id: randomUUID() }],
      ['PATCH', `/v1/workspace/members/${team.tenant.principalId}`, { role_id: randomUUID() }],
    ] as const) {
      const denied = await h.call(memberSession, method, path, {
        ...(body !== undefined ? { body } : {}),
        ...(method === 'POST' ? { idemKey: `k-${randomUUID()}` } : {}),
      });
      expect(denied.statusCode, `${method} ${path}`).toBe(403);
    }
  });

  it('promotes the member to admin, blocks owner grants, protects the last owner', async () => {
    const roles = await rolesOf(team);
    const adminRoleId = roleIdOf(roles, 'admin');
    const memberRoleId = roleIdOf(roles, 'member');
    const ownerRoleId = roleIdOf(roles, 'owner');

    const promoted = await h.call(team, 'PATCH', `/v1/workspace/members/${memberPrincipalId}`, {
      body: { role_id: adminRoleId },
    });
    expect(promoted.statusCode).toBe(200);
    expect(dataOf<MemberData>(promoted)).toMatchObject({ role: 'admin', role_id: adminRoleId });

    const memberSession: ImportSession = { slug: 'm11-team', tenant: team.tenant, token: MEMBER_TOKEN };
    const rolesAsAdmin = await h.call(memberSession, 'GET', '/v1/workspace/roles');
    expect(rolesAsAdmin.statusCode).toBe(200);

    // An admin can never grant or touch the owner role.
    const selfPromote = await h.call(memberSession, 'PATCH', `/v1/workspace/members/${memberPrincipalId}`, {
      body: { role_id: ownerRoleId },
    });
    expect(selfPromote.statusCode).toBe(403);
    const demoteOwner = await h.call(memberSession, 'PATCH', `/v1/workspace/members/${team.tenant.principalId}`, {
      body: { role_id: adminRoleId },
    });
    expect(demoteOwner.statusCode).toBe(403);

    // The only owner cannot be demoted or removed.
    const demoteSelf = await h.call(team, 'PATCH', `/v1/workspace/members/${team.tenant.principalId}`, {
      body: { role_id: memberRoleId },
    });
    expect(demoteSelf.statusCode).toBe(409);
    expect(errorParts(demoteSelf).code).toBe('CONFLICT');
    const removeSelf = await h.call(team, 'DELETE', `/v1/workspace/members/${team.tenant.principalId}`);
    expect(removeSelf.statusCode).toBe(409);
    expect(errorParts(removeSelf).code).toBe('CONFLICT');
  });

  it('removes the member and kills their key, webhook and access', async () => {
    const memberSession: ImportSession = { slug: 'm11-team', tenant: team.tenant, token: MEMBER_TOKEN };

    // As admin the member can manage keys and webhooks.
    const keyRes = await h.call(memberSession, 'POST', '/v1/api-keys', {
      body: { name: 'Member Key', scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    memberApiKey = dataOf<{ secret: string }>(keyRes).secret;
    const hookRes = await h.call(memberSession, 'POST', '/v1/webhooks', {
      body: { url: 'https://hooks.m11.example/member', event_types: ['object.updated'] },
    });
    expect(hookRes.statusCode).toBe(201);
    memberWebhookId = dataOf<{ id: string }>(hookRes).id;

    // API keys are refused on every new admin route. Read routes such as
    // /v1/workspace/retention stay available to a write key.
    for (const [method, path, body] of [
      ['GET', '/v1/workspace/roles', undefined],
      ['GET', '/v1/workspace/invitations', undefined],
      ['PATCH', `/v1/workspace/members/${team.tenant.principalId}`, { role_id: randomUUID() }],
      ['POST', `/v1/workspaces/${team.tenant.tenantId}/invitations`, { email: 'k@m11.example', role_id: randomUUID() }],
      ['POST', `/v1/workspaces/${team.tenant.tenantId}/delete`, { confirm_name: 'm11-team' }],
      ['PATCH', '/v1/workspace/ai-settings', { ai_enabled: false }],
    ] as const) {
      const denied = await callKey(memberApiKey, method, path, {
        workspaceId: team.tenant.tenantId,
        ...(body !== undefined ? { body } : {}),
        ...(method === 'POST' && path.endsWith('invitations') ? { idemKey: `k-${randomUUID()}` } : {}),
      });
      expect(denied.statusCode, `api key ${method} ${path}`).toBe(403);
    }
    const keyRead = await callKey(memberApiKey, 'GET', '/v1/workspace/retention', {
      workspaceId: team.tenant.tenantId,
    });
    expect(keyRead.statusCode).toBe(200);

    const removed = await h.call(team, 'DELETE', `/v1/workspace/members/${memberPrincipalId}`);
    expect(removed.statusCode).toBe(200);
    expect(dataOf<{ removed: boolean; api_keys_revoked: number; webhooks_deactivated: number }>(removed))
      .toEqual({ principal_id: memberPrincipalId, removed: true, api_keys_revoked: 1, webhooks_deactivated: 1 });

    // The removed member loses access on the next request.
    const after = await h.call(memberSession, 'GET', '/v1/objects');
    expect([403, 404]).toContain(after.statusCode);
    const workspaces = await callIdentity(MEMBER_TOKEN, 'GET', '/v1/workspaces');
    const ids = dataOf<Array<{ id: string }>>(workspaces).map((entry) => entry.id);
    expect(ids).not.toContain(team.tenant.tenantId);

    // Their API key is dead and their webhook endpoint is inactive.
    const keyAfter = await callKey(memberApiKey, 'GET', '/v1/objects', {
      workspaceId: team.tenant.tenantId,
    });
    expect(keyAfter.statusCode).toBe(401);
    const { rows } = await h.db.admin.query<{ active: boolean }>(
      'SELECT active FROM public.webhook_endpoints WHERE id = $1',
      [memberWebhookId],
    );
    expect(rows[0]?.active).toBe(false);

    const members = await membersOf(team);
    expect(members.map((member) => member.principal_id)).not.toContain(memberPrincipalId);
  });

  it('keeps the invitation token out of audit events and server logs', async () => {
    // Precondition: the create test above captured a real token. An empty
    // string would make the not.toContain checks meaningless.
    expect(invitationToken).toMatch(/^bci_[A-Za-z0-9_-]{43}$/);
    const { rows } = await h.db.admin.query<Record<string, unknown>>(
      'SELECT * FROM public.audit_events WHERE tenant_id = $1',
      [team.tenant.tenantId],
    );
    const auditText = JSON.stringify(rows);
    expect(auditText).not.toContain(invitationToken);
    expect(auditText).not.toContain('bci_');
    expect(logText).not.toContain(invitationToken);
    expect(logText).not.toContain('bci_');
  });
});

// ---------------------------------------------------------------- invitation edge cases

describe('m11 invitation edge cases', () => {
  it('refuses a revoked invitation and reports an expired one', async () => {
    const roles = await rolesOf(team);
    const viewerRoleId = roleIdOf(roles, 'viewer');
    const memberRoleId = roleIdOf(roles, 'member');

    const revoked = await createInvitation(team, 'revoked@m11.example', viewerRoleId);
    const revokeRes = await h.call(team, 'DELETE', `/v1/workspace/invitations/${revoked.id}`);
    expect(revokeRes.statusCode).toBe(200);
    expect(dataOf<{ id: string; revoked: boolean }>(revokeRes)).toEqual({
      id: revoked.id,
      revoked: true,
    });

    h.addIdentity('qat-m11-revoked', { subject: 'm11-revoked-subject' });
    const revokedAccept = await callIdentity('qat-m11-revoked', 'POST', '/v1/invitations/accept', {
      body: { token: tokenFromAcceptUrl(revoked.accept_url) },
    });
    expect(revokedAccept.statusCode).toBe(404);

    const expired = await createInvitation(team, 'expired@m11.example', memberRoleId);
    await h.db.admin.query(
      `UPDATE public.workspace_invitations SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [expired.id],
    );
    const list = await h.call(team, 'GET', '/v1/workspace/invitations');
    const listed = dataOf<InvitationData[]>(list).find((entry) => entry.id === expired.id);
    expect(listed?.status).toBe('expired');
    h.addIdentity('qat-m11-expired', { subject: 'm11-expired-subject' });
    const expiredAccept = await callIdentity('qat-m11-expired', 'POST', '/v1/invitations/accept', {
      body: { token: tokenFromAcceptUrl(expired.accept_url) },
    });
    expect(expiredAccept.statusCode).toBe(404);
    expect(errorParts(expiredAccept).message).toBe('Invitation link is not valid.');
  });

  it('enforces the invitation email claim and lets a viewer read only', async () => {
    const roles = await rolesOf(team);
    const viewerRoleId = roleIdOf(roles, 'viewer');
    const created = await createInvitation(team, 'other@m11.example', viewerRoleId);
    const token = tokenFromAcceptUrl(created.accept_url);

    // A sign-in token whose email claim differs is refused.
    h.addIdentity('qat-m11-wrongmail', {
      subject: 'm11-wrongmail-subject',
      email: 'wrong@m11.example',
    });
    const mismatch = await callIdentity('qat-m11-wrongmail', 'POST', '/v1/invitations/accept', {
      body: { token },
    });
    expect(mismatch.statusCode).toBe(403);
    expect(errorParts(mismatch).code).toBe('FORBIDDEN');

    // A matching claim (case-insensitive) accepts.
    h.addIdentity('qat-m11-rightmail', {
      subject: 'm11-rightmail-subject',
      email: 'OTHER@m11.example',
    });
    const accepted = await callIdentity('qat-m11-rightmail', 'POST', '/v1/invitations/accept', {
      body: { token },
    });
    expect(accepted.statusCode).toBe(200);
    expect(dataOf<{ role: string }>(accepted).role).toBe('viewer');

    const viewerSession: ImportSession = {
      slug: 'm11-team',
      tenant: team.tenant,
      token: 'qat-m11-rightmail',
    };
    const objects = await h.call(viewerSession, 'GET', '/v1/objects');
    expect(objects.statusCode).toBe(200);
    const write = await h.call(viewerSession, 'POST', '/v1/objects', {
      body: { type_id: randomUUID(), data: {} },
      idemKey: `k-${randomUUID()}`,
    });
    expect(write.statusCode).toBe(403);
  });

  it('caps pending invitations at twenty', async () => {
    const roles = await rolesOf(cap);
    const viewerRoleId = roleIdOf(roles, 'viewer');
    for (let index = 0; index < 20; index += 1) {
      const res = await h.call(cap, 'POST', `/v1/workspaces/${cap.tenant.tenantId}/invitations`, {
        body: { email: `cap${index}@m11.example`, role_id: viewerRoleId },
        idemKey: `cap-inv-${index}`,
      });
      expect(res.statusCode, `invitation ${index + 1}`).toBe(200);
    }
    const overflow = await h.call(cap, 'POST', `/v1/workspaces/${cap.tenant.tenantId}/invitations`, {
      body: { email: 'cap20@m11.example', role_id: viewerRoleId },
      idemKey: 'cap-inv-20',
    });
    expect(overflow.statusCode).toBe(409);
    expect(errorParts(overflow).code).toBe('CONFLICT');
  });
});

// ---------------------------------------------------------------- cross tenant

describe('m11 cross tenant isolation', () => {
  it('hides another workspace invitations and members through the API', async () => {
    // A fresh pending invitation makes the list assertions deterministic.
    const roles = await rolesOf(team);
    const viewerRoleId = roleIdOf(roles, 'viewer');
    const pending = await createInvitation(team, 'isolation@m11.example', viewerRoleId);

    const teamInvites = await h.call(team, 'GET', '/v1/workspace/invitations');
    const inviteIds = dataOf<InvitationData[]>(teamInvites).map((entry) => entry.id);
    expect(inviteIds).toContain(pending.id);
    const teamMembers = await membersOf(team);
    const memberIds = teamMembers.map((member) => member.principal_id);

    // Tenant B sees only its own (empty) lists.
    const bInvites = await h.call(keep, 'GET', '/v1/workspace/invitations');
    expect(bInvites.statusCode).toBe(200);
    expect(dataOf<InvitationData[]>(bInvites)).toEqual([]);
    const bMembers = await membersOf(keep);
    expect(bMembers.map((member) => member.principal_id)).not.toContain(team.tenant.principalId);

    // Tenant B cannot revoke or inspect tenant A invitation and member ids.
    const deniedRevoke = await h.call(keep, 'DELETE', `/v1/workspace/invitations/${pending.id}`);
    expect(deniedRevoke.statusCode).toBe(404);
    for (const id of memberIds.slice(0, 1)) {
      const denied = await h.call(keep, 'PATCH', `/v1/workspace/members/${id}`, {
        body: { role_id: randomUUID() },
      });
      expect(denied.statusCode, `patch member ${id}`).toBe(404);
    }

    // Tenant A's invitation is untouched by the failed cross tenant calls.
    const stillPending = await h.call(team, 'GET', '/v1/workspace/invitations');
    expect(
      dataOf<InvitationData[]>(stillPending).some(
        (entry) => entry.id === pending.id && entry.status === 'pending',
      ),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------- delete and purge

describe('m11 workspace delete and purge', () => {
  it('deletes the workspace by typed name and leaves another tenant untouched', async () => {
    // Give the doomed workspace real import data, an API key and an object.
    const run = await importF01Contacts(del);
    expect(run.status.state).toBe('COMPLETE');
    const keyRes = await h.call(del, 'POST', '/v1/api-keys', {
      body: { name: 'Doomed Key', scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    const doomedKey = dataOf<{ secret: string }>(keyRes).secret;

    const keepTypeRes = await h.call(keep, 'GET', '/v1/object-types?status=published');
    const keepContactType = dataOf<Array<{ id: string; key: string }>>(keepTypeRes).find(
      (type) => type.key === 'contact',
    );
    const keepObject = await h.call(keep, 'POST', '/v1/objects', {
      body: { type_id: keepContactType!.id, data: { name: 'Keep Me', email: 'keep@m11.example' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(keepObject.statusCode).toBe(200);

    // Wrong typed name and non-owner attempts fail before anything changes.
    const wrongName = await h.call(del, 'POST', `/v1/workspaces/${del.tenant.tenantId}/delete`, {
      body: { confirm_name: 'not the name' },
    });
    expect(wrongName.statusCode).toBe(400);
    expect(errorParts(wrongName).code).toBe('VALIDATION_ERROR');

    const deleted = await h.call(del, 'POST', `/v1/workspaces/${del.tenant.tenantId}/delete`, {
      body: { confirm_name: 'm11-del' },
    });
    expect(deleted.statusCode).toBe(200);
    const gone = dataOf<{ id: string; deleted_at: string; purge_after: string }>(deleted);
    expect(gone.id).toBe(del.tenant.tenantId);
    const purgeDays =
      (Date.parse(gone.purge_after) - Date.parse(gone.deleted_at)) / (24 * 60 * 60 * 1000);
    expect(purgeDays).toBeGreaterThan(29);
    expect(purgeDays).toBeLessThan(31);

    // Every request to the deleted workspace now fails.
    for (const path of ['/v1/objects', '/v1/workspace/members', '/v1/workspace/roles']) {
      const res = await h.call(del, 'GET', path);
      expect(res.statusCode, `deleted ${path}`).toBe(404);
    }
    const keyAfter = await callKey(doomedKey, 'GET', '/v1/objects', {
      workspaceId: del.tenant.tenantId,
    });
    expect(keyAfter.statusCode).toBe(404);
    const secondDelete = await h.call(del, 'POST', `/v1/workspaces/${del.tenant.tenantId}/delete`, {
      body: { confirm_name: 'm11-del' },
    });
    expect(secondDelete.statusCode).toBe(404);
    const workspaces = await callIdentity('qat-m11-del', 'GET', '/v1/workspaces');
    const ids = dataOf<Array<{ id: string }>>(workspaces).map((entry) => entry.id);
    expect(ids).not.toContain(del.tenant.tenantId);

    // The other workspace is untouched.
    const keepObjects = await h.call(keep, 'GET', '/v1/objects');
    expect(keepObjects.statusCode).toBe(200);

    // Run the purge by hand once the grace period has passed.
    await h.db.admin.query(
      `UPDATE public.tenants SET purge_after = now() - interval '1 hour' WHERE id = $1`,
      [del.tenant.tenantId],
    );
    const { rows: purged } = await h.db.admin.query<{ purge_tenant: number }>(
      'SELECT public.purge_tenant($1) AS purge_tenant',
      [del.tenant.tenantId],
    );
    expect(purged[0]?.purge_tenant).toBeGreaterThan(0);

    const { rows: tenantRows } = await h.db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.tenants WHERE id = $1',
      [del.tenant.tenantId],
    );
    expect(tenantRows[0]?.n).toBe(0);

    // No row of the tenant remains in any table that has a tenant_id column.
    const { rows: tenantTables } = await h.db.admin.query<{
      table_schema: string;
      table_name: string;
    }>(
      `SELECT c.table_schema, c.table_name
       FROM information_schema.columns c
       JOIN information_schema.tables t
         ON t.table_schema = c.table_schema
        AND t.table_name = c.table_name
        AND t.table_type = 'BASE TABLE'
       WHERE c.column_name = 'tenant_id'
       ORDER BY c.table_schema, c.table_name`,
    );
    expect(tenantTables.length).toBeGreaterThan(10);
    for (const table of tenantTables) {
      const { rows } = await h.db.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM "${table.table_schema}"."${table.table_name}" WHERE tenant_id = $1`,
        [del.tenant.tenantId],
      );
      expect(rows[0]?.n, `${table.table_schema}.${table.table_name}`).toBe(0);
    }

    // The untouched workspace still has its rows.
    const { rows: keepRows } = await h.db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.objects o
       JOIN public.object_types t ON t.tenant_id = o.tenant_id AND t.id = o.type_id
       WHERE o.tenant_id = $1 AND t.key = 'contact'`,
      [keep.tenant.tenantId],
    );
    expect(keepRows[0]?.n).toBe(1);
  });
});

// ---------------------------------------------------------------- retention

describe('m11 retention job', () => {
  it('purges an old upload, cancels the stale import and prunes old audit rows', async () => {
    const fixture = await loadFixture('f01');
    const contactsFile = fixtureFile(fixture, 'f01_contacts.csv');
    const first = await startImport(h, ret, contactsFile);
    // A second, fresh upload must survive the same run.
    const second = await startImport(h, ret, contactsFile);

    // Age the first artifact and its import past the upload window, and add
    // one audit event older than the audit window.
    await h.db.admin.query(
      `UPDATE public.source_artifacts SET created_at = now() - interval '40 days' WHERE id = $1`,
      [first.artifactId],
    );
    await h.db.admin.query(
      `UPDATE public.import_jobs SET updated_at = now() - interval '40 days' WHERE id = $1`,
      [first.importId],
    );
    await h.db.admin.query(
      `INSERT INTO public.audit_events (tenant_id, capability, target_type, request_id, outcome, created_at)
       VALUES ($1, 'retention.test', 'test', 'req-m11-old-audit', 'success', now() - interval '400 days')`,
      [ret.tenant.tenantId],
    );

    // runRetentionOnce signature per dbB (contract v13):
    // { jobs: RetentionJobStore; store: ArtifactStore; uploadDays; auditDays }.
    const workerModule = (await import('../../workers/import-worker/src/index.ts')) as unknown as {
      runRetentionOnce?: (deps: {
        jobs: RetentionJobStore;
        store: ArtifactStore;
        uploadDays: number;
        auditDays: number;
        logger?: (event: Record<string, unknown>) => void;
      }) => Promise<{
        imports_cancelled: number;
        artifacts_purged: number;
        artifacts_failed: number;
        audit_pruned: number;
        workspaces_purged: number;
        step_errors: number;
      }>;
    };
    const runRetentionOnce = workerModule.runRetentionOnce;
    if (runRetentionOnce === undefined) {
      throw new Error('runRetentionOnce export missing from @bc/import-worker');
    }

    // The retention store runs on the migration role connection, the same
    // role the worker uses in production.
    const migratorUrl = new URL(adminDatabaseUrl());
    migratorUrl.pathname = `/${h.db.name}`;
    const migratorPool = new Pool({ connectionString: migratorUrl.toString(), max: 2 });
    try {
      const summary = await runRetentionOnce({
        jobs: createRetentionJobStore(migratorPool),
        store: h.store,
        uploadDays: 30,
        auditDays: 365,
      });
      expect(summary.artifacts_failed).toBe(0);
      expect(summary.step_errors).toEqual([]);
    } finally {
      await migratorPool.end();
    }

    // The old upload is gone from storage and marked purged.
    expect(await h.store.head(first.storageKey)).toBeNull();
    const { rows: artifactRows } = await h.db.admin.query<{ purged_at: string | null }>(
      'SELECT purged_at FROM public.source_artifacts WHERE id = $1',
      [first.artifactId],
    );
    expect(artifactRows[0]?.purged_at).not.toBeNull();

    // The fresh upload survives.
    expect(await h.store.head(second.storageKey)).not.toBeNull();

    // The stale import was cancelled before its file disappeared.
    const { rows: jobRows } = await h.db.admin.query<{ state: string }>(
      'SELECT state FROM public.import_jobs WHERE id = $1',
      [first.importId],
    );
    expect(jobRows[0]?.state).toBe('CANCELLED');

    // The old audit row is pruned.
    const { rows: auditRows } = await h.db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_events WHERE request_id = 'req-m11-old-audit'`,
    );
    expect(auditRows[0]?.n).toBe(0);

    // The retention endpoint reports the configured policy and no pending work.
    const res = await h.call(ret, 'GET', '/v1/workspace/retention');
    expect(res.statusCode).toBe(200);
    expect(dataOf<Record<string, unknown>>(res)).toEqual({
      upload_days: 30,
      audit_days: 365,
      purge_days: 30,
      uploads_pending_removal: 0,
      oldest_upload_at: null,
    });
  });
});

// ---------------------------------------------------------------- AI settings and consent

describe('m11 AI settings and model key consent', () => {
  it('turns the assistant off with AI_DISABLED and records consent', async () => {
    const initial = await h.call(ai, 'GET', '/v1/workspace/ai-settings');
    expect(initial.statusCode).toBe(200);
    expect(dataOf<{ ai_enabled: boolean; terms_accepted_at: string | null }>(initial)).toEqual({
      ai_enabled: true,
      terms_accepted_at: null,
    });

    const off = await h.call(ai, 'PATCH', '/v1/workspace/ai-settings', {
      body: { ai_enabled: false },
    });
    expect(off.statusCode).toBe(200);
    expect(dataOf<{ ai_enabled: boolean }>(off).ai_enabled).toBe(false);

    const ask = await h.call(ai, 'POST', '/v1/assistant/ask', {
      body: { question: 'Which deals are open?' },
      idemKey: `k-${randomUUID()}`,
    });
    expect(ask.statusCode).toBe(403);
    expect(errorParts(ask).code).toBe('AI_DISABLED');

    const on = await h.call(ai, 'PATCH', '/v1/workspace/ai-settings', {
      body: { ai_enabled: true },
    });
    expect(on.statusCode).toBe(200);

    // A workspace model key needs the terms checkbox.
    const noTerms = await h.call(ai, 'PUT', '/v1/workspace/model-key', {
      body: { provider: 'openai', api_key: MODEL_API_KEY, accept_terms: false },
    });
    expect(noTerms.statusCode).toBe(400);
    const missingTerms = await h.call(ai, 'PUT', '/v1/workspace/model-key', {
      body: { provider: 'openai', api_key: MODEL_API_KEY },
    });
    expect(missingTerms.statusCode).toBe(400);

    const put = await h.call(ai, 'PUT', '/v1/workspace/model-key', {
      body: { provider: 'openai', api_key: MODEL_API_KEY, model: 'gpt-4.1-mini', accept_terms: true },
    });
    expect(put.statusCode).toBe(200);
    const status = dataOf<{ source: string; terms_accepted_at: string | null }>(put);
    expect(status.source).toBe('workspace');
    expect(status.terms_accepted_at).not.toBeNull();
    const aiAfter = await h.call(ai, 'GET', '/v1/workspace/ai-settings');
    expect(dataOf<{ terms_accepted_at: string | null }>(aiAfter).terms_accepted_at).not.toBeNull();
    const cleared = await h.call(ai, 'DELETE', '/v1/workspace/model-key');
    expect(cleared.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------- custom field edit

describe('m11 custom field edit', () => {
  it('renames and archives a field while stored values survive', async () => {
    const added = await h.call(ai, 'POST', '/v1/custom-fields', {
      body: { type: 'contact', key: 'm11note', label: 'M11 Note', kind: 'text' },
      idemKey: `k-${randomUUID()}`,
    });
    expect(added.statusCode).toBe(201);

    const typeRes = await h.call(ai, 'GET', '/v1/object-types?status=published');
    const contactType = dataOf<Array<{ id: string; key: string }>>(typeRes).find(
      (type) => type.key === 'contact',
    );
    const created = await h.call(ai, 'POST', '/v1/objects', {
      body: { type_id: contactType!.id, data: { name: 'Field Target', cf_m11note: 'keep me' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(200);
    const objectId = dataOf<{ id: string; version: number }>(created).id;

    const renamed = await h.call(ai, 'PATCH', '/v1/custom-fields/contact/m11note', {
      body: { label: 'Renamed Note' },
    });
    expect(renamed.statusCode).toBe(200);
    expect(dataOf<{ label: string; archived: boolean }>(renamed)).toMatchObject({
      label: 'Renamed Note',
      archived: false,
    });

    const archived = await h.call(ai, 'PATCH', '/v1/custom-fields/contact/m11note', {
      body: { archived: true },
    });
    expect(archived.statusCode).toBe(200);
    expect(dataOf<{ archived: boolean }>(archived).archived).toBe(true);

    const list = await h.call(ai, 'GET', '/v1/custom-fields?type=contact');
    expect(list.statusCode).toBe(200);
    const field = dataOf<Array<{ property: string; archived: boolean }>>(list).find(
      (entry) => entry.property === 'cf_m11note',
    );
    expect(field?.archived).toBe(true);

    // New writes to the archived field are refused; reads keep the value.
    const blocked = await h.call(ai, 'POST', '/v1/objects', {
      body: { type_id: contactType!.id, data: { name: 'Blocked', cf_m11note: 'no' } },
      idemKey: `k-${randomUUID()}`,
    });
    expect(blocked.statusCode).toBe(400);
    expect(errorParts(blocked).code).toBe('VALIDATION_ERROR');
    const read = await h.call(ai, 'GET', `/v1/objects/${objectId}`);
    expect(dataOf<{ data: Record<string, unknown> }>(read).data.cf_m11note).toBe('keep me');

    const unknown = await h.call(ai, 'PATCH', '/v1/custom-fields/contact/nope', {
      body: { label: 'Nope' },
    });
    expect(unknown.statusCode).toBe(404);
    const empty = await h.call(ai, 'PATCH', '/v1/custom-fields/contact/m11note', { body: {} });
    expect(empty.statusCode).toBe(400);
  });
});
