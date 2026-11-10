import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import { identityKey } from '@bc/domain';

import { envOr, isMainModule, loadDotEnv } from './env.ts';

const FIXTURE_URL = new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url);
const CRM_FIXTURE_URL = new URL('../../../tests/fixtures/crm-types.v1.json', import.meta.url);
const SEED_TENANTS = ['tenant-a', 'tenant-b'] as const;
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

interface ObjectTypesFixture {
  object_types: FixtureObjectType[];
  relation_types: FixtureRelationType[];
}

// principals.subject stores the OIDC identity_key, not a display name: the
// workspace_directory trigger copies it verbatim and the API resolver looks up
// the same hash. Dev seeds derive it from OIDC_ISSUER and a fixed synthetic
// sub so local logins can resolve these principals.
export function seedOwnerSubject(slug: string): string {
  return identityKey(envOr('OIDC_ISSUER'), `seed-owner-${slug}`);
}

function assertFixtureShape(value: unknown, label: string): ObjectTypesFixture {
  const parsed = value as ObjectTypesFixture;
  if (!Array.isArray(parsed.object_types) || !Array.isArray(parsed.relation_types)) {
    throw new Error(`${label} is missing object_types or relation_types arrays`);
  }
  return parsed;
}

// Seeds the base CRM object types plus the M5 CRM types (lead, pipeline,
// segment, view, campaign, activity) and their relation types. CRM relation
// types reference keys from both fixtures, so the maps are merged before
// insert. ON CONFLICT keeps reruns idempotent.
async function loadFixture(): Promise<ObjectTypesFixture> {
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

async function scalarId(
  client: Client,
  sql: string,
  params: unknown[],
  label: string,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  const id = rows[0]?.id;
  if (id === undefined) throw new Error(`Seed lookup failed for ${label}`);
  return id;
}

export interface SeedResult {
  tenants: { slug: string; id: string }[];
}

export async function runSeedSynthetic(
  options: { connectionString?: string } = {},
): Promise<SeedResult> {
  const connectionString = options.connectionString ?? envOr('MIGRATION_DATABASE_URL');
  const fixture = await loadFixture();
  const client = new Client({ connectionString });
  await client.connect();
  const tenants: { slug: string; id: string }[] = [];
  try {
    for (const slug of SEED_TENANTS) {
      await client.query('BEGIN');
      try {
        await client.query('INSERT INTO public.tenants (slug) VALUES ($1) ON CONFLICT (slug) DO NOTHING', [
          slug,
        ]);
        const tenantId = await scalarId(
          client,
          'SELECT id FROM public.tenants WHERE slug = $1',
          [slug],
          `tenant ${slug}`,
        );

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
          `role ${OWNER_ROLE} for ${slug}`,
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

        const subject = seedOwnerSubject(slug);
        await client.query(
          `INSERT INTO public.principals (tenant_id, subject, kind)
           VALUES ($1, $2, $3) ON CONFLICT (tenant_id, subject) DO NOTHING`,
          [tenantId, subject, OWNER_KIND],
        );
        const principalId = await scalarId(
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

        await client.query('COMMIT');
        tenants.push({ slug, id: tenantId });
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw new Error(`Seed failed for tenant ${slug}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await client.end();
  }
  return { tenants };
}

if (isMainModule(import.meta.url)) {
  loadDotEnv();
  runSeedSynthetic()
    .then((result) => {
      for (const tenant of result.tenants) {
        console.log(`db:seed:synthetic tenant slug=${tenant.slug} id=${tenant.id}`);
      }
    })
    .catch((error: unknown) => {
      console.error(`db:seed:synthetic failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
