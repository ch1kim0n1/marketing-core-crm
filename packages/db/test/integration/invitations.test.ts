import { createHash, randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';

import {
  createInvitationAcceptor,
  createInvitationDirectory,
} from '../../src/index.ts';
import { ctxFor, setupTestDb, withGuc, type M11aTestDb } from './m11a-helpers.ts';

// M11a invitation tests: create, list, revoke through the tenant repository,
// and the accept flow through the resolver directory plus the runtime-pool
// acceptor. Runs as bc_runtime / bc_resolver against a throwaway da_it_*
// database; the superuser admin client is used only for fixture writes and
// assertions. Token hashes are synthetic sha256 values; no real links exist.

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

function tokenHash(label: string): string {
  return createHash('sha256').update(`invite-${label}`).digest('hex');
}

function futureExpiry(days = 7): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

function pastExpiry(): string {
  return new Date(Date.now() - 60_000).toISOString();
}

async function createInvite(
  tenant: 'tenantA' | 'tenantB',
  input: { email: string; roleId: string; token: string; expiresAt?: string; requestId?: string },
): Promise<{ id: string; expires_at: string }> {
  const fixture = testDb[tenant];
  return testDb.db.uow.withTenant(ctxFor(fixture, input.requestId ?? `inv-${input.token.slice(0, 8)}`), (tx) =>
    testDb.db.invitations.create(tx, {
      email_normalized: input.email,
      role_id: input.roleId,
      token_sha256: tokenHash(input.token),
      expires_at: input.expiresAt ?? futureExpiry(),
    }),
  );
}

async function invitationState(id: string) {
  const { rows } = await testDb.admin.query<{
    accepted_at: Date | null;
    accepted_by: string | null;
    revoked_at: Date | null;
  }>(
    'SELECT accepted_at, accepted_by, revoked_at FROM public.workspace_invitations WHERE id = $1',
    [id],
  );
  return rows[0];
}

async function principalIdFor(tenantId: string, subject: string): Promise<string | null> {
  const { rows } = await testDb.admin.query<{ id: string }>(
    'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
    [tenantId, subject],
  );
  return rows[0]?.id ?? null;
}

describe('InvitationRepository', () => {
  it('creates, lists with role names, shows expired status and revokes idempotently', async () => {
    const { tenantA } = testDb;
    const created = await createInvite('tenantA', {
      email: 'invitee-one@example.test',
      roleId: tenantA.roleIds.member,
      token: 'one',
    });
    expect(created.id).toBeTruthy();
    expect(Date.parse(created.expires_at)).toBeGreaterThan(Date.now());

    const expired = await createInvite('tenantA', {
      email: 'invitee-expired@example.test',
      roleId: tenantA.roleIds.viewer,
      token: 'expired-one',
      expiresAt: pastExpiry(),
    });

    const listed = await testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-list'), (tx) =>
      testDb.db.invitations.list(tx),
    );
    const pending = listed.find((row) => row.id === created.id);
    expect(pending?.email).toBe('invitee-one@example.test');
    expect(pending?.role).toBe('member');
    expect(pending?.role_id).toBe(tenantA.roleIds.member);
    expect(pending?.status).toBe('pending');
    expect(pending?.created_by).toBe(tenantA.principalId);
    const stale = listed.find((row) => row.id === expired.id);
    expect(stale?.status).toBe('expired');
    // Newest first.
    expect(listed[0]?.id).toBe(expired.id);

    await testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-rev'), (tx) =>
      testDb.db.invitations.revoke(tx, created.id),
    );
    // Revoking again succeeds; a second revoke of the same id is a no-op.
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-rev2'), (tx) =>
      testDb.db.invitations.revoke(tx, created.id),
    );
    const after = await testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-list2'), (tx) =>
      testDb.db.invitations.list(tx),
    );
    expect(after.some((row) => row.id === created.id)).toBe(false);
    expect((await invitationState(created.id))?.revoked_at).not.toBeNull();

    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-rev404'), (tx) =>
        testDb.db.invitations.revoke(tx, randomUUID()),
      ),
      'NOT_FOUND',
    );
  });

  it('rejects the owner role, unknown roles and duplicate pending emails', async () => {
    const { tenantA } = testDb;
    await expectDomainError(
      createInvite('tenantA', {
        email: 'owner-invite@example.test',
        roleId: tenantA.roleIds.owner,
        token: 'owner-role',
      }),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      createInvite('tenantA', {
        email: 'ghost-invite@example.test',
        roleId: randomUUID(),
        token: 'ghost-role',
      }),
      'VALIDATION_ERROR',
    );

    await createInvite('tenantA', {
      email: 'dup@example.test',
      roleId: tenantA.roleIds.member,
      token: 'dup-a',
    });
    const conflict = await expectDomainError(
      createInvite('tenantA', {
        email: 'dup@example.test',
        roleId: tenantA.roleIds.viewer,
        token: 'dup-b',
      }),
      'CONFLICT',
    );
    expect(conflict.message).toContain('already pending');

    // Once revoked, the same email can be invited again.
    const { rows: pending } = await testDb.admin.query<{ id: string }>(
      `SELECT id FROM public.workspace_invitations
       WHERE tenant_id = $1 AND email_normalized = 'dup@example.test'`,
      [tenantA.tenantId],
    );
    const dupId = pending[0]?.id;
    if (dupId !== undefined) {
      await testDb.db.uow.withTenant(ctxFor(tenantA, 'dup-rev'), (tx) =>
        testDb.db.invitations.revoke(tx, dupId),
      );
    }
    const recreated = await createInvite('tenantA', {
      email: 'dup@example.test',
      roleId: tenantA.roleIds.viewer,
      token: 'dup-c',
    });
    expect(recreated.id).toBeTruthy();
  });

  it('caps pending invitations at 20', async () => {
    const { tenantB } = testDb;
    for (let index = 0; index < 20; index += 1) {
      await createInvite('tenantB', {
        email: `cap-${index}@example.test`,
        roleId: tenantB.roleIds.member,
        token: `cap-${index}`,
      });
    }
    await expectDomainError(
      createInvite('tenantB', {
        email: 'cap-21@example.test',
        roleId: tenantB.roleIds.member,
        token: 'cap-21',
      }),
      'CONFLICT',
    );
  });

  it('keeps invitations inside their tenant', async () => {
    const { tenantA, tenantB } = testDb;
    const created = await createInvite('tenantA', {
      email: 'tenant-a-only@example.test',
      roleId: tenantA.roleIds.member,
      token: 'tenant-a-only',
    });
    const listedB = await testDb.db.uow.withTenant(ctxFor(tenantB, 'inv-iso'), (tx) =>
      testDb.db.invitations.list(tx),
    );
    expect(listedB.some((row) => row.id === created.id)).toBe(false);
    // Tenant B cannot revoke tenant A's invitation either.
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantB, 'inv-iso-rev'), (tx) =>
        testDb.db.invitations.revoke(tx, created.id),
      ),
      'NOT_FOUND',
    );
    expect((await invitationState(created.id))?.revoked_at).toBeNull();
  });
});

