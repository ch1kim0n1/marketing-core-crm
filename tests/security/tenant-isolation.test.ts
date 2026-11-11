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

  it('hides M10 history, webhook delivery and settings rows across tenants', async () => {
    // Seed one row per new tenant table as tenant A, then prove tenant B's
    // RLS context sees none of them.
    await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows: versionRows } = await client.query<{ object_id: string }>(
        `INSERT INTO public.object_versions (tenant_id, object_id, version, data, change)
         VALUES ($1, $2, 1, '{"name":"Tenant A Contact"}'::jsonb, 'created')
         RETURNING object_id`,
        [tenantA.tenantId, contactA],
      );
      expect(versionRows).toHaveLength(1);

      const { rows: endpointRows } = await client.query<{ id: string }>(
        `INSERT INTO public.webhook_endpoints
           (tenant_id, url, event_types, signing_secret_sealed, created_by)
         VALUES ($1, 'https://hooks.example.com/x', '{object.updated}', 'sealed', $2)
         RETURNING id`,
        [tenantA.tenantId, tenantA.principalId],
      );
      const endpointId = endpointRows[0]?.id;
      expect(endpointId).toBeDefined();
      await client.query(
        `INSERT INTO public.webhook_deliveries (tenant_id, endpoint_id, event_type, payload)
         VALUES ($1, $2, 'object.updated', '{}'::jsonb)`,
        [tenantA.tenantId, endpointId],
      );

      await client.query(
        `INSERT INTO public.workspace_settings
           (tenant_id, model_provider, model_name, model_key_sealed, model_key_last4)
         VALUES ($1, 'openai', 'gpt-4.1-mini', 'v1.sealed', 'wxyz')`,
        [tenantA.tenantId],
      );
    });

    const countsA = await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows } = await client.query<{
        versions: number;
        deliveries: number;
        settings: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM public.object_versions) AS versions,
           (SELECT count(*)::int FROM public.webhook_deliveries) AS deliveries,
           (SELECT count(*)::int FROM public.workspace_settings) AS settings`,
      );
      return rows[0];
    });
    expect(countsA).toEqual({ versions: 1, deliveries: 1, settings: 1 });

    const countsB = await db.asTenant(tenantB.tenantId, async (client) => {
      const { rows } = await client.query<{
        versions: number;
        deliveries: number;
        settings: number;
      }>(
        `SELECT
           (SELECT count(*)::int FROM public.object_versions) AS versions,
           (SELECT count(*)::int FROM public.webhook_deliveries) AS deliveries,
           (SELECT count(*)::int FROM public.workspace_settings) AS settings`,
      );
      return rows[0];
    });
    expect(countsB).toEqual({ versions: 0, deliveries: 0, settings: 0 });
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
