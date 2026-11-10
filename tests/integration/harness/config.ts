// Environment resolution for the integration/security test harness.
// Dev defaults mirror .env.example; QA_ADMIN_DATABASE_URL overrides the admin
// (migration role) connection when set.

import { loadDotEnv } from '../../../packages/db/src/env.ts';

export type DevRoleName = 'bc_migrator' | 'bc_runtime' | 'bc_resolver';

const ROLE_ENV_VARS: Readonly<Record<DevRoleName, { env: string; devDefault: string }>> = {
  bc_migrator: { env: 'BC_MIGRATOR_PASSWORD', devDefault: 'bc-dev-migrator' },
  bc_runtime: { env: 'BC_RUNTIME_PASSWORD', devDefault: 'bc-dev-runtime' },
  bc_resolver: { env: 'BC_RESOLVER_PASSWORD', devDefault: 'bc-dev-resolver' },
};

let dotenvLoaded = false;

function ensureDotEnv(): void {
  if (!dotenvLoaded) {
    loadDotEnv();
    dotenvLoaded = true;
  }
}

export function adminDatabaseUrl(): string {
  ensureDotEnv();
  return (
    process.env.QA_ADMIN_DATABASE_URL ??
    process.env.MIGRATION_DATABASE_URL ??
    'postgres://postgres:postgres@localhost:54329/business_core'
  );
}

export function rolePassword(role: DevRoleName): string {
  ensureDotEnv();
  const spec = ROLE_ENV_VARS[role];
  return process.env[spec.env] ?? spec.devDefault;
}
