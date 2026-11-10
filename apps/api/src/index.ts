export const PACKAGE_NAME = '@bc/api';

export { buildApp, type BuildAppOptions } from './app.ts';
export { buildProductionApp, type ProductionApp, type ProductionAppOptions } from './main.ts';
export type { ApiDeps } from './routes.ts';
export { identityKey } from '@bc/domain';
export { createOidcVerifier, type OidcVerifierOptions, type TokenVerifier, type VerifiedIdentity } from './auth.ts';
export {
  createDirectoryTenantResolver,
  createStaticTenantResolver,
  WORKSPACE_HEADER,
  type DirectoryTenantResolver,
  type StaticMembershipEntry,
  type TenantMembership,
  type TenantResolver,
} from './tenancy.ts';
export type { AuditEvent, AuditReader } from '@bc/contracts';
