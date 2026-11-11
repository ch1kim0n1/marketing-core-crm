import { DomainError } from '@bc/contracts';
import type { Authorizer, Capability, TenantContext } from '@bc/contracts';

export const PACKAGE_NAME = '@bc/authz';

// Runtime list of canonical capabilities (engineering/canonical-contracts.md).
// Kept in sync with the Capability union in @bc/contracts by unit test.
export const ALL_CAPABILITIES: readonly Capability[] = [
  'schema:write',
  'object:read',
  'object:create',
  'object:update',
  'object:archive',
  'relation:create',
  'import:create',
  'import:approve',
  'import:execute',
  'audit:read',
  'agent:plan',
  'agent:execute',
  'workspace:admin',
  'workspace:owner',
];

const CAPABILITY_SET: ReadonlySet<string> = new Set(ALL_CAPABILITIES);

export function isCapability(value: string): value is Capability {
  return CAPABILITY_SET.has(value);
}

/** Grant row shape as stored in public.grants (only the fields needed here). */
export interface GrantRow {
  readonly capability: string;
  readonly resource_type?: string | null;
}

// Expands grant rows into the flat capability set carried by TenantContext.
// A grant with capability '*' expands to every capability; unknown capability
// strings are ignored because they cannot map to the canonical union.
// Resource type and conditions scoping is evaluated by callers that need it;
// the flat set intentionally carries capability presence only.
export function capabilitiesFromGrants(grants: readonly GrantRow[]): ReadonlySet<Capability> {
  const capabilities = new Set<Capability>();
  for (const grant of grants) {
    if (grant.capability === '*') {
      for (const capability of ALL_CAPABILITIES) {
        capabilities.add(capability);
      }
    } else if (isCapability(grant.capability)) {
      capabilities.add(grant.capability);
    }
  }
  return capabilities;
}

// Synchronous check against the verified TenantContext. The caller is
// responsible for loading ctx.capabilities from authoritative grants inside a
// tenant transaction; this object never queries the database itself.
export function createAuthorizer(): Authorizer {
  return {
    require(ctx: TenantContext, capability: Capability, resourceType: string): void {
      if (!ctx.capabilities.has(capability)) {
        throw new DomainError(
          'FORBIDDEN',
          `Missing capability ${capability} for ${resourceType}`,
        );
      }
    },
  };
}