describe('invitation accept', () => {
  it('creates the principal and membership, fills the directory and audit trail', async () => {
    const { tenantA } = testDb;
    const token = 'accept-happy';
    const hash = tokenHash(token);
    const invite = await createInvite('tenantA', {
      email: 'joiner@example.test',
      roleId: tenantA.roleIds.viewer,
      token,
    });

    const resolverPool = new Pool({ connectionString: testDb.resolverUrl });
    const directory = createInvitationDirectory(resolverPool);
    try {
      const found = await directory.find(hash);
      expect(found?.tenant_id).toBe(tenantA.tenantId);
      expect(found?.invitation_id).toBe(invite.id);
      expect(await directory.find(tokenHash('accept-unknown'))).toBeNull();
    } finally {
      await resolverPool.end();
    }

    const acceptor = createInvitationAcceptor(testDb.db.runtimePool);
    const result = await acceptor.accept({
      tenant_id: tenantA.tenantId,
      token_sha256: hash,
      subject: 'joiner-subject',
      email: 'joiner@example.test',
    });
    expect(result).toEqual({ workspace_id: tenantA.tenantId, role: 'viewer' });

    const principalId = await principalIdFor(tenantA.tenantId, 'joiner-subject');
    expect(principalId).not.toBeNull();
    const { rows: memberships } = await testDb.admin.query<{ role_id: string }>(
      'SELECT role_id FROM public.memberships WHERE tenant_id = $1 AND principal_id = $2',
      [tenantA.tenantId, principalId],
    );
    expect(memberships).toEqual([{ role_id: tenantA.roleIds.viewer }]);

    const state = await invitationState(invite.id);
    expect(state?.accepted_at).not.toBeNull();
    expect(state?.accepted_by).toBe(principalId);

    // The 0003 trigger added the workspace directory row, so the new member
    // sees this workspace in GET /v1/workspaces.
    const { rows: directoryRows } = await testDb.admin.query<{
      identity_key: string;
      principal_id: string;
    }>(
      'SELECT identity_key, principal_id FROM auth_private.workspace_directory WHERE tenant_id = $1',
      [tenantA.tenantId],
    );
    expect(directoryRows).toContainEqual({
      identity_key: 'joiner-subject',
      principal_id: principalId,
    });

    const { rows: auditRows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND capability = 'workspace:join'
         AND target_type = 'invitation' AND target_id = $2 AND actor_id = $3`,
      [tenantA.tenantId, invite.id, principalId],
    );
    expect(auditRows[0]?.n).toBe('1');

    // The directory now reports the token as closed.
    const resolverPool2 = new Pool({ connectionString: testDb.resolverUrl });
    try {
      expect(await createInvitationDirectory(resolverPool2).find(hash)).toBeNull();
    } finally {
      await resolverPool2.end();
    }

    // Second accept of the same token is the same NOT_FOUND as any bad token.
    const notFound = await expectDomainError(
      acceptor.accept({
        tenant_id: tenantA.tenantId,
        token_sha256: hash,
        subject: 'joiner-again',
        email: null,
      }),
      'NOT_FOUND',
    );
    expect(notFound.message).toBe('Invitation link is not valid.');

    // An accepted invitation cannot be revoked.
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-acc-rev'), (tx) =>
        testDb.db.invitations.revoke(tx, invite.id),
      ),
      'CONFLICT',
    );
  });

  it('answers every bad token with the same NOT_FOUND', async () => {
    const { tenantA } = testDb;
    const acceptor = createInvitationAcceptor(testDb.db.runtimePool);
    const bad = (hash: string) =>
      acceptor.accept({
        tenant_id: tenantA.tenantId,
        token_sha256: hash,
        subject: 'bad-token-subject',
        email: null,
      });

    const unknown = await expectDomainError(bad(tokenHash('never-existed')), 'NOT_FOUND');
    expect(unknown.message).toBe('Invitation link is not valid.');

    const expired = await createInvite('tenantA', {
      email: 'expired-accept@example.test',
      roleId: tenantA.roleIds.member,
      token: 'expired-accept',
      expiresAt: pastExpiry(),
    });
    await expectDomainError(bad(tokenHash('expired-accept')), 'NOT_FOUND');
    expect((await invitationState(expired.id))?.accepted_at).toBeNull();

    const revoked = await createInvite('tenantA', {
      email: 'revoked-accept@example.test',
      roleId: tenantA.roleIds.member,
      token: 'revoked-accept',
    });
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'inv-bad-rev'), (tx) =>
      testDb.db.invitations.revoke(tx, revoked.id),
    );
    await expectDomainError(bad(tokenHash('revoked-accept')), 'NOT_FOUND');

    // The resolver directory hides unknown, expired and closed tokens alike.
    const resolverPool = new Pool({ connectionString: testDb.resolverUrl });
    try {
      const directory = createInvitationDirectory(resolverPool);
      expect(await directory.find(tokenHash('expired-accept'))).toBeNull();
      expect(await directory.find(tokenHash('revoked-accept'))).toBeNull();
      expect(await directory.find('not-hex')).toBeNull();
    } finally {
      await resolverPool.end();
    }
  });

  it('rejects a mismatched email claim with FORBIDDEN and accepts case-insensitive matches', async () => {
    const { tenantA } = testDb;
    const token = 'email-check';
    await createInvite('tenantA', {
      email: 'right@example.test',
      roleId: tenantA.roleIds.member,
      token,
    });
    const acceptor = createInvitationAcceptor(testDb.db.runtimePool);
    const hash = tokenHash(token);
    const base = {
      tenant_id: tenantA.tenantId,
      token_sha256: hash,
      subject: 'email-check-subject',
    };

    const forbidden = await expectDomainError(
      acceptor.accept({ ...base, email: 'wrong@example.test' }),
      'FORBIDDEN',
    );
    expect(forbidden.message).toContain('different email');

    // Case differs but the address is the same: allowed.
    const accepted = await acceptor.accept({ ...base, email: 'Right@Example.Test' });
    expect(accepted.role).toBe('member');
    expect(accepted.workspace_id).toBe(tenantA.tenantId);
  });

  it('returns success for an existing member in the same role and CONFLICT for another', async () => {
    const { tenantA, admin } = testDb;
    // A member created by hand, the way a previous accept would leave them.
    const memberId = await withGuc(admin, tenantA.tenantId, async () => {
      const { rows } = await admin.query<{ id: string }>(
        `INSERT INTO public.principals (tenant_id, subject, kind)
         VALUES ($1, 'existing-member-subject', 'user') RETURNING id`,
        [tenantA.tenantId],
      );
      const id = rows[0]?.id;
      if (id === undefined) throw new Error('principal insert returned no id');
      await admin.query(
        `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
         VALUES ($1, $2, $3)`,
        [tenantA.tenantId, id, tenantA.roleIds.member],
      );
      return id;
    });

    const sameRole = await createInvite('tenantA', {
      email: 'existing-member@example.test',
      roleId: tenantA.roleIds.member,
      token: 'same-role',
    });
    const acceptor = createInvitationAcceptor(testDb.db.runtimePool);
    const result = await acceptor.accept({
      tenant_id: tenantA.tenantId,
      token_sha256: tokenHash('same-role'),
      subject: 'existing-member-subject',
      email: 'existing-member@example.test',
    });
    expect(result).toEqual({ workspace_id: tenantA.tenantId, role: 'member' });
    // Success without changes: the invitation stays pending and unaccepted.
    expect((await invitationState(sameRole.id))?.accepted_at).toBeNull();

    // The still-pending invitation holds the email, so revoke it before
    // inviting the same person again with a different role.
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'same-role-rev'), (tx) =>
      testDb.db.invitations.revoke(tx, sameRole.id),
    );
    const otherRole = await createInvite('tenantA', {
      email: 'existing-member@example.test',
      roleId: tenantA.roleIds.viewer,
      token: 'other-role',
    });
    await expectDomainError(
      acceptor.accept({
        tenant_id: tenantA.tenantId,
        token_sha256: tokenHash('other-role'),
        subject: 'existing-member-subject',
        email: 'existing-member@example.test',
      }),
      'CONFLICT',
    );
    expect((await invitationState(otherRole.id))?.accepted_at).toBeNull();
    expect(memberId).toBeTruthy();
  });

  it('lets bc_resolver read the directory but not bc_runtime', async () => {
    const { tenantA } = testDb;
    const hash = tokenHash('grant-check');
    const invite = await createInvite('tenantA', {
      email: 'grant-check@example.test',
      roleId: tenantA.roleIds.member,
      token: 'grant-check',
    });

    const resolverPool = new Pool({ connectionString: testDb.resolverUrl });
    try {
      const found = await createInvitationDirectory(resolverPool).find(hash);
      expect(found?.tenant_id).toBe(tenantA.tenantId);
      expect(found?.invitation_id).toBe(invite.id);
    } finally {
      await resolverPool.end();
    }

    const runtime = new Client({ connectionString: testDb.runtimeUrl });
    await runtime.connect();
    try {
      await expect(
        runtime.query('SELECT token_sha256 FROM auth_private.invitation_directory LIMIT 1'),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await runtime.end();
    }
  });
});
