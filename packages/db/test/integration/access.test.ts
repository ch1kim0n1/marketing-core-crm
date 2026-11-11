import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ctxFor, setupTestDb, withGuc, type M11aTestDb } from './m11a-helpers.ts';

let testDb: M11aTestDb;

beforeAll(async () => {
  testDb = await setupTestDb();
}, 120_000);

afterAll(async () => {
  await testDb?.close();
});

interface AddedMember {
  principalId: string;
  roleId: string;
}

// Inserts one principal, one role and one membership inside the tenant's RLS
// context, plus one grant per capability (capabilities may repeat to prove
// the reader returns distinct strings). created_at is explicit so ordering
// assertions do not depend on insert timing.
async function addMember(
  admin: Client,
  tenantId: string,
  input: {
    subject: string;
    roleName: string;
    capabilities: string[];
    createdAt: string;
  },
): Promise<AddedMember> {
  return withGuc(admin, tenantId, async () => {
    const principalResult = await admin.query<{ id: string }>(
      `INSERT INTO public.principals (tenant_id, subject, kind, created_at)
       VALUES ($1, $2, 'user', $3::timestamptz)
       RETURNING id`,
      [tenantId, input.subject, input.createdAt],
    );
    const principalId = principalResult.rows[0]?.id;
    if (principalId === undefined) throw new Error('principal insert returned no id');

    const roleResult = await admin.query<{ id: string }>(
      `INSERT INTO public.roles (tenant_id, name) VALUES ($1, $2) RETURNING id`,
      [tenantId, input.roleName],
    );
    const roleId = roleResult.rows[0]?.id;
    if (roleId === undefined) throw new Error('role insert returned no id');

    await admin.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3)`,
      [tenantId, principalId, roleId],
    );

    for (const capability of input.capabilities) {
      await admin.query(
        `INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
         VALUES ($1, $2, $3, '*')`,
        [tenantId, roleId, capability],
      );
    }
    return { principalId, roleId };
  });
}

describe('AccessReader.listMembers', () => {
  it('returns only the tenant members, sorted distinct capabilities, stable order', async () => {
    const { admin, tenantA, tenantB } = testDb;

    // Tenant A: an auditor role with repeated capability strings across grants.
    // The name must not collide with the four seeded standard roles.
    const auditorA = await addMember(admin, tenantA.tenantId, {
      subject: 'auditor-a@example.test',
      roleName: 'auditor',
      capabilities: ['object:read', 'audit:read', 'object:read'],
      createdAt: '2026-01-02T00:00:00Z',
    });
    // Tenant B: a manager role; must never appear in tenant A's list.
    const managerB = await addMember(admin, tenantB.tenantId, {
      subject: 'manager-b@example.test',
      roleName: 'manager',
      capabilities: ['object:create', 'import:execute'],
      createdAt: '2026-01-01T00:00:00Z',
    });

    const membersA = await testDb.db.uow.withTenant(ctxFor(tenantA), (tx) =>
      testDb.db.access.listMembers(tx),
    );
    const membersAAgain = await testDb.db.uow.withTenant(ctxFor(tenantA), (tx) =>
      testDb.db.access.listMembers(tx),
    );
    expect(membersAAgain).toEqual(membersA);

    expect(membersA).toHaveLength(2);
    expect(membersA.map((m) => m.principal_id)).toEqual([
      auditorA.principalId,
      tenantA.principalId,
    ]);

    const auditor = membersA[0];
    expect(auditor?.role).toBe('auditor');
    expect(auditor?.role_id).toBe(auditorA.roleId);
    expect(auditor?.capabilities).toEqual(['audit:read', 'object:read']);
    expect(auditor?.created_at).toBe('2026-01-02T00:00:00.000Z');

    const ownerA = membersA[1];
    expect(ownerA?.role).toBe('owner');
    expect(ownerA?.role_id).toBe(tenantA.roleIds.owner);
    expect(ownerA?.email).toBeNull();
    expect(ownerA?.capabilities).toEqual(['*']);

    const foreignIds = new Set([tenantB.principalId, managerB.principalId]);
    for (const member of membersA) {
      expect(foreignIds.has(member.principal_id)).toBe(false);
    }

    const membersB = await testDb.db.uow.withTenant(ctxFor(tenantB), (tx) =>
      testDb.db.access.listMembers(tx),
    );
    expect(membersB.map((m) => m.principal_id)).toEqual([
      managerB.principalId,
      tenantB.principalId,
    ]);
    expect(membersB[0]?.role).toBe('manager');
    expect(membersB[0]?.capabilities).toEqual(['import:execute', 'object:create']);
    expect(membersB[1]?.role).toBe('owner');
    expect(membersB[1]?.capabilities).toEqual(['*']);
  });

  it('returns the accepted invitation email and the role id', async () => {
    const { admin, tenantA } = testDb;

    // Membership on the seeded member role; a new role row would collide with it.
    const member = await withGuc(admin, tenantA.tenantId, async () => {
      const principalResult = await admin.query<{ id: string }>(
        `INSERT INTO public.principals (tenant_id, subject, kind, created_at)
         VALUES ($1, 'invitee-a@example.test', 'user', '2026-01-03T00:00:00Z'::timestamptz)
         RETURNING id`,
        [tenantA.tenantId],
      );
      const principalId = principalResult.rows[0]?.id;
      if (principalId === undefined) throw new Error('principal insert returned no id');
      await admin.query(
        `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
         VALUES ($1, $2, $3)`,
        [tenantA.tenantId, principalId, tenantA.roleIds.member],
      );
      return principalId;
    });

    // The email column comes from the invitation the person accepted.
    await withGuc(admin, tenantA.tenantId, async () => {
      await admin.query(
        `INSERT INTO public.workspace_invitations
           (tenant_id, role_id, email_normalized, token_sha256, created_by,
            expires_at, accepted_at, accepted_by)
         VALUES ($1, $2, 'invitee-a@example.test', $3, $4,
                 now() + interval '7 days', now(), $5)`,
        [
          tenantA.tenantId,
          tenantA.roleIds.member,
          'a'.repeat(64),
          tenantA.principalId,
          member,
        ],
      );
    });

    const members = await testDb.db.uow.withTenant(ctxFor(tenantA), (tx) =>
      testDb.db.access.listMembers(tx),
    );
    const row = members.find((m) => m.principal_id === member);
    expect(row?.email).toBe('invitee-a@example.test');
    expect(row?.role_id).toBe(tenantA.roleIds.member);
    expect(row?.role).toBe('member');
  });
});
