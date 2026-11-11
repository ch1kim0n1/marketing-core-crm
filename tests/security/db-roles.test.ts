import { beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';

import {
  roleConnectionString,
  seedTenant,
  withTestDb,
  type SeededTenant,
  type TestDb,
} from '../integration/harness/index.ts';

describe('dev database roles (contract db-roles)', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await withTestDb();
  });

  it('connects the runtime client as bc_runtime', async () => {
    const { rows } = await db.runtime.query<{ current_user: string }>('SELECT current_user');
    expect(rows[0]?.current_user).toBe('bc_runtime');
  });

  it('bc_runtime is neither superuser nor BYPASSRLS', async () => {
    const { rows } = await db.runtime.query<{
      rolsuper: boolean;
      rolbypassrls: boolean;
    }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'bc_runtime'`,
    );
    const role = rows[0];
    expect(role).toBeDefined();
    expect(role?.rolsuper).toBe(false);
    expect(role?.rolbypassrls).toBe(false);
  });

  it('bc_runtime cannot alter a row level security policy', async () => {
    await expect(
      db.runtime.query('ALTER POLICY tenant_isolation ON public.objects USING (true)'),
    ).rejects.toThrow(/must be owner|permission denied/i);
  });

  it('bc_runtime cannot disable row level security on a table', async () => {
    await expect(
      db.runtime.query('ALTER TABLE public.objects DISABLE ROW LEVEL SECURITY'),
    ).rejects.toThrow(/must be owner|permission denied/i);
  });

  it('bc_runtime cannot create tables in the public schema', async () => {
    await expect(
      db.runtime.query('CREATE TABLE public.qa_should_not_exist (id integer)'),
    ).rejects.toThrow(/permission denied/i);
  });

  it('bc_runtime cannot read auth_private.workspace_directory', async () => {
    await expect(
      db.runtime.query('SELECT * FROM auth_private.workspace_directory'),
    ).rejects.toThrow(/permission denied/i);
  });

  it('bc_runtime cannot read auth_private.api_key_directory', async () => {
    await expect(
      db.runtime.query('SELECT * FROM auth_private.api_key_directory'),
    ).rejects.toThrow(/permission denied/i);
  });

  it('catalog confirms bc_runtime has no auth_private privileges', async () => {
    const { rows } = await db.admin.query<{
      schema_usage: boolean;
      table_select: boolean;
      key_table_select: boolean;
    }>(
      `SELECT
         has_schema_privilege('bc_runtime', 'auth_private', 'USAGE') AS schema_usage,
         has_table_privilege('bc_runtime', 'auth_private.workspace_directory', 'SELECT') AS table_select,
         has_table_privilege('bc_runtime', 'auth_private.api_key_directory', 'SELECT') AS key_table_select`,
    );
    expect(rows[0]?.schema_usage).toBe(false);
    expect(rows[0]?.table_select).toBe(false);
    expect(rows[0]?.key_table_select).toBe(false);
  });

  it('bc_resolver reads workspace_directory but no domain tables', async () => {
    const tenant: SeededTenant = await seedTenant('resolver-tenant');
    const resolver = new Client({
      connectionString: roleConnectionString(db.name, 'bc_resolver'),
    });
    await resolver.connect();
    try {
      const { rows } = await resolver.query<{ identity_key: string; tenant_id: string }>(
        `SELECT identity_key, tenant_id::text AS tenant_id
         FROM auth_private.workspace_directory
         WHERE identity_key = $1`,
        [tenant.subject],
      );
      expect(rows).toEqual([{ identity_key: tenant.subject, tenant_id: tenant.tenantId }]);

      // The resolver reads the two private directories and nothing in public.
      await expect(
        resolver.query('SELECT key_id FROM auth_private.api_key_directory'),
      ).resolves.toBeDefined();
      await expect(resolver.query('SELECT * FROM public.objects')).rejects.toThrow(
        /permission denied/i,
      );
      await expect(resolver.query('SELECT * FROM public.api_keys')).rejects.toThrow(
        /permission denied/i,
      );
      await expect(resolver.query('SELECT * FROM public.workspace_settings')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await resolver.end();
    }
  });
});
