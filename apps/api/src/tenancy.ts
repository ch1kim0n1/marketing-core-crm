import type { Capability, Uuid } from '@bc/contracts';

import { computeIdentityKey } from './identity.ts';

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
    const identityKey = computeIdentityKey(entry.issuer, entry.subject);
    memberships.set(`${identityKey}|${entry.workspaceId}`, {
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
  };
}
