import { Pool } from 'pg';

import { identityKey } from '@bc/domain';
import type { ApiKeyDirectory, Capability, Uuid } from '@bc/contracts';

export const WORKSPACE_HEADER = 'x-workspace-id';

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export interface TenantMembership {
  readonly tenantId: Uuid;
  readonly principalId: Uuid;
  readonly capabilities: readonly Capability[];
}

// Resolves an authenticated identity plus a requested workspace to a membership.
// Returns null when the identity has no membership in that workspace. The real
// implementation queries the private workspace directory and then revalidates
// under RLS inside the tenant transaction (see domain-ports UnitOfWork).
export interface TenantResolver {
  resolve(identityKey: string, workspaceId: Uuid): Promise<TenantMembership | null>;
  /** Workspace ids this identity belongs to, newest first (contract v11). */
  listWorkspaceIds?(identityKey: string): Promise<Uuid[]>;
}

export interface StaticMembershipEntry {
  readonly issuer: string;
  readonly subject: string;
  readonly workspaceId: Uuid;
  readonly tenantId: Uuid;
  readonly principalId: Uuid;
  readonly capabilities: readonly Capability[];
}

// In-memory resolver for tests and local dev. Keyed by identity_key + workspace id.
export function createStaticTenantResolver(entries: readonly StaticMembershipEntry[] = []) {
  const memberships = new Map<string, TenantMembership>();
  const add = (entry: StaticMembershipEntry): void => {
    const key = identityKey(entry.issuer, entry.subject);
    memberships.set(`${key}|${entry.workspaceId}`, {
      tenantId: entry.tenantId,
      principalId: entry.principalId,
      capabilities: entry.capabilities,
    });
  };
  for (const entry of entries) add(entry);
  return {
    add,
    async resolve(identityKey: string, workspaceId: Uuid): Promise<TenantMembership | null> {
      return memberships.get(`${identityKey}|${workspaceId}`) ?? null;
    },
    async listWorkspaceIds(identityKey: string): Promise<Uuid[]> {
      return [...memberships.entries()]
        .filter(([key]) => key.startsWith(`${identityKey}|`))
        .map(([key]) => key.slice(identityKey.length + 1));
    },
  };
}

// The directory resolver's pool uses the bc_resolver role, which can also read
// auth_private.api_key_directory, so the same pool backs ApiKeyDirectory
// (contract v12 section 5) without a second connection pool.
export interface DirectoryTenantResolver extends TenantResolver, ApiKeyDirectory {
  /** The bc_resolver pool; also backs auth_private.invitation_directory (M11a). */
  readonly pool: Pool;
  close(): Promise<void>;
}

// Production resolver: auth_private.workspace_directory maps the verified
// identity_key plus requested tenant to the principal. The connection uses the
// bc_resolver role which can read only that table; capabilities are NOT looked
// up here because grants are re-loaded inside every tenant transaction by
// UnitOfWork.withTenant. Returns an empty capability list on purpose.
export function createDirectoryTenantResolver(config: {
  databaseUrl: string;
  poolMax?: number;
}): DirectoryTenantResolver {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    max: config.poolMax ?? 4,
  });
  return {
    pool,
    async resolve(identityKeyValue: string, workspaceId: Uuid): Promise<TenantMembership | null> {
      const { rows } = await pool.query<{
        tenant_id: string;
        principal_id: string;
      }>(
        `SELECT tenant_id, principal_id
         FROM auth_private.workspace_directory
         WHERE identity_key = $1 AND tenant_id = $2
         LIMIT 1`,
        [identityKeyValue, workspaceId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        tenantId: row.tenant_id,
        principalId: row.principal_id,
        capabilities: [],
      };
    },
    async listWorkspaceIds(identityKeyValue: string): Promise<Uuid[]> {
      const { rows } = await pool.query<{ tenant_id: string }>(
        `SELECT tenant_id FROM auth_private.workspace_directory
         WHERE identity_key = $1 ORDER BY created_at DESC, tenant_id ASC LIMIT 50`,
        [identityKeyValue],
      );
      return rows.map((row) => row.tenant_id);
    },
    async find(keyId: string) {
      const { rows } = await pool.query<{
        tenant_id: string;
        principal_id: string;
        secret_sha256: string;
        scope: 'read' | 'write';
        revoked_at: string | null;
      }>(
        `SELECT tenant_id, principal_id, secret_sha256, scope, revoked_at
         FROM auth_private.api_key_directory
         WHERE key_id = $1
         LIMIT 1`,
        [keyId],
      );
      const row = rows[0];
      if (row === undefined) return null;
      return {
        tenant_id: row.tenant_id,
        principal_id: row.principal_id,
        secret_sha256: row.secret_sha256,
        scope: row.scope,
        revoked_at: row.revoked_at,
      };
    },
    close: () => pool.end(),
  };
}
