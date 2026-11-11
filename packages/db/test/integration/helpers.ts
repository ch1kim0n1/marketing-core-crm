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

// Integration tests run against the shared dev Postgres (pnpm dev:infra,
// port 54329). Each suite creates its own database named d10_* so lanes
// never touch business_core or each other's data, then drops it on teardown.

export interface TenantFixture {
  tenantId: string;
  principalId: string;
  roleId: string;
  typeIds: { contact: string; company: string; deal: string };
  relationTypeId: string;
}

export interface TestDb {
  name: string;
  superUrl: string;
  runtimeUrl: string;
  resolverUrl: string;
  migratorUrl: string;
  tenantA: TenantFixture;
  tenantB: TenantFixture;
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

async function loadTenantFixture(
  admin: Client,
  slug: 'tenant-a' | 'tenant-b',
): Promise<TenantFixture> {
  const tenantId = await scalarId(admin, 'SELECT id FROM public.tenants WHERE slug = $1', [slug], slug);
  const subject = seedOwnerSubject(slug);
  const principalId = await scalarId(
    admin,
    'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
    [tenantId, subject],
    `${slug} principal`,
  );
  const roleId = await scalarId(
    admin,
    `SELECT r.id FROM public.roles r
     JOIN public.memberships m ON m.tenant_id = r.tenant_id AND m.role_id = r.id
     WHERE r.tenant_id = $1 AND r.name = 'owner' AND m.principal_id = $2`,
    [tenantId, principalId],
    `${slug} owner role`,
  );
  const typeIds = {} as TenantFixture['typeIds'];
  for (const key of ['contact', 'company', 'deal'] as const) {
    typeIds[key] = await scalarId(
      admin,
      'SELECT id FROM public.object_types WHERE tenant_id = $1 AND key = $2 AND version = 1',
      [tenantId, key],
      `${slug} type ${key}`,
    );
  }
  const relationTypeId = await scalarId(
    admin,
    `SELECT rt.id FROM public.relation_types rt
     JOIN public.object_types st ON st.tenant_id = rt.tenant_id AND st.id = rt.source_type_id
     WHERE rt.tenant_id = $1 AND rt.key = 'contact_company' AND st.key = 'contact'`,
    [tenantId],
    `${slug} relation type`,
  );
  return { tenantId, principalId, roleId, typeIds, relationTypeId };
}

// The synthetic seed creates the owner role but no grants. Tests add one
// wildcard grant per owner role so withTenant derives the full capability set.
async function seedOwnerGrants(admin: Client, fixture: TenantFixture): Promise<void> {
  await admin.query('BEGIN');
  try {
    await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [fixture.tenantId]);
    await admin.query(
      `INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
       VALUES ($1, $2, '*', '*')`,
      [fixture.tenantId, fixture.roleId],
    );
    await admin.query('COMMIT');
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function setupTestDb(dbPrefix = 'd10_it_'): Promise<TestDb> {
  const base = new URL(envOr('MIGRATION_DATABASE_URL'));
  const maintenanceUrl = urlForDatabase(base, 'postgres');
  const dbName = `${dbPrefix}${randomBytes(4).toString('hex')}`;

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
      await seedOwnerGrants(admin, tenantA);
      await seedOwnerGrants(admin, tenantB);

      const runtimePassword = envOr('BC_RUNTIME_PASSWORD');
      const resolverPassword = envOr('BC_RESOLVER_PASSWORD');
      const migratorPassword = envOr('BC_MIGRATOR_PASSWORD');
      const db = createDb({
        databaseUrl: urlForRole(base, 'bc_runtime', runtimePassword, dbName),
      });
      const handle: TestDb = {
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

export function ctxFor(fixture: TenantFixture, requestId = 'test-request'): TenantContext {
  return {
    tenantId: fixture.tenantId,
    principalId: fixture.principalId,
    requestId,
    capabilities: new Set<Capability>(),
  };
}

// Runs fn inside a transaction on an arbitrary client with app.tenant_id set
// transaction-locally, for raw-SQL assertions that bypass the repositories.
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
