// Test database lifecycle for the qa lane.
//
// One migrated template database (qa_template) is built once per test run from
// packages/db/migrations. Every test file clones it with
// CREATE DATABASE ... TEMPLATE into a qa_it_* database, connects as the
// least-privilege bc_runtime role for tenant work and as the migration role
// for setup/assertions, and drops the clone when the file finishes.
//
// Roles bc_migrator, bc_runtime and bc_resolver are cluster-global and are
// created here when missing, following contract db-roles, until
// `pnpm db:roles:dev` (packages/db/sql/dev-roles.sql, lane db) owns them.
// Passwords come from BC_*_PASSWORD env vars with dev defaults in .env.example.

import { randomBytes } from 'node:crypto';

import { afterAll } from 'vitest';
import { Client } from 'pg';

import { runMigrate } from '../../../packages/db/src/migrate.ts';
import { adminDatabaseUrl, rolePassword, type DevRoleName } from './config.ts';

export const TEMPLATE_DB = 'qa_template';
export const DB_PREFIX = 'qa_it_';
const TEMPLATE_LOCK_KEY = 727000001;

const DEV_ROLES: readonly DevRoleName[] = ['bc_migrator', 'bc_runtime', 'bc_resolver'];

function quoteIdent(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function urlForDb(adminUrl: string, dbName: string, role?: DevRoleName): string {
  const url = new URL(adminUrl);
  url.pathname = `/${dbName}`;
  if (role !== undefined) {
    url.username = role;
    url.password = rolePassword(role);
  }
  return url.toString();
}

// Roles are cluster-global. The harness creates them when missing and always
// re-asserts attributes and password, mirroring packages/db/src/dev-roles.ts,
// so test databases work before `pnpm db:roles:dev` is merged and stay correct
// if a role drifts. Passwords come from BC_*_PASSWORD env vars.
async function ensureDevRoles(admin: Client): Promise<void> {
  for (const role of DEV_ROLES) {
    const { rowCount } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
    if ((rowCount ?? 0) === 0) {
      await admin.query(
        `CREATE ROLE ${quoteIdent(role)} LOGIN NOSUPERUSER NOBYPASSRLS ` +
          'NOCREATEDB NOCREATEROLE NOREPLICATION',
      );
    }
    await admin.query(
      `ALTER ROLE ${quoteIdent(role)} WITH LOGIN NOSUPERUSER NOBYPASSRLS ` +
        `NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD ${quoteLiteral(rolePassword(role))}`,
    );
  }
}

// Tenant tables that get full DML for bc_runtime, mirroring the grant list in
// packages/db/sql/dev-roles.sql. tenants, audit_events and outbox_events get
// narrower grants below; schema_migrations stays migrator-only.
const RUNTIME_DML_TABLES = [
  'principals',
  'roles',
  'memberships',
  'grants',
  'object_types',
  'relation_types',
  'objects',
  'object_relations',
  'source_artifacts',
  'import_jobs',
  'mapping_revisions',
  'staging_rows',
  'import_batches',
  'agent_plans',
  'agent_approvals',
  'agent_executions',
  'agent_execution_steps',
  'compiled_import_plans',
  'import_validation_runs',
  'import_approvals',
  'source_row_lineage',
  'idempotency_keys',
  'workspace_invitations',
] as const;

async function applyRuntimeGrants(client: Client): Promise<void> {
  // Grants are per database, so they are applied inside the template and
  // inherited by every clone. Mirrors packages/db/sql/dev-roles.sql.
  const { rows } = await client.query<{ current_user: string }>('SELECT current_user');
  const owner = rows[0]?.current_user;
  if (owner === undefined) {
    throw new Error('cannot resolve current_user for default privileges');
  }
  // Revoke first so stale or broader grants cannot survive re-application.
  await client.query('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM bc_runtime');
  await client.query('GRANT USAGE ON SCHEMA public TO bc_runtime');
  await client.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${RUNTIME_DML_TABLES.map((t) => `public.${t}`).join(', ')} TO bc_runtime`,
  );
  await client.query('GRANT SELECT, INSERT, UPDATE ON public.tenants TO bc_runtime');
  await client.query('GRANT SELECT, INSERT ON public.audit_events TO bc_runtime');
  await client.query('GRANT SELECT, INSERT, UPDATE ON public.outbox_events TO bc_runtime');
  await client.query(
    `ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(owner)} IN SCHEMA public ` +
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO bc_runtime',
  );
  await client.query('GRANT USAGE ON SCHEMA auth_private TO bc_resolver');
  await client.query('GRANT SELECT ON auth_private.workspace_directory TO bc_resolver');
}

// Cluster-wide advisory lock serializes template creation/migration across the
// parallel vitest workers that share this Postgres server.
async function ensureTemplateReady(admin: Client): Promise<void> {
  await admin.query('SELECT pg_advisory_lock($1)', [TEMPLATE_LOCK_KEY]);
  try {
    await ensureDevRoles(admin);
    const { rowCount } = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      TEMPLATE_DB,
    ]);
    if ((rowCount ?? 0) === 0) {
      await admin.query(`CREATE DATABASE ${quoteIdent(TEMPLATE_DB)}`);
    }
    const templateUrl = urlForDb(adminDatabaseUrl(), TEMPLATE_DB);
    await runMigrate({ connectionString: templateUrl });
    const template = new Client({ connectionString: templateUrl });
    await template.connect();
    try {
      await applyRuntimeGrants(template);
    } finally {
      await template.end();
    }
  } finally {
    await admin.query('SELECT pg_advisory_unlock($1)', [TEMPLATE_LOCK_KEY]);
  }
}

export interface TestDb {
  /** Clone database name, always prefixed qa_it_. */
  readonly name: string;
  /** Connected as bc_runtime with no tenant context set. */
  readonly runtime: Client;
  /** Connected as the migration (superuser) role for setup and assertions. */
  readonly admin: Client;
  /**
   * Runs fn inside a transaction on the runtime connection with
   * app.tenant_id set via SET LOCAL semantics. Rolls back on throw.
   * Do not nest asTenant calls or issue BEGIN/COMMIT inside fn.
   */
  asTenant<T>(tenantId: string, fn: (client: Client) => Promise<T>): Promise<T>;
  /** Ends connections and drops the clone database. Idempotent. */
  close(): Promise<void>;
}

const openDatabases: TestDb[] = [];

afterAll(async () => {
  const pending = openDatabases.splice(0);
  await Promise.all(pending.map((db) => db.close().catch(() => {})));
});

/** Connection string for a dev role against a harness database (clone or template). */
export function roleConnectionString(dbName: string, role: DevRoleName): string {
  return urlForDb(adminDatabaseUrl(), dbName, role);
}

export async function createTestDb(): Promise<TestDb> {
  const adminUrl = adminDatabaseUrl();
  const setup = new Client({ connectionString: adminUrl });
  await setup.connect();
  let name: string;
  try {
    await ensureTemplateReady(setup);
    name = `${DB_PREFIX}${randomBytes(6).toString('hex')}`;
    await setup.query(`CREATE DATABASE ${quoteIdent(name)} TEMPLATE ${quoteIdent(TEMPLATE_DB)}`);
  } finally {
    await setup.end();
  }

  const runtime = new Client({
    connectionString: urlForDb(adminUrl, name, 'bc_runtime'),
  });
  const admin = new Client({ connectionString: urlForDb(adminUrl, name) });
  try {
    await Promise.all([runtime.connect(), admin.connect()]);
  } catch (error) {
    await Promise.allSettled([runtime.end(), admin.end()]);
    const maint = new Client({ connectionString: adminUrl });
    try {
      await maint.connect();
      await maint.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
    } catch {
      // Best effort cleanup; the connect error is what the caller needs.
    } finally {
      await maint.end().catch(() => {});
    }
    throw error;
  }

  let closed = false;
  const db: TestDb = {
    name,
    runtime,
    admin,
    async asTenant<T>(tenantId: string, fn: (client: Client) => Promise<T>): Promise<T> {
      await runtime.query('BEGIN');
      try {
        await runtime.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
        const result = await fn(runtime);
        await runtime.query('COMMIT');
        return result;
      } catch (error) {
        await runtime.query('ROLLBACK').catch(() => {});
        throw error;
      }
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await Promise.allSettled([runtime.end(), admin.end()]);
      const maint = new Client({ connectionString: adminUrl });
      await maint.connect();
      try {
        await maint.query(`DROP DATABASE IF EXISTS ${quoteIdent(name)} WITH (FORCE)`);
      } finally {
        await maint.end();
      }
    },
  };
  openDatabases.push(db);
  return db;
}

let sharedDb: Promise<TestDb> | undefined;

/**
 * Returns the per-test-file database, creating it on first call. The clone is
 * dropped automatically when the test file finishes (afterAll registered at
 * module load). Most test files want exactly one call in a beforeAll or in
 * each test; use createTestDb() for additional independent clones.
 */
export function withTestDb(): Promise<TestDb> {
  if (sharedDb === undefined) {
    const pending = createTestDb();
    sharedDb = pending;
    pending.catch(() => {
      if (sharedDb === pending) sharedDb = undefined;
    });
  }
  return sharedDb;
}
