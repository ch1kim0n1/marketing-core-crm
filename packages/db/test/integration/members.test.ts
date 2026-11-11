import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { Capability, TenantContext } from '@bc/contracts';

import { runSeedSynthetic } from '../../src/index.ts';
import { runSeedDemo } from '../../src/seed-demo.ts';
import {
  ctxFor,
  setupTestDb,
  withGuc,
  type M11aTenantFixture,
  type M11aTestDb,
} from './m11a-helpers.ts';

// M11a member administration tests: standard roles, setRole, remove, the
// last-owner rule under concurrency, and tenant isolation. Runs as
// bc_runtime against a throwaway da_it_* database; the superuser admin
// client is used only for fixture writes and assertions.

let testDb: M11aTestDb;

beforeAll(async () => {
  testDb = await setupTestDb();
}, 120_000);

afterAll(async () => {
  await testDb?.close();
});

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code} but the call succeeded`);
}

// Inserts one principal and one membership on an existing role, inside the
// tenant's RLS context. Used instead of addMember-style role creation because
// the four standard role names are already taken by the seed.
async function addMember(
  admin: Client,
  tenantId: string,
  input: { subject: string; roleId: string },
): Promise<string> {
  return withGuc(admin, tenantId, async () => {
    const { rows } = await admin.query<{ id: string }>(
      `INSERT INTO public.principals (tenant_id, subject, kind)
       VALUES ($1, $2, 'user') RETURNING id`,
      [tenantId, input.subject],
    );
    const principalId = rows[0]?.id;
    if (principalId === undefined) throw new Error('principal insert returned no id');
    await admin.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3)`,
      [tenantId, principalId, input.roleId],
    );
    return principalId;
  });
}

async function membershipRows(admin: Client, tenantId: string, principalId: string) {
  const { rows } = await admin.query<{ role_id: string; role_name: string }>(
    `SELECT m.role_id, r.name AS role_name
     FROM public.memberships m
     JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
     WHERE m.tenant_id = $1 AND m.principal_id = $2`,
    [tenantId, principalId],
  );
  return rows;
}

async function ownerCount(admin: Client, tenantId: string): Promise<number> {
  const { rows } = await admin.query<{ n: string }>(
    `SELECT count(*)::text AS n
     FROM public.memberships m
     JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
     WHERE m.tenant_id = $1 AND r.name = 'owner'`,
    [tenantId],
  );
  return Number(rows[0]?.n ?? 0);
}

// Provisions a fresh workspace through the runtime pool, so the test also
// covers createDb -> workspaces.create -> provisionTenantContent ->
// seed_standard_roles end to end.
async function createWorkspace(label: string): Promise<M11aTenantFixture> {
  const subject = `m11a-${label}-${randomBytes(4).toString('hex')}`;
  const created = await testDb.db.workspaces.create(subject, `M11a ${label}`);
  const { rows: principals } = await testDb.admin.query<{ id: string }>(
    'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
    [created.id, subject],
  );
  const principalId = principals[0]?.id;
  if (principalId === undefined) throw new Error('provisioned workspace has no owner principal');
  const roleIds = { owner: '', admin: '', member: '', viewer: '' } as M11aTenantFixture['roleIds'];
  for (const name of ['owner', 'admin', 'member', 'viewer'] as const) {
    const { rows } = await testDb.admin.query<{ id: string }>(
      'SELECT id FROM public.roles WHERE tenant_id = $1 AND name = $2',
      [created.id, name],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error(`provisioned workspace is missing role ${name}`);
    roleIds[name] = id;
  }
  return { tenantId: created.id, principalId, roleIds };
}

function ctxForTenant(fixture: M11aTenantFixture, principalId: string, requestId: string): TenantContext {
  return {
    tenantId: fixture.tenantId,
    principalId,
    requestId,
    capabilities: new Set<Capability>(),
  };
}

describe('standard roles', () => {
  it('seeds four roles with the contract capabilities and stays idempotent', async () => {
    const { tenantA, admin } = testDb;
    const roles = await testDb.db.uow.withTenant(ctxFor(tenantA), (tx) =>
      testDb.db.members.listRoles(tx),
    );
    expect(roles.map((role) => role.name)).toEqual(['owner', 'admin', 'member', 'viewer']);
    const byName = new Map(roles.map((role) => [role.name, role]));
    expect(byName.get('owner')?.capabilities).toEqual(['*']);
    expect(byName.get('admin')?.capabilities).toEqual([
      'agent:execute',
      'agent:plan',
      'audit:read',
      'import:approve',
      'import:create',
      'import:execute',
      'object:archive',
      'object:create',
      'object:read',
      'object:update',
      'relation:create',
      'schema:write',
      'workspace:admin',
    ]);
    expect(byName.get('member')?.capabilities).toEqual([
      'agent:plan',
      'import:approve',
      'import:create',
      'import:execute',
      'object:archive',
      'object:create',
      'object:read',
      'object:update',
      'relation:create',
    ]);
    expect(byName.get('viewer')?.capabilities).toEqual(['object:read']);
    expect(byName.get('owner')?.id).toBe(tenantA.roleIds.owner);

    // Re-running the seed and the role function changes nothing.
    const { rows: before } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.grants WHERE tenant_id = $1',
      [tenantA.tenantId],
    );
    await runSeedSynthetic({ connectionString: testDb.superUrl });
    await withGuc(admin, tenantA.tenantId, async () => {
      await admin.query('SELECT public.seed_standard_roles($1)', [tenantA.tenantId]);
    });
    const { rows: after } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.grants WHERE tenant_id = $1',
      [tenantA.tenantId],
    );
    expect(after[0]?.n).toBe(before[0]?.n);
    const { rows: roleCount } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.roles WHERE tenant_id = $1',
      [tenantA.tenantId],
    );
    expect(roleCount[0]?.n).toBe('4');

    // A workspace created through the provisioner gets the same four roles.
    const workspace = await createWorkspace('roles');
    const { rows: provisioned } = await admin.query<{ name: string }>(
      'SELECT name FROM public.roles WHERE tenant_id = $1 ORDER BY name',
      [workspace.tenantId],
    );
    expect(provisioned.map((row) => row.name)).toEqual(['admin', 'member', 'owner', 'viewer']);
    expect(await ownerCount(admin, workspace.tenantId)).toBe(1);
  });

  it('keeps the demo seed working on the provisioned tenant', async () => {
    const summary = await runSeedDemo({
      databaseUrl: testDb.runtimeUrl,
      migrationUrl: testDb.superUrl,
      tenantSlug: 'tenant-a',
    });
    expect(summary.skipped).toBe(false);
    expect(summary.companies).toBeGreaterThan(0);
    // Second run is a no-op.
    const again = await runSeedDemo({
      databaseUrl: testDb.runtimeUrl,
      migrationUrl: testDb.superUrl,
      tenantSlug: 'tenant-a',
    });
    expect(again.skipped).toBe(true);
  });
});

