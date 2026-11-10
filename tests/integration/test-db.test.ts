import { readdirSync } from 'node:fs';

import { beforeAll, describe, expect, it } from 'vitest';

import { seedTenant, withTestDb, type TestDb } from './harness/index.ts';

const MIGRATIONS_DIR = new URL('../../packages/db/migrations/', import.meta.url);

describe('test database harness', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await withTestDb();
  });

  it('creates an isolated qa_it_ database migrated from the template', async () => {
    expect(db.name).toMatch(/^qa_it_[0-9a-f]{12}$/);
    const { rows } = await db.admin.query<{ filename: string }>(
      'SELECT filename FROM public.schema_migrations ORDER BY filename',
    );
    const expected = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    expect(expected.length).toBeGreaterThanOrEqual(4);
    expect(rows.map((row) => row.filename)).toEqual(expected);
  });

  it('connects the runtime client as bc_runtime', async () => {
    const { rows } = await db.runtime.query<{ current_user: string }>('SELECT current_user');
    expect(rows[0]?.current_user).toBe('bc_runtime');
  });

  it('seedTenant creates tenant, owner role, principal, membership and published types', async () => {
    const tenant = await seedTenant('harness-tenant');
    expect(tenant.tenantId).toMatch(/^[0-9a-f-]{36}$/);
    expect(tenant.subject).toBe('owner@harness-tenant.example');

    const types = await db.admin.query<{ key: string; status: string }>(
      'SELECT key, status FROM public.object_types WHERE tenant_id = $1 ORDER BY key',
      [tenant.tenantId],
    );
    expect(types.rows).toEqual([
      { key: 'company', status: 'published' },
      { key: 'contact', status: 'published' },
      { key: 'deal', status: 'published' },
    ]);

    const relations = await db.admin.query<{ key: string }>(
      'SELECT key FROM public.relation_types WHERE tenant_id = $1',
      [tenant.tenantId],
    );
    expect(relations.rows.map((row) => row.key)).toEqual(['contact_company']);

    const memberships = await db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.memberships WHERE tenant_id = $1',
      [tenant.tenantId],
    );
    expect(memberships.rows[0]?.n).toBe(1);
  });

  it('asTenant sets app.tenant_id for the transaction and clears it after', async () => {
    const tenant = await seedTenant('ctx-tenant');
    const inside = await db.asTenant(tenant.tenantId, async (client) => {
      const { rows } = await client.query<{ v: string | null }>(
        `SELECT current_setting('app.tenant_id', true) AS v`,
      );
      return rows[0]?.v ?? null;
    });
    expect(inside).toBe(tenant.tenantId);

    const { rows } = await db.runtime.query<{ v: string | null }>(
      `SELECT current_setting('app.tenant_id', true) AS v`,
    );
    // Unset or empty both resolve to NULL under the RLS policy's NULLIF guard.
    expect(rows[0]?.v).toBeFalsy();
  });
});
