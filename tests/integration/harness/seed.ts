// Tenant seeding for integration and security tests.
//
// seedTenant(slug) creates one tenant with an owner role, one principal, one
// membership, and the published object/relation types from
// tests/fixtures/object-types.v1.json, plus the M5 CRM types from
// tests/fixtures/crm-types.v1.json when options.crmTypes is true (pipeline,
// deal_contact and friends, needed by the M11b agent step tests). It mirrors packages/db/src/provision.ts but
// takes any slug and runs against a harness clone database. Writes go through
// the admin (migration role) connection with app.tenant_id set, matching the
// seed script's transaction shape.

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { withTestDb, type TestDb } from './database.ts';

const OBJECT_TYPES_URL = new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url);
const CRM_TYPES_URL = new URL('../../../tests/fixtures/crm-types.v1.json', import.meta.url);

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

interface ObjectTypesFixture {
  object_types: FixtureObjectType[];
  relation_types: FixtureRelationType[];
}

const fixturePromises = new Map<boolean, Promise<ObjectTypesFixture>>();

function loadObjectTypesFixture(withCrm: boolean): Promise<ObjectTypesFixture> {
  let promise = fixturePromises.get(withCrm);
  if (promise === undefined) {
    promise = Promise.all([
      readFile(fileURLToPath(OBJECT_TYPES_URL), 'utf8'),
      withCrm ? readFile(fileURLToPath(CRM_TYPES_URL), 'utf8') : Promise.resolve(null),
    ]).then(([base, crm]) => {
      const baseFixture = JSON.parse(base) as ObjectTypesFixture;
      if (crm === null) return baseFixture;
      const crmFixture = JSON.parse(crm) as ObjectTypesFixture;
      return {
        object_types: [...baseFixture.object_types, ...crmFixture.object_types],
        relation_types: [...baseFixture.relation_types, ...crmFixture.relation_types],
      };
    });
    fixturePromises.set(withCrm, promise);
  }
  return promise;
}

export interface SeededTenant {
  slug: string;
  tenantId: string;
  roleId: string;
  principalId: string;
  subject: string;
}

export interface SeedTenantOptions {
  /**
   * Value stored in principals.subject. Production stores the OIDC identity
   * key (identityKey(issuer, sub)); the default keeps the readable test
   * subject used with the static tenant resolver.
   */
  readonly subject?: string;
  /** Also seed the M5 CRM types (pipeline, deal_contact and friends). Off by default so older tests keep their three types. */
  readonly crmTypes?: boolean;
}

async function scalarId(
  client: TestDb['admin'],
  sql: string,
  params: unknown[],
  label: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`seed lookup failed for ${label}`);
  return id;
}

export async function seedTenant(
  slug: string,
  db?: TestDb,
  options?: SeedTenantOptions,
): Promise<SeededTenant> {
  const target = db ?? (await withTestDb());
  const fixture = await loadObjectTypesFixture(options?.crmTypes === true);
  const client = target.admin;

  let tenantId: string;
  let roleId: string;
  let principalId: string;
  const subject = options?.subject ?? `owner@${slug}.example`;

  await client.query('BEGIN');
  try {
    await client.query('INSERT INTO public.tenants (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING', [
      slug,
    ]);
    tenantId = await scalarId(
      client,
      'SELECT id FROM public.tenants WHERE slug = $1',
      [slug],
      `tenant ${slug}`,
    );
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);

    // M11a: the four standard roles (owner, admin, member, viewer) come from
    // the same SQL function provisioning uses. It runs inside the tenant
    // context set above and is idempotent.
    await client.query('SELECT public.seed_standard_roles($1)', [tenantId]);
    roleId = await scalarId(
      client,
      `SELECT id FROM public.roles WHERE tenant_id = $1 AND name = 'owner'`,
      [tenantId],
      `owner role for ${slug}`,
    );

    await client.query(
      `INSERT INTO public.principals (tenant_id, subject, kind)
       VALUES ($1, $2, 'user') ON CONFLICT (tenant_id, subject) DO NOTHING`,
      [tenantId, subject],
    );
    principalId = await scalarId(
      client,
      'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
      [tenantId, subject],
      `principal ${subject} for ${slug}`,
    );

    await client.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [tenantId, principalId, roleId],
    );

    // seed_standard_roles already gave the owner role the '*' grant, which
    // capabilitiesFromGrants expands to the full canonical set.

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
        `object type ${objectType.key}@${objectType.version} for ${slug}`,
      );
      typeIdByKey.set(objectType.key, typeId);
    }

    for (const relationType of fixture.relation_types) {
      const sourceTypeId = typeIdByKey.get(relationType.source_type);
      const targetTypeId = typeIdByKey.get(relationType.target_type);
      if (sourceTypeId === undefined || targetTypeId === undefined) {
        throw new Error(
          `relation type ${relationType.key} references unknown object type ` +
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

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw new Error(
      `seedTenant(${slug}) failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  return { slug, tenantId, roleId, principalId, subject };
}
