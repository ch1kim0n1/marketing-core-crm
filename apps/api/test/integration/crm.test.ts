import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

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

// CRM integration test against real Postgres. Requires ObjectRepository.count
// and aggregate in @bc/db; run only when the db lane has landed them.

const ISSUER = 'http://localhost:58080/default';
const AUDIENCE = 'bc-dev';
const CRM_TYPE_KEYS = ['lead', 'pipeline', 'segment', 'view', 'campaign', 'activity'];
const FIXTURE_PATH = new URL('../../../../tests/fixtures/crm-types.v1.json', import.meta.url);

interface FixtureType {
  readonly key: string;
  readonly version: number;
  readonly schema_json: Record<string, unknown>;
}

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

describe('crm endpoints on Postgres', () => {
  let dbName = '';
  let admin: Client | null = null;
  let app: Awaited<ReturnType<typeof buildProductionApp>>['app'] | null = null;
  let signToken: ((sub: string) => Promise<string>) | null = null;
  let tenantAId = '';
  let tenantBId = '';
  const typeIds = new Map<string, string>();

  async function req(
    method: 'GET' | 'POST',
    path: string,
    token: string,
    workspace: string,
    body?: unknown,
    idempotencyKey?: string,
  ) {
    if (app === null) throw new Error('test app not ready');
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      [WORKSPACE_HEADER]: workspace,
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idempotencyKey !== undefined) headers['idempotency-key'] = idempotencyKey;
    return app.inject({
      method,
      url: path,
      headers,
      ...(body !== undefined ? { payload: JSON.stringify(body) } : {}),
    });
  }

  async function ownerToken(): Promise<string> {
    return signToken!('seed-owner-tenant-a');
  }

  async function ensureCrmTypes(): Promise<void> {
    const token = await ownerToken();
    const list = await req('GET', '/v1/object-types?status=published', token, tenantAId);
    expect(list.statusCode).toBe(200);
    const published = new Set(
      (list.json().data as Array<{ key: string }>).map((type) => type.key),
    );
    const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as {
      object_types: FixtureType[];
    };
    const byKey = new Map(fixture.object_types.map((type) => [type.key, type]));
    for (const key of CRM_TYPE_KEYS) {
      if (published.has(key)) continue;
      const fixtureType = byKey.get(key);
      if (fixtureType === undefined) throw new Error(`fixture missing ${key}`);
      const created = await req(
        'POST',
        '/v1/object-types',
        token,
        tenantAId,
        { key, schema_json: fixtureType.schema_json },
        `crm-type-${key}-${randomUUID()}`,
      );
      expect(created.statusCode).toBe(200);
      const draftId = created.json().data.id as string;
      const publishedRes = await req(
        'POST',
        `/v1/object-types/${draftId}/publish`,
        token,
        tenantAId,
        { expected_version: 1 },
        `crm-type-pub-${key}-${randomUUID()}`,
      );
      expect(publishedRes.statusCode).toBe(200);
    }
    const relist = await req('GET', '/v1/object-types?status=published', token, tenantAId);
    for (const type of relist.json().data as Array<{ id: string; key: string }>) {
      if (!typeIds.has(type.key)) typeIds.set(type.key, type.id);
    }
  }

  async function createObject(
    token: string,
    workspace: string,
    typeKey: string,
    data: Record<string, unknown>,
  ): Promise<{ id: string; version: number }> {
    const typeId = typeIds.get(typeKey);
    if (typeId === undefined) throw new Error(`type ${typeKey} not seeded`);
    const res = await req(
      'POST',
      '/v1/objects',
      token,
      workspace,
      { type_id: typeId, data },
      `obj-${randomUUID()}`,
    );
    expect(res.statusCode).toBe(200);
    const record = res.json().data;
    return { id: record.id, version: record.version };
  }

  beforeAll(async () => {
    const base = new URL(envOr('MIGRATION_DATABASE_URL'));
    const maintenanceUrl = urlForDatabase(base, 'postgres');
    dbName = `apitcrm_it_${randomBytes(4).toString('hex')}`;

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

      tenantAId = await scalarId(
        admin,
        'SELECT id FROM public.tenants WHERE slug = $1',
        ['tenant-a'],
        'tenant-a',
      );
      tenantBId = await scalarId(
        admin,
        'SELECT id FROM public.tenants WHERE slug = $1',
        ['tenant-b'],
        'tenant-b',
      );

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
      await ensureCrmTypes();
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

  it('returns 409 with the current object on a stale transition', async () => {
    const token = await ownerToken();
    const pipeline = await req(
      'POST',
      '/v1/crm/pipelines',
      token,
      tenantAId,
      {
        name: 'Sales',
        stages: [
          { key: 'lead', name: 'Lead', position: 1 },
          { key: 'won', name: 'Won', position: 2 },
        ],
      },
      `pipe-${randomUUID()}`,
    );
    expect(pipeline.statusCode).toBe(200);
    const deal = await createObject(token, tenantAId, 'deal', {
      title: 'Deal',
      currency: 'USD',
      stage: 'lead',
    });
    const first = await req(
      'POST',
      `/v1/crm/deals/${deal.id}/transition`,
      token,
      tenantAId,
      { to_stage: 'won', expected_version: 1 },
      `tr-${randomUUID()}`,
    );
    expect(first.statusCode).toBe(200);
    const stale = await req(
      'POST',
      `/v1/crm/deals/${deal.id}/transition`,
      token,
      tenantAId,
      { to_stage: 'lead', expected_version: 1 },
      `tr-${randomUUID()}`,
    );
    expect(stale.statusCode).toBe(409);
    const details = stale.json().error.details as { current: { id: string; version: number } };
    expect(details.current.id).toBe(deal.id);
    expect(details.current.version).toBe(2);
  });

  it('counts segment members and pages them', async () => {
    const token = await ownerToken();
    await createObject(token, tenantAId, 'contact', { name: 'Match A', lifecycle_stage: 'customer' });
    await createObject(token, tenantAId, 'contact', { name: 'Match B', lifecycle_stage: 'customer' });
    await createObject(token, tenantAId, 'contact', { name: 'Skip', lifecycle_stage: 'lead' });
    const segment = await req(
      'POST',
      '/v1/crm/segments',
      token,
      tenantAId,
      {
        name: 'Customers',
        filter_ast: {
          op: 'and',
          clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'customer' }],
        },
      },
      `seg-${randomUUID()}`,
    );
    expect(segment.statusCode).toBe(200);
    expect(segment.json().data.member_count).toBe(2);
    const members = await req(
      'GET',
      `/v1/crm/segments/${segment.json().data.id}/members`,
      token,
      tenantAId,
    );
    expect(members.statusCode).toBe(200);
    const rows = members.json().data as Array<{ data: { name: string } }>;
    expect(rows.map((row) => row.data.name).sort()).toEqual(['Match A', 'Match B']);
  });

  it('computes metrics from stored objects', async () => {
    const token = await ownerToken();
    await createObject(token, tenantAId, 'deal', {
      title: 'Open',
      currency: 'USD',
      stage: 'lead',
      amount_minor: 700,
    });
    await createObject(token, tenantAId, 'deal', {
      title: 'Won',
      currency: 'USD',
      stage: 'won',
      amount_minor: 300,
    });
    const open = await req(
      'GET',
      '/v1/crm/metrics?metric=deals_open_count',
      token,
      tenantAId,
    );
    expect(open.statusCode).toBe(200);
    expect(open.json().data.value).toBeGreaterThanOrEqual(1);
    const value = await req(
      'GET',
      '/v1/crm/metrics?metric=deals_won_value_minor',
      token,
      tenantAId,
    );
    expect(value.statusCode).toBe(200);
    expect(value.json().data.unit).toBe('minor_currency');
    expect(value.json().data.value).toBeGreaterThanOrEqual(300);
  });

  it('isolates tenants: B cannot read A segment members or transition A deal', async () => {
    const tokenA = await ownerToken();
    const tokenB = await signToken!('seed-owner-tenant-b');
    const segment = await req(
      'POST',
      '/v1/crm/segments',
      tokenA,
      tenantAId,
      { name: 'A segment', filter_ast: { op: 'and', clauses: [] } },
      `seg-${randomUUID()}`,
    );
    expect(segment.statusCode).toBe(200);
    const members = await req(
      'GET',
      `/v1/crm/segments/${segment.json().data.id}/members`,
      tokenB,
      tenantBId,
    );
    expect(members.statusCode).toBe(404);

    const deal = await createObject(tokenA, tenantAId, 'deal', {
      title: 'A deal',
      currency: 'USD',
    });
    const transition = await req(
      'POST',
      `/v1/crm/deals/${deal.id}/transition`,
      tokenB,
      tenantBId,
      { to_stage: 'won', expected_version: 1 },
      `tr-${randomUUID()}`,
    );
    expect(transition.statusCode).toBe(404);
  });
});
