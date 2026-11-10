import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { envOr, isMainModule, loadDotEnv } from './env.ts';
import { pgErrorCode, pgErrorMessage } from './tx.ts';

const DEV_ROLES_SQL_URL = new URL('../sql/dev-roles.sql', import.meta.url);

export const DEV_ROLE_NAMES = ['bc_migrator', 'bc_runtime', 'bc_resolver'] as const;

const ROLE_PASSWORD_ENV: Readonly<Record<(typeof DEV_ROLE_NAMES)[number], string>> = {
  bc_migrator: 'BC_MIGRATOR_PASSWORD',
  bc_runtime: 'BC_RUNTIME_PASSWORD',
  bc_resolver: 'BC_RESOLVER_PASSWORD',
};

function sqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export interface DevRolesResult {
  roles: string[];
}

function isRetryableRoleError(error: unknown): boolean {
  const code = pgErrorCode(error);
  if (code === '40001' || code === '42710') return true;
  return pgErrorMessage(error).includes('tuple concurrently updated');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Applies packages/db/sql/dev-roles.sql to the database in connectionString,
// then enforces role attributes and passwords from the environment. Runs as a
// superuser; intended once per database after db:migrate. Idempotent. Role
// rows are cluster-global, so concurrent applications (parallel test suites)
// can collide on pg_authid; serialization and duplicate-object errors are
// retried because every statement in the file is idempotent.
export async function applyDevRoles(
  options: { connectionString?: string } = {},
): Promise<DevRolesResult> {
  const connectionString = options.connectionString ?? envOr('MIGRATION_DATABASE_URL');
  const sql = await readFile(fileURLToPath(DEV_ROLES_SQL_URL), 'utf8');
  const maxAttempts = 5;
  for (let attempt = 1; ; attempt += 1) {
    const client = new Client({ connectionString });
    await client.connect();
    try {
      await client.query(sql);
      for (const role of DEV_ROLE_NAMES) {
        const password = envOr(ROLE_PASSWORD_ENV[role]);
        await client.query(
          `ALTER ROLE ${role} WITH LOGIN NOSUPERUSER NOBYPASSRLS ` +
            `NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD ${sqlLiteral(password)}`,
        );
      }
      return { roles: [...DEV_ROLE_NAMES] };
    } catch (error) {
      if (attempt >= maxAttempts || !isRetryableRoleError(error)) throw error;
      await sleep(50 * attempt);
    } finally {
      await client.end().catch(() => {});
    }
  }
}

if (isMainModule(import.meta.url)) {
  loadDotEnv();
  applyDevRoles()
    .then((result) => {
      console.log(`db:roles:dev applied roles=${result.roles.join(',')}`);
    })
    .catch((error: unknown) => {
      console.error(`db:roles:dev failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
