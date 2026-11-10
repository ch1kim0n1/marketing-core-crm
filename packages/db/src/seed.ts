import { Client } from 'pg';

import { identityKey } from '@bc/domain';

import { envOr, isMainModule, loadDotEnv } from './env.ts';
import { loadFixture, provisionTenantContent, scalarId } from './provision.ts';

const SEED_TENANTS = ['tenant-a', 'tenant-b'] as const;

// principals.subject stores the OIDC identity_key, not a display name: the
// workspace_directory trigger copies it verbatim and the API resolver looks up
// the same hash. Dev seeds derive it from OIDC_ISSUER and a fixed synthetic
// sub so local logins can resolve these principals.
export function seedOwnerSubject(slug: string): string {
  return identityKey(envOr('OIDC_ISSUER'), `seed-owner-${slug}`);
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

        await provisionTenantContent(client, tenantId, seedOwnerSubject(slug), fixture, slug);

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
