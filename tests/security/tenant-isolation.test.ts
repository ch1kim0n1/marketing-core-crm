import { beforeAll, describe, expect, it } from 'vitest';
import type { Client } from 'pg';

import {
  seedTenant,
  withTestDb,
  type SeededTenant,
  type TestDb,
} from '../integration/harness/index.ts';

async function typeId(client: Client, tenantId: string, key: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM public.object_types WHERE tenant_id = $1 AND key = $2',
    [tenantId, key],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`object type ${key} missing for tenant`);
  return id;
}

async function insertObject(
  db: TestDb,
  tenant: SeededTenant,
  typeKey: 'contact' | 'company',
  name: string,
): Promise<string> {
  return db.asTenant(tenant.tenantId, async (client) => {
    const objectTypeId = await typeId(client, tenant.tenantId, typeKey);
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.objects (tenant_id, type_id, data)
       VALUES ($1, $2, $3::jsonb) RETURNING id`,
      [tenant.tenantId, objectTypeId, JSON.stringify({ name })],
    );
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('object insert returned no id');
    return id;
  });
}

describe('tenant isolation under bc_runtime', () => {
  let db: TestDb;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;
  let contactA: string;
  let companyB: string;

  beforeAll(async () => {
    db = await withTestDb();
    tenantA = await seedTenant('sec-tenant-a');
    tenantB = await seedTenant('sec-tenant-b');
    contactA = await insertObject(db, tenantA, 'contact', 'Tenant A Contact');
    companyB = await insertObject(db, tenantB, 'company', 'Tenant B Company');
  });

  it('returns zero rows when app.tenant_id is not set', async () => {
    const { rows } = await db.runtime.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.objects',
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('shows only the current tenant rows under RLS', async () => {
    const seenA = await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM public.objects');
      return rows.map((row) => row.id);
    });
    expect(seenA).toEqual([contactA]);

    const seenB = await db.asTenant(tenantB.tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>('SELECT id FROM public.objects');
      return rows.map((row) => row.id);
    });
    expect(seenB).toEqual([companyB]);
  });

  it('hides another tenant object even when its id is known (IDOR)', async () => {
    const { rows } = await db.asTenant(tenantA.tenantId, (client) =>
      client.query<{ id: string }>('SELECT id FROM public.objects WHERE id = $1', [companyB]),
    );
    expect(rows).toEqual([]);
  });

  it('affects zero rows on cross-tenant UPDATE', async () => {
    const result = await db.asTenant(tenantA.tenantId, (client) =>
      client.query(`UPDATE public.objects SET data = '{"name":"hijacked"}'::jsonb WHERE id = $1`, [
        companyB,
      ]),
    );
    expect(result.rowCount).toBe(0);

    const { rows } = await db.asTenant(tenantB.tenantId, (client) =>
      client.query<{ data: { name: string } }>('SELECT data FROM public.objects WHERE id = $1', [
        companyB,
      ]),
    );
    expect(rows[0]?.data.name).toBe('Tenant B Company');
  });

  it('rejects a relation that crosses tenants', async () => {
    let message = '';
    try {
      await db.asTenant(tenantA.tenantId, async (client) => {
        const relationTypeId = (
          await client.query<{ id: string }>(
            `SELECT id FROM public.relation_types
             WHERE tenant_id = $1 AND key = 'contact_company'`,
            [tenantA.tenantId],
          )
        ).rows[0]?.id;
        if (relationTypeId === undefined) throw new Error('relation type missing');
        await client.query(
          `INSERT INTO public.object_relations
             (tenant_id, relation_type_id, source_id, target_id)
           VALUES ($1, $2, $3, $4)`,
          [tenantA.tenantId, relationTypeId, contactA, companyB],
        );
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    // RLS hides tenant B's object from tenant A, so the cardinality trigger or
    // the composite FK must reject the write. Either guard proves isolation.
    expect(message).toMatch(/Missing\/archived|endpoint type mismatch|foreign key|row-level security/i);
  });
});
