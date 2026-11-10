import { randomBytes } from 'node:crypto';

import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { identityKey } from '@bc/domain';
import {
  applyDevRoles,
  createMemoryArtifactStore,
  envOr,
  runMigrate,
  runSeedSynthetic,
} from '@bc/db';

import { createOidcVerifier } from '../../src/auth.ts';
import { buildProductionApp } from '../../src/main.ts';
import { WORKSPACE_HEADER } from '../../src/tenancy.ts';

// Integration test against real Postgres (pnpm dev:infra). Creates a private
// apit_it_* database, migrates, applies dev roles, seeds synthetic tenants and
// drives buildProductionApp end to end: directory tenant resolution plus
// grant-derived capabilities. No mocks for db, resolver or authorizer.

const ISSUER = 'http://localhost:58080/default';
const AUDIENCE = 'bc-dev';
const NO_GRANT_SUB = 'no-grant-user';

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
  if (id === undefined) throw new Error(`Lookup failed for ${label}`);
  return id;
}

describe('directory tenant resolution and grant capabilities', () => {
  let dbName = '';
  let admin: Client | null = null;
  let app: Awaited<ReturnType<typeof buildProductionApp>>['app'] | null = null;
  let signToken: ((sub: string) => Promise<string>) | null = null;
  let tenantAId = '';
  let tenantBId = '';

  beforeAll(async () => {
    const base = new URL(envOr('MIGRATION_DATABASE_URL'));
    const maintenanceUrl = urlForDatabase(base, 'postgres');
    dbName = `apit_it_${randomBytes(4).toString('hex')}`;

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

      admin = new Client({ connectionString: superUrl });
      await admin.connect();
      await runSeedSynthetic({ connectionString: superUrl });

      tenantAId = await scalarId(admin, 'SELECT id FROM public.tenants WHERE slug = $1', ['tenant-a'], 'tenant-a');
      tenantBId = await scalarId(admin, 'SELECT id FROM public.tenants WHERE slug = $1', ['tenant-b'], 'tenant-b');

      // Wildcard grant for each seeded owner role, same as db integration tests.
      for (const tenantId of [tenantAId, tenantBId]) {
        await admin.query('BEGIN');
        try {
          await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
          const roleId = await scalarId(
            admin,
            `SELECT r.id FROM public.roles r
             JOIN public.memberships m ON m.tenant_id = r.tenant_id AND m.role_id = r.id
             WHERE r.tenant_id = $1 AND r.name = 'owner' LIMIT 1`,
            [tenantId],
            `owner role for ${tenantId}`,
          );
          await admin.query(
            `INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
             VALUES ($1, $2, '*', '*')`,
            [tenantId, roleId],
          );
          await admin.query('COMMIT');
        } catch (error) {
          await admin.query('ROLLBACK').catch(() => {});
          throw error;
        }
      }

      // A member with a role that has no grants: directory row exists via the
      // membership trigger, but withTenant derives an empty capability set.
      await admin.query('BEGIN');
      try {
        await admin.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantAId]);
        const noGrantSubject = identityKey(ISSUER, NO_GRANT_SUB);
        await admin.query(
          `INSERT INTO public.principals (tenant_id, subject, kind)
           VALUES ($1, $2, 'user') ON CONFLICT (tenant_id, subject) DO NOTHING`,
          [tenantAId, noGrantSubject],
        );
        const principalId = await scalarId(
          admin,
          'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
          [tenantAId, noGrantSubject],
          'no-grant principal',
        );
        await admin.query(
          `INSERT INTO public.roles (tenant_id, name) VALUES ($1, 'empty')
           ON CONFLICT (tenant_id, name) DO NOTHING`,
          [tenantAId],
        );
        const roleId = await scalarId(
          admin,
          `SELECT id FROM public.roles WHERE tenant_id = $1 AND name = 'empty'`,
          [tenantAId],
          'empty role',
        );
        await admin.query(
          `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [tenantAId, principalId, roleId],
        );
        await admin.query('COMMIT');
      } catch (error) {
        await admin.query('ROLLBACK').catch(() => {});
        throw error;
      }

      const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
      const jwk = await exportJWK(publicKey);
      jwk.kid = 'itest-key';
      jwk.alg = 'RS256';
      jwk.use = 'sig';
      const verifier = createOidcVerifier({
        jwks: createLocalJWKSet({ keys: [jwk] }),
        issuer: ISSUER,
        audience: AUDIENCE,
      });
      signToken = async (sub: string) =>
        new SignJWT({})
          .setProtectedHeader({ alg: 'RS256', kid: 'itest-key' })
          .setIssuer(ISSUER)
          .setAudience(AUDIENCE)
          .setSubject(sub)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(privateKey);

      const production = buildProductionApp({
        env: {
          DATABASE_URL: urlForRole(base, 'bc_runtime', envOr('BC_RUNTIME_PASSWORD'), dbName),
          AUTH_RESOLVER_DATABASE_URL: urlForRole(
            base,
            'bc_resolver',
            envOr('BC_RESOLVER_PASSWORD'),
            dbName,
          ),
        },
        artifactStore: createMemoryArtifactStore(),
        verifier,
      });
      app = production.app;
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
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await admin?.end();
    if (dbName !== '') {
      const base = new URL(envOr('MIGRATION_DATABASE_URL'));
      const dropper = new Client({ connectionString: urlForDatabase(base, 'postgres') });
      await dropper.connect();
      try {
        await dropper.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      } finally {
        await dropper.end();
      }
    }
  }, 60_000);

  function get(path: string, token: string, workspace: string) {
    if (app === null || signToken === null) throw new Error('test app not ready');
    return app.inject({
      method: 'GET',
      url: path,
      headers: {
        authorization: `Bearer ${token}`,
        [WORKSPACE_HEADER]: workspace,
      },
    });
  }

  it('returns 200 for the seeded owner on its own tenant', async () => {
    const token = await signToken!('seed-owner-tenant-a');
    const res = await get('/v1/object-types', token, tenantAId);
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Array<{ key: string }>;
    expect(data.length).toBeGreaterThan(0);
    expect(data.map((type) => type.key)).toContain('contact');
  });

  it('denies the seeded owner on the other tenant workspace', async () => {
    const token = await signToken!('seed-owner-tenant-a');
    const res = await get('/v1/object-types', token, tenantBId);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('returns 403 when the principal has a membership but no grants', async () => {
    const token = await signToken!(NO_GRANT_SUB);
    const res = await get('/v1/object-types', token, tenantAId);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('returns 401 without a bearer token', async () => {
    if (app === null) throw new Error('test app not ready');
    const res = await app.inject({
      method: 'GET',
      url: '/v1/object-types',
      headers: { [WORKSPACE_HEADER]: tenantAId },
    });
    expect(res.statusCode).toBe(401);
  });
});
