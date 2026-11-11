import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type {
  MemberAdminRepository,
  RoleRecord,
  StandardRoleName,
  TenantTx,
  WorkspaceMember,
} from '@bc/contracts';

import { appendAudit, asScopedTx } from '../tx.ts';

// Member administration (M11a contract section 2). A person holds exactly one
// membership per workspace; setRole replaces it and remove deletes it while
// revoking the keys and deactivating the webhooks that person created.
//
// Concurrency: every write path first takes FOR UPDATE locks on all owner
// membership rows of the tenant, in the same order, before touching the
// target's rows. Two concurrent owner demotions therefore serialize and the
// second one recounts owners after the first commits, so the last owner can
// never be removed by a race.

const STANDARD_ROLE_NAMES: readonly StandardRoleName[] = [
  'owner',
  'admin',
  'member',
  'viewer',
];

const ROLE_ORDER = `CASE r.name
  WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END`;

interface RoleRow {
  id: string;
  name: string;
}

interface MembershipRow {
  role_id: string;
  role_name: string;
}

interface MemberRow {
  principal_id: string;
  role: string;
  role_id: string;
  email: string | null;
  created_at: Date | string;
  capabilities: string[] | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toWorkspaceMember(row: MemberRow): WorkspaceMember {
  return {
    principal_id: row.principal_id,
    role: row.role,
    role_id: row.role_id,
    email: row.email,
    capabilities: row.capabilities ?? [],
    created_at: iso(row.created_at),
  };
}

// Locks every owner membership row of the tenant. Callers must run this before
// locking any other membership rows so concurrent member changes cannot
// deadlock and last-owner checks always see committed state.
async function lockOwnerMemberships(client: PoolClient, tenantId: string): Promise<string[]> {
  const { rows } = await client.query<{ principal_id: string }>(
    `SELECT m.principal_id
     FROM public.memberships m
     JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
     WHERE m.tenant_id = $1 AND r.name = 'owner'
     ORDER BY m.principal_id
     FOR UPDATE OF m`,
    [tenantId],
  );
  return rows.map((row) => row.principal_id);
}

async function lockMemberMemberships(
  client: PoolClient,
  tenantId: string,
  principalId: string,
): Promise<MembershipRow[]> {
  const { rows } = await client.query<MembershipRow>(
    `SELECT m.role_id, r.name AS role_name
     FROM public.memberships m
     JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
     WHERE m.tenant_id = $1 AND m.principal_id = $2
     ORDER BY r.name
     FOR UPDATE OF m`,
    [tenantId, principalId],
  );
  return rows;
}

async function loadMember(
  client: PoolClient,
  tenantId: string,
  principalId: string,
): Promise<WorkspaceMember | null> {
  const { rows } = await client.query<MemberRow>(
    `SELECT m.principal_id, r.name AS role, m.role_id, p.created_at,
            (SELECT i.email_normalized FROM public.workspace_invitations i
             WHERE i.tenant_id = $1 AND i.accepted_by = m.principal_id
             ORDER BY i.accepted_at DESC LIMIT 1) AS email,
            (SELECT array_agg(DISTINCT g.capability ORDER BY g.capability)
               FROM public.grants g
              WHERE g.tenant_id = m.tenant_id AND g.role_id = m.role_id) AS capabilities
     FROM public.memberships m
     JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
     JOIN public.principals p ON p.tenant_id = m.tenant_id AND p.id = m.principal_id
     WHERE m.tenant_id = $1 AND m.principal_id = $2`,
    [tenantId, principalId],
  );
  const row = rows[0];
  return row === undefined ? null : toWorkspaceMember(row);
}

function requireOwnerCapability(
  capabilities: ReadonlySet<string>,
  touchingOwner: boolean,
): void {
  if (touchingOwner && !capabilities.has('workspace:owner')) {
    throw new DomainError(
      'FORBIDDEN',
      'Only the workspace owner can grant or change the owner role',
    );
  }
}

function requireRemainingOwner(ownerPrincipalIds: readonly string[], principalId: string): void {
  const isOwner = ownerPrincipalIds.includes(principalId);
  const remaining = new Set(ownerPrincipalIds.filter((id) => id !== principalId));
  if (isOwner && remaining.size === 0) {
    throw new DomainError('CONFLICT', 'A workspace needs at least one owner.');
  }
}

export function createMemberAdminRepository(): MemberAdminRepository {
  return {
    async listRoles(tx: TenantTx): Promise<RoleRecord[]> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<RoleRow & { capabilities: string[] | null }>(
        `SELECT r.id, r.name,
                (SELECT array_agg(DISTINCT g.capability ORDER BY g.capability)
                   FROM public.grants g
                  WHERE g.tenant_id = r.tenant_id AND g.role_id = r.id) AS capabilities
         FROM public.roles r
         WHERE r.tenant_id = $1 AND r.name = ANY($2::text[])
         ORDER BY ${ROLE_ORDER}, r.name`,
        [scoped.tenantId, [...STANDARD_ROLE_NAMES]],
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name as StandardRoleName,
        capabilities: row.capabilities ?? [],
      }));
    },

    async setRole(tx, principalId, roleId): Promise<WorkspaceMember> {
      const scoped = asScopedTx(tx);
      const client = scoped.client;

      const ownerPrincipalIds = await lockOwnerMemberships(client, scoped.tenantId);

      const { rows: roleRows } = await client.query<RoleRow>(
        'SELECT id, name FROM public.roles WHERE tenant_id = $1 AND id = $2',
        [scoped.tenantId, roleId],
      );
      const role = roleRows[0];
      if (role === undefined) {
        throw new DomainError('NOT_FOUND', 'Role not found');
      }

      const memberships = await lockMemberMemberships(client, scoped.tenantId, principalId);
      if (memberships.length === 0) {
        throw new DomainError('NOT_FOUND', 'Member not found');
      }

      const currentIsOwner = memberships.some((row) => row.role_name === 'owner');
      const newIsOwner = role.name === 'owner';
      requireOwnerCapability(scoped.capabilities, newIsOwner || currentIsOwner);

      // Removing the last owner membership would leave the workspace with no
      // owner. ownerPrincipalIds was read under FOR UPDATE after the owner
      // lock, so a concurrent demotion cannot slip a stale count through.
      if (currentIsOwner && !newIsOwner) {
        requireRemainingOwner(ownerPrincipalIds, principalId);
      }

      await client.query(
        'DELETE FROM public.memberships WHERE tenant_id = $1 AND principal_id = $2',
        [scoped.tenantId, principalId],
      );
      await client.query(
        `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
         VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [scoped.tenantId, principalId, roleId],
      );

      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'member',
        targetId: principalId,
        before: { roles: memberships.map((row) => row.role_name).sort() },
        after: { role: role.name },
      });

      const member = await loadMember(client, scoped.tenantId, principalId);
      if (member === null) throw new Error('Member missing after role change');
      return member;
    },

    async remove(tx, principalId): Promise<{ api_keys_revoked: number; webhooks_deactivated: number }> {
      const scoped = asScopedTx(tx);
      const client = scoped.client;

      const ownerPrincipalIds = await lockOwnerMemberships(client, scoped.tenantId);

      const memberships = await lockMemberMemberships(client, scoped.tenantId, principalId);
      if (memberships.length === 0) {
        throw new DomainError('NOT_FOUND', 'Member not found');
      }

      const isOwner = memberships.some((row) => row.role_name === 'owner');
      requireOwnerCapability(scoped.capabilities, isOwner);
      if (isOwner) {
        requireRemainingOwner(ownerPrincipalIds, principalId);
      }

      await client.query(
        'DELETE FROM public.memberships WHERE tenant_id = $1 AND principal_id = $2',
        [scoped.tenantId, principalId],
      );
      const keys = await client.query(
        `UPDATE public.api_keys SET revoked_at = now()
         WHERE tenant_id = $1 AND principal_id = $2 AND revoked_at IS NULL`,
        [scoped.tenantId, principalId],
      );
      const hooks = await client.query(
        `UPDATE public.webhook_endpoints SET active = false, updated_at = now()
         WHERE tenant_id = $1 AND created_by = $2 AND active`,
        [scoped.tenantId, principalId],
      );
      const apiKeysRevoked = keys.rowCount ?? 0;
      const webhooksDeactivated = hooks.rowCount ?? 0;

      await appendAudit(scoped, {
        capability: 'workspace:admin',
        targetType: 'member',
        targetId: principalId,
        after: { api_keys_revoked: apiKeysRevoked, webhooks_deactivated: webhooksDeactivated },
      });

      return { api_keys_revoked: apiKeysRevoked, webhooks_deactivated: webhooksDeactivated };
    },
  };
}
