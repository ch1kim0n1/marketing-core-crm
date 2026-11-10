import { beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';

import { seedTenant, withTestDb, type SeededTenant, type TestDb } from './harness/index.ts';

async function contactTypeId(client: Client, tenantId: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM public.object_types WHERE tenant_id = $1 AND key = 'contact'`,
    [tenantId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('contact object type missing for tenant');
  return id;
}

async function insertContact(
  db: TestDb,
  tenant: SeededTenant,
  name: string,
): Promise<string> {
  return db.asTenant(tenant.tenantId, async (client) => {
    const typeId = await contactTypeId(client, tenant.tenantId);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.objects (tenant_id, type_id, data)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [tenant.tenantId, typeId, JSON.stringify({ name, email: `${name.toLowerCase()}@example.com` })],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('object insert returned no id');
    return id;
  });
}

describe('asTenant transactions', () => {
  let db: TestDb;

  beforeAll(async () => {
    db = await withTestDb();
  });

  it('commits writes that are then visible to the admin connection', async () => {
    const tenant = await seedTenant('tx-commit');
    const objectId = await insertContact(db, tenant, 'Committed');
    const { rows } = await db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.objects WHERE tenant_id = $1 AND id = $2',
      [tenant.tenantId, objectId],
    );
    expect(rows[0]?.n).toBe(1);
  });

  it('rolls back all writes when fn throws', async () => {
    const tenant = await seedTenant('tx-rollback');
    await expect(
      db.asTenant(tenant.tenantId, async (client) => {
        const typeId = await contactTypeId(client, tenant.tenantId);
        await client.query(
          `INSERT INTO public.objects (tenant_id, type_id, data)
           VALUES ($1, $2, $3::jsonb)`,
          [tenant.tenantId, typeId, JSON.stringify({ name: 'DoNotPersist' })],
        );
        throw new Error('deliberate failure');
      }),
    ).rejects.toThrow('deliberate failure');

    const { rows } = await db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.objects
       WHERE tenant_id = $1 AND data->>'name' = 'DoNotPersist'`,
      [tenant.tenantId],
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('rolls back when a statement fails mid-transaction', async () => {
    const tenant = await seedTenant('tx-sql-error');
    await expect(
      db.asTenant(tenant.tenantId, async (client) => {
        const typeId = await contactTypeId(client, tenant.tenantId);
        await client.query(
          `INSERT INTO public.objects (tenant_id, type_id, data)
           VALUES ($1, $2, $3::jsonb)`,
          [tenant.tenantId, typeId, JSON.stringify({ name: 'BeforeError' })],
        );
        await client.query('SELECT * FROM public.no_such_table');
      }),
    ).rejects.toThrow(/no_such_table/);

    const { rows } = await db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.objects
       WHERE tenant_id = $1 AND data->>'name' = 'BeforeError'`,
      [tenant.tenantId],
    );
    expect(rows[0]?.n).toBe(0);
  });
});
