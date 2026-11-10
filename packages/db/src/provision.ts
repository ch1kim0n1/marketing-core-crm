import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type { Client, PoolClient } from 'pg';

const FIXTURE_URL = new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url);
const CRM_FIXTURE_URL = new URL('../../../tests/fixtures/crm-types.v1.json', import.meta.url);
const OWNER_ROLE = 'owner';
const OWNER_KIND = 'user';

interface FixtureObjectType {
  key: string;
  version: number;
  schema_json: Record<string, unknown>;
}

interface FixtureRelationType {
  key: string;
  source_type: string;
  target_type: string;
  cardinality: string;
  on_delete: string;
}

export interface ObjectTypesFixture {
  object_types: FixtureObjectType[];
  relation_types: FixtureRelationType[];
}

function assertFixtureShape(value: unknown, label: string): ObjectTypesFixture {
  const parsed = value as ObjectTypesFixture;
  if (!Array.isArray(parsed.object_types) || !Array.isArray(parsed.relation_types)) {
    throw new Error(`${label} is missing object_types or relation_types arrays`);
  }
  return parsed;
}

// The base CRM object types plus the M5 CRM types and their relation types. CRM relation
// types reference keys from both fixtures, so the maps are merged before insert.
export async function loadFixture(): Promise<ObjectTypesFixture> {
  const [base, crm] = await Promise.all([
    readFile(fileURLToPath(FIXTURE_URL), 'utf8'),
    readFile(fileURLToPath(CRM_FIXTURE_URL), 'utf8'),
  ]);
  const baseFixture = assertFixtureShape(JSON.parse(base), 'object-types.v1.json');
  const crmFixture = assertFixtureShape(JSON.parse(crm), 'crm-types.v1.json');
  return {
    object_types: [...baseFixture.object_types, ...crmFixture.object_types],
    relation_types: [...baseFixture.relation_types, ...crmFixture.relation_types],
  };
}

export async function scalarId(
  client: Client | PoolClient,
  sql: string,
  params: unknown[],
  label: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`Provision lookup failed for ${label}`);
  return id;
}

// Fills one tenant inside the caller's transaction: owner role with every capability, the
// owner principal and membership, and every published object and relation type. Idempotent.
// RLS is FORCED on tenant tables, so every write is scoped to this tenant first.
export async function provisionTenantContent(
  client: Client | PoolClient,
  tenantId: string,
  ownerSubject: string,
  fixture: ObjectTypesFixture,
  label = tenantId,
): Promise<void> {
  // RLS is FORCED on tenant tables: scope every tenant write to this tenant.
  await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

  await client.query(
    'INSERT INTO public.roles (tenant_id, name) VALUES ($1, $2) ON CONFLICT (tenant_id, name) DO NOTHING',
    [tenantId, OWNER_ROLE],
  );
  const roleId = await scalarId(
    client,
    'SELECT id FROM public.roles WHERE tenant_id = $1 AND name = $2',
    [tenantId, OWNER_ROLE],
    `role ${OWNER_ROLE} for ${label}`,
  );

  // Owner holds every capability. grants has no natural unique key, so
  // insert only when the owner role has no '*' grant yet (idempotent).
  await client.query(
    `INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
     SELECT $1, $2, '*', '*'
     WHERE NOT EXISTS (
       SELECT 1 FROM public.grants WHERE tenant_id = $1 AND role_id = $2 AND capability = '*'
     )`,
    [tenantId, roleId],
  );

  await client.query(
    `INSERT INTO public.principals (tenant_id, subject, kind)
     VALUES ($1, $2, $3) ON CONFLICT (tenant_id, subject) DO NOTHING`,
    [tenantId, ownerSubject, OWNER_KIND],
  );
  const principalId = await scalarId(
    client,
    'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
    [tenantId, ownerSubject],
    `principal ${ownerSubject} for ${label}`,
  );

  await client.query(
    `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [tenantId, principalId, roleId],
  );

  const typeIdByKey = new Map<string, string>();
  for (const objectType of fixture.object_types) {
    await client.query(
      `INSERT INTO public.object_types (tenant_id, key, version, schema_json, status)
       VALUES ($1, $2, $3, $4::jsonb, 'published')
       ON CONFLICT (tenant_id, key, version) DO NOTHING`,
      [tenantId, objectType.key, objectType.version, JSON.stringify(objectType.schema_json)],
    );
    const typeId = await scalarId(
      client,
      'SELECT id FROM public.object_types WHERE tenant_id = $1 AND key = $2 AND version = $3',
      [tenantId, objectType.key, objectType.version],
      `object type ${objectType.key}@${objectType.version} for ${label}`,
    );
    typeIdByKey.set(objectType.key, typeId);
  }

  for (const relationType of fixture.relation_types) {
    const sourceTypeId = typeIdByKey.get(relationType.source_type);
    const targetTypeId = typeIdByKey.get(relationType.target_type);
    if (sourceTypeId === undefined || targetTypeId === undefined) {
      throw new Error(
        `Relation type ${relationType.key} references unknown object type ` +
          `(${relationType.source_type} -> ${relationType.target_type})`,
      );
    }
    await client.query(
      `INSERT INTO public.relation_types
         (tenant_id, key, source_type_id, target_type_id, cardinality, on_delete)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (tenant_id, key) DO NOTHING`,
      [
        tenantId,
        relationType.key,
        sourceTypeId,
        targetTypeId,
        relationType.cardinality,
        relationType.on_delete,
      ],
    );
  }
}
