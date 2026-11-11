import type { PoolClient } from 'pg';

import type { AccessReader, TenantTx, WorkspaceMember } from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

interface MemberRow {
  principal_id: string;
  role: string;
  role_id: string;
  email: string | null;
  created_at: Date | string;
  capabilities: string[] | null;
}

function toWorkspaceMember(row: MemberRow): WorkspaceMember {
  return {
    principal_id: row.principal_id,
    role: row.role,
    role_id: row.role_id,
    email: row.email,
    capabilities: row.capabilities ?? [],
    created_at:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : new Date(row.created_at).toISOString(),
  };
}

// Read side of memberships, roles and grants for GET /v1/workspace/members.
// memberships has no created_at column, so the member timestamp is the
// principal's created_at. One row per (principal, role) membership; grants
// are aggregated per role so capabilities stay that role's distinct strings,
// sorted, with '*' preserved. subject and identity_key are never selected.
// Authorization (audit:read) is enforced by the caller before this runs.
export function createAccessReader(): AccessReader {
  return {
    async listMembers(tx: TenantTx): Promise<WorkspaceMember[]> {
      const scoped = asScopedTx(tx);
      const client: PoolClient = scoped.client;
      const { rows } = await client.query<MemberRow>(
        `SELECT m.principal_id, r.name AS role, m.role_id, p.created_at,
                (SELECT i.email_normalized FROM public.workspace_invitations i
                 WHERE i.tenant_id = $1 AND i.accepted_by = m.principal_id
                 ORDER BY i.accepted_at DESC LIMIT 1) AS email,
                array_agg(DISTINCT g.capability ORDER BY g.capability)
                  FILTER (WHERE g.capability IS NOT NULL) AS capabilities
         FROM public.memberships m
         JOIN public.roles r
           ON r.tenant_id = m.tenant_id AND r.id = m.role_id
         JOIN public.principals p
           ON p.tenant_id = m.tenant_id AND p.id = m.principal_id
         LEFT JOIN public.grants g
           ON g.tenant_id = m.tenant_id AND g.role_id = m.role_id
         WHERE m.tenant_id = $1
         GROUP BY m.principal_id, r.name, p.created_at, m.role_id
         ORDER BY p.created_at ASC, m.principal_id ASC, r.name ASC`,
        [scoped.tenantId],
      );
      return rows.map(toWorkspaceMember);
    },
  };
}
