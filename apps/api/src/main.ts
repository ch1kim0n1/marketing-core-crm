import { createRemoteJWKSet } from 'jose';

import { buildApp } from './app.ts';
import { createOidcVerifier } from './auth.ts';
import { createStaticTenantResolver, type StaticMembershipEntry } from './tenancy.ts';
import { createMemoryStore } from '../test/fakes/memory-store.ts';

// Dev entry point. Tenant resolution uses BC_DEV_MEMBERSHIPS, a JSON array of
// StaticMembershipEntry objects keyed by OIDC issuer + subject. Domain ports use
// the in-memory fake until M3 wires @bc/db. Unset or empty memberships deny every
// tenant request with 403.
function devMemberships(): StaticMembershipEntry[] {
  const raw = process.env.BC_DEV_MEMBERSHIPS;
  if (raw === undefined || raw.trim() === '') return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('BC_DEV_MEMBERSHIPS must be a JSON array');
  }
  return parsed as StaticMembershipEntry[];
}

const issuer = process.env.OIDC_ISSUER;
const audience = process.env.OIDC_AUDIENCE;
const jwksUri = process.env.OIDC_JWKS_URI;
if (issuer === undefined || audience === undefined || jwksUri === undefined) {
  throw new Error('OIDC_ISSUER, OIDC_AUDIENCE and OIDC_JWKS_URI are required');
}

const store = createMemoryStore();
const app = buildApp(
  {
    verifier: createOidcVerifier({
      jwks: createRemoteJWKSet(new URL(jwksUri)),
      issuer,
      audience,
    }),
    tenants: createStaticTenantResolver(devMemberships()),
    uow: store.uow,
    objectTypes: store.objectTypes,
    objects: store.objects,
    relations: store.relations,
    idempotency: store.idempotency,
    authorizer: store.authorizer,
    audit: store.audit,
  },
  { logger: true },
);

const port = Number(process.env.PORT ?? process.env.API_PORT ?? '3001');
await app.listen({ port, host: '0.0.0.0' });