describe('MemberAdminRepository.setRole', () => {
  it('replaces the role and leaves exactly one membership', async () => {
    const { tenantA, admin } = testDb;
    const memberId = await addMember(admin, tenantA.tenantId, {
      subject: 'setrole-target@example.test',
      roleId: tenantA.roleIds.member,
    });

    const updated = await testDb.db.uow.withTenant(ctxFor(tenantA, 'sr-1'), (tx) =>
      testDb.db.members.setRole(tx, memberId, tenantA.roleIds.admin),
    );
    expect(updated.principal_id).toBe(memberId);
    expect(updated.role).toBe('admin');
    expect(updated.role_id).toBe(tenantA.roleIds.admin);
    expect(updated.capabilities).toContain('workspace:admin');
    expect(updated.capabilities).not.toContain('workspace:owner');
    expect(updated.email).toBeNull();

    const memberships = await membershipRows(admin, tenantA.tenantId, memberId);
    expect(memberships).toEqual([{ role_id: tenantA.roleIds.admin, role_name: 'admin' }]);

    const { rows: auditRows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND capability = 'workspace:admin'
         AND target_type = 'member' AND target_id = $2`,
      [tenantA.tenantId, memberId],
    );
    expect(auditRows[0]?.n).toBe('1');
  });

  it('returns NOT_FOUND for an unknown principal or role', async () => {
    const { tenantA, admin } = testDb;
    const memberId = await addMember(admin, tenantA.tenantId, {
      subject: 'setrole-404@example.test',
      roleId: tenantA.roleIds.viewer,
    });
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'sr-404a'), (tx) =>
        testDb.db.members.setRole(tx, randomUUID(), tenantA.roleIds.viewer),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'sr-404b'), (tx) =>
        testDb.db.members.setRole(tx, memberId, randomUUID()),
      ),
      'NOT_FOUND',
    );
  });

  it('refuses to demote or remove the last owner', async () => {
    const workspace = await createWorkspace('lastowner');
    const { admin } = testDb;
    const ownerCtx = ctxForTenant(workspace, workspace.principalId, 'lo-1');

    const demote = await expectDomainError(
      testDb.db.uow.withTenant(ownerCtx, (tx) =>
        testDb.db.members.setRole(tx, workspace.principalId, workspace.roleIds.member),
      ),
      'CONFLICT',
    );
    expect(demote.message).toBe('A workspace needs at least one owner.');

    await expectDomainError(
      testDb.db.uow.withTenant(ownerCtx, (tx) =>
        testDb.db.members.remove(tx, workspace.principalId),
      ),
      'CONFLICT',
    );
    expect(await ownerCount(admin, workspace.tenantId)).toBe(1);
  });

  it('allows demotion once a second owner exists, then protects the new last owner', async () => {
    const workspace = await createWorkspace('twoowners');
    const { admin } = testDb;
    const secondOwner = await addMember(admin, workspace.tenantId, {
      subject: 'second-owner@example.test',
      roleId: workspace.roleIds.owner,
    });
    const ownerCtx = ctxForTenant(workspace, workspace.principalId, 'to-1');

    const demoted = await testDb.db.uow.withTenant(ownerCtx, (tx) =>
      testDb.db.members.setRole(tx, workspace.principalId, workspace.roleIds.member),
    );
    expect(demoted.role).toBe('member');
    expect(await ownerCount(admin, workspace.tenantId)).toBe(1);

    const secondCtx = ctxForTenant(workspace, secondOwner, 'to-2');
    await expectDomainError(
      testDb.db.uow.withTenant(secondCtx, (tx) =>
        testDb.db.members.setRole(tx, secondOwner, workspace.roleIds.viewer),
      ),
      'CONFLICT',
    );
  });

  it('lets only one of two concurrent owner demotions win', async () => {
    const workspace = await createWorkspace('race');
    const { admin } = testDb;
    const secondOwner = await addMember(admin, workspace.tenantId, {
      subject: 'race-second-owner@example.test',
      roleId: workspace.roleIds.owner,
    });

    // Hold the owner membership rows so both transactions pass their
    // membership checks and queue on the repository's owner lock. Without
    // this the race outcome would depend on scheduling.
    await admin.query('BEGIN');
    try {
      await admin.query(
        `SELECT m.principal_id
         FROM public.memberships m
         JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
         WHERE m.tenant_id = $1 AND r.name = 'owner'
         ORDER BY m.principal_id
         FOR UPDATE OF m`,
        [workspace.tenantId],
      );

      const first = testDb.db.uow.withTenant(
        ctxForTenant(workspace, workspace.principalId, 'race-a'),
        (tx) => testDb.db.members.setRole(tx, secondOwner, workspace.roleIds.member),
      );
      const second = testDb.db.uow.withTenant(
        ctxForTenant(workspace, secondOwner, 'race-b'),
        (tx) => testDb.db.members.setRole(tx, workspace.principalId, workspace.roleIds.member),
      );
      // Give both transactions time to reach the owner lock.
      await new Promise((resolve) => setTimeout(resolve, 500));
      await admin.query('COMMIT');

      const results = await Promise.allSettled([first, second]);
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      const reason = (rejected[0] as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(DomainError);
      expect((reason as DomainError).code).toBe('CONFLICT');
    } finally {
      await admin.query('ROLLBACK').catch(() => {});
    }

    expect(await ownerCount(admin, workspace.tenantId)).toBe(1);
  });

  it('requires workspace:owner to grant or change the owner role', async () => {
    const workspace = await createWorkspace('ownercap');
    const { admin } = testDb;
    const adminPrincipal = await addMember(admin, workspace.tenantId, {
      subject: 'cap-admin@example.test',
      roleId: workspace.roleIds.admin,
    });
    const memberPrincipal = await addMember(admin, workspace.tenantId, {
      subject: 'cap-member@example.test',
      roleId: workspace.roleIds.member,
    });
    const adminCtx = ctxForTenant(workspace, adminPrincipal, 'oc-1');

    // An admin cannot demote an owner.
    await expectDomainError(
      testDb.db.uow.withTenant(adminCtx, (tx) =>
        testDb.db.members.setRole(tx, workspace.principalId, workspace.roleIds.member),
      ),
      'FORBIDDEN',
    );
    // An admin cannot grant the owner role.
    await expectDomainError(
      testDb.db.uow.withTenant(adminCtx, (tx) =>
        testDb.db.members.setRole(tx, memberPrincipal, workspace.roleIds.owner),
      ),
      'FORBIDDEN',
    );
    // An admin can still change a non-owner role.
    const changed = await testDb.db.uow.withTenant(adminCtx, (tx) =>
      testDb.db.members.setRole(tx, memberPrincipal, workspace.roleIds.viewer),
    );
    expect(changed.role).toBe('viewer');

    // The owner can grant the owner role.
    const promoted = await testDb.db.uow.withTenant(
      ctxForTenant(workspace, workspace.principalId, 'oc-2'),
      (tx) => testDb.db.members.setRole(tx, memberPrincipal, workspace.roleIds.owner),
    );
    expect(promoted.role).toBe('owner');
    expect(await ownerCount(admin, workspace.tenantId)).toBe(2);
  });
});

describe('MemberAdminRepository.remove', () => {
  it('deletes memberships, revokes keys, deactivates webhooks and writes one audit event', async () => {
    const { tenantA, tenantB, admin } = testDb;
    const memberId = await addMember(admin, tenantA.tenantId, {
      subject: 'remove-target@example.test',
      roleId: tenantA.roleIds.member,
    });
    const foreignMember = await addMember(admin, tenantB.tenantId, {
      subject: 'remove-foreign@example.test',
      roleId: tenantB.roleIds.member,
    });

    await withGuc(admin, tenantA.tenantId, async () => {
      await admin.query(
        `INSERT INTO public.api_keys
           (tenant_id, principal_id, key_id, secret_sha256, name, scope)
         VALUES ($1, $2, $3, $4, 'member key', 'read')`,
        [tenantA.tenantId, memberId, randomBytes(8).toString('hex'), createHash('sha256').update('k').digest('hex')],
      );
      await admin.query(
        `INSERT INTO public.webhook_endpoints
           (tenant_id, url, event_types, signing_secret_sealed, created_by)
         VALUES ($1, $2, '{object.created}'::text[], 'v1.dGVzdA', $3)`,
        [tenantA.tenantId, 'https://hooks.example.com/m11a', memberId],
      );
    });
    await withGuc(admin, tenantB.tenantId, async () => {
      await admin.query(
        `INSERT INTO public.api_keys
           (tenant_id, principal_id, key_id, secret_sha256, name, scope)
         VALUES ($1, $2, $3, $4, 'foreign key', 'read')`,
        [tenantB.tenantId, foreignMember, randomBytes(8).toString('hex'), createHash('sha256').update('f').digest('hex')],
      );
    });

    const result = await testDb.db.uow.withTenant(ctxFor(tenantA, 'rm-1'), (tx) =>
      testDb.db.members.remove(tx, memberId),
    );
    expect(result).toEqual({ api_keys_revoked: 1, webhooks_deactivated: 1 });

    expect(await membershipRows(admin, tenantA.tenantId, memberId)).toEqual([]);
    const { rows: keys } = await admin.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM public.api_keys WHERE tenant_id = $1 AND principal_id = $2',
      [tenantA.tenantId, memberId],
    );
    expect(keys).toHaveLength(1);
    expect(keys[0]?.revoked_at).not.toBeNull();
    const { rows: hooks } = await admin.query<{ active: boolean }>(
      'SELECT active FROM public.webhook_endpoints WHERE tenant_id = $1 AND created_by = $2',
      [tenantA.tenantId, memberId],
    );
    expect(hooks).toEqual([{ active: false }]);

    // The principal row stays for audit and record references.
    const { rows: principals } = await admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.principals WHERE tenant_id = $1 AND id = $2',
      [tenantA.tenantId, memberId],
    );
    expect(principals[0]?.n).toBe('1');

    const { rows: auditRows } = await admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND capability = 'workspace:admin'
         AND target_type = 'member' AND target_id = $2`,
      [tenantA.tenantId, memberId],
    );
    expect(auditRows[0]?.n).toBe('1');

    // Tenant B is untouched.
    expect(await membershipRows(admin, tenantB.tenantId, foreignMember)).toHaveLength(1);
    const { rows: foreignKeys } = await admin.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM public.api_keys WHERE tenant_id = $1 AND principal_id = $2',
      [tenantB.tenantId, foreignMember],
    );
    expect(foreignKeys[0]?.revoked_at).toBeNull();
  });

  it('returns NOT_FOUND for a non-member and keeps other tenants blind', async () => {
    const { tenantA, tenantB, admin } = testDb;
    const memberId = await addMember(admin, tenantA.tenantId, {
      subject: 'remove-rls@example.test',
      roleId: tenantA.roleIds.viewer,
    });

    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'rm-404'), (tx) =>
        testDb.db.members.remove(tx, randomUUID()),
      ),
      'NOT_FOUND',
    );
    // Tenant B's context cannot see tenant A's member at all.
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantB, 'rm-rls'), (tx) =>
        testDb.db.members.remove(tx, memberId),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantB, 'sr-rls'), (tx) =>
        testDb.db.members.setRole(tx, memberId, tenantB.roleIds.viewer),
      ),
      'NOT_FOUND',
    );
    expect(await membershipRows(admin, tenantA.tenantId, memberId)).toHaveLength(1);

    const rolesB = await testDb.db.uow.withTenant(ctxFor(tenantB), (tx) =>
      testDb.db.members.listRoles(tx),
    );
    expect(rolesB.map((role) => role.id).sort()).toEqual(
      [tenantB.roleIds.owner, tenantB.roleIds.admin, tenantB.roleIds.member, tenantB.roleIds.viewer].sort(),
    );
  });
});
