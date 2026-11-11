import { randomBytes } from 'node:crypto';

import { Client } from 'pg';

import type { Capability, TenantContext } from '@bc/contracts';

import {
  applyDevRoles,
  createDb,
  envOr,
  runMigrate,
  runSeedSynthetic,
  seedOwnerSubject,
  type DbHandle,
} from '../../src/index.ts';

// M11a integration tests run against the shared dev Postgres (pnpm dev:infra,
// port 54329). Each suite creates its own database named da_it_* so lanes
// never touch business_core or each other's data, then drops it on teardown.
// Same pattern as helpers.ts; the prefix is this lane's.

export interface M11aTenantFixture {
  tenantId: string;
  principalId: string;
  roleIds: { owner: string; admin: string; member: string; viewer: string };
}

export interface M11aTestDb {
  name: string;
  superUrl: string;
  runtimeUrl: string;
  resolverUrl: string;
  migratorUrl: string;
  tenantA: M11aTenantFixture;
  tenantB: M11aTenantFixture;
  db: DbHandle;
  admin: Client;
  close(): Promise<void>;
}

function urlForDatabase(base: URL, dbName: string): string {
  const url = new URL(base.toString());
  url.pathname = `/${dbName}`;
  return url.toString();
}

function urlForRole(base: URL, role: string, password: string, dbName: string): string {
  const url = new URL(base.toString());
  url.username = role;
  url.password = password;
  url.pathname = `/${dbName}`;
  return url.toString();
}

async function scalarId(
  client: Client,
  sql: string,
  params: unknown[],
  label: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`Fixture lookup failed for ${label}`);
  return id;
}

async function roleId(
  client: Client,
  tenantId: string,
  name: string,
): Promise<string> {
  return scalarId(
    client,
    'SELECT id FROM public.roles WHERE tenant_id = $1 AND name = $2',
    [tenantId, name],
    `role ${name}`,
  );
}

async function loadTenantFixture(
  admin: Client,
  slug: 'tenant-a' | 'tenant-b',
): Promise<M11aTenantFixture> {
  const tenantId = await scalarId(admin, 'SELECT id FROM public.tenants WHERE slug = $1', [slug], slug);
  const subject = seedOwnerSubject(slug);
  const principalId = await scalarId(
    admin,
    'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
    [tenantId, subject],
    `${slug} principal`,
  );
  return {
    tenantId,
    principalId,
    roleIds: {
      owner: await roleId(admin, tenantId, 'owner'),
      admin: await roleId(admin, tenantId, 'admin'),
      member: await roleId(admin, tenantId, 'member'),
      viewer: await roleId(admin, tenantId, 'viewer'),
    },
  };
}

export async function setupTestDb(): Promise<M11aTestDb> {
  const base = new URL(envOr('MIGRATION_DATABASE_URL'));
  const maintenanceUrl = urlForDatabase(base, 'postgres');
  const dbName = `da_it_${randomBytes(4).toString('hex')}`;

  const maintenance = new Client({ connectionString: maintenanceUrl });
  await maintenance.connect();
  try {
    await maintenance.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await maintenance.end();
  }

  const superUrl = urlForDatabase(base, dbName);
  try {
    await runMigrate({ connectionString: superUrl });
    await applyDevRoles({ connectionString: superUrl });

    const admin = new Client({ connectionString: superUrl });
    await admin.connect();
    try {
      await runSeedSynthetic({ connectionString: superUrl });
      const tenantA = await loadTenantFixture(admin, 'tenant-a');
      const tenantB = await loadTenantFixture(admin, 'tenant-b');

      const runtimePassword = envOr('BC_RUNTIME_PASSWORD');
      const resolverPassword = envOr('BC_RESOLVER_PASSWORD');
      const migratorPassword = envOr('BC_MIGRATOR_PASSWORD');
      const db = createDb({
        databaseUrl: urlForRole(base, 'bc_runtime', runtimePassword, dbName),
      });
      const handle: M11aTestDb = {
        name: dbName,
        superUrl,
        runtimeUrl: urlForRole(base, 'bc_runtime', runtimePassword, dbName),
        resolverUrl: urlForRole(base, 'bc_resolver', resolverPassword, dbName),
        migratorUrl: urlForRole(base, 'bc_migrator', migratorPassword, dbName),
        tenantA,
        tenantB,
        db,
        admin,
        async close() {
          await db.close();
          await admin.end();
          const dropper = new Client({ connectionString: maintenanceUrl });
          await dropper.connect();
          try {
            await dropper.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
          } finally {
            await dropper.end();
          }
        },
      };
      return handle;
    } catch (error) {
      await admin.end().catch(() => {});
      throw error;
    }
  } catch (error) {
    const dropper = new Client({ connectionString: maintenanceUrl });
    await dropper.connect();
    try {
      await dropper.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } finally {
      await dropper.end();
    }
    throw error;
  }
}

export function ctxFor(
  fixture: Pick<M11aTenantFixture, 'tenantId' | 'principalId'>,
  requestId = 'test-request',
): TenantContext {
  return {
    tenantId: fixture.tenantId,
    principalId: fixture.principalId,
    requestId,
    capabilities: new Set<Capability>(),
  };
}

// Runs fn inside a transaction on an arbitrary client with app.tenant_id set
// transaction-locally, for raw-SQL fixture writes and assertions.
export async function withGuc<T>(
  client: Client,
  tenantId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await client.query('BEGIN');
  try {
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn();
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}
