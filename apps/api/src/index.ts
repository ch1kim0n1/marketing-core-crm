export const PACKAGE_NAME = '@bc/api';

export { buildApp, type BuildAppOptions } from './app.ts';
export type { ApiDeps } from './routes.ts';
export { computeIdentityKey } from './identity.ts';
export { createOidcVerifier, type OidcVerifierOptions, type TokenVerifier, type VerifiedIdentity } from './auth.ts';
export {
  createStaticTenantResolver,
  WORKSPACE_HEADER,
  type StaticMembershipEntry,
  type TenantMembership,
  type TenantResolver,
} from './tenancy.ts';
export type { AuditEvent, AuditReader } from '@bc/contracts';
