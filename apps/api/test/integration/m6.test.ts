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
import { readZip } from '../../src/exports/zip.ts';
import { WORKSPACE_HEADER } from '../../src/tenancy.ts';

// M6 integration test against real Postgres and the in-memory artifact store.
// Requires db.access (AccessReader) and ArtifactStore.createDownloadUrl from
// the db lane; run only once packages/db exposes them (grep listMembers).

const ISSUER = 'http://localhost:58080/default';
const AUDIENCE = 'bc-dev';
const OBJECT_TYPE_KEYS = ['contact', 'company'];
const FIXTURE_PATH = new URL('../../../../tests/fixtures/object-types.v1.json', import.meta.url);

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

describe('assistant-export-members on Postgres', () => {
  let dbName = '';
  let admin: Client | null = null;
  let app: Awaited<ReturnType<typeof buildProductionApp>>['app'] | null = null;
  let artifacts: ReturnType<typeof createMemoryArtifactStore> | null = null;
  let signToken: ((sub: string) => Promise<string>) | null = null;
  let tenantAId = '';
  let tenantBId = '';
  const typeIds = new Map<string, string>();
  const relationTypeIds = new Map<string, string>();

  async function req(
    method: 'GET' | 'POST' | 'PATCH',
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

  async function ensureObjectTypes(): Promise<void> {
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
    for (const key of OBJECT_TYPE_KEYS) {
      if (published.has(key)) continue;
      const fixtureType = byKey.get(key);
      if (fixtureType === undefined) throw new Error(`fixture missing ${key}`);
      const created = await req(
        'POST',
        '/v1/object-types',
        token,
        tenantAId,
        { key, schema_json: fixtureType.schema_json },
        `type-${key}-${randomUUID()}`,
      );
      expect(created.statusCode).toBe(200);
      const draftId = created.json().data.id as string;
      const publishedRes = await req(
        'POST',
        `/v1/object-types/${draftId}/publish`,
        token,
        tenantAId,
        { expected_version: 1 },
        `type-pub-${key}-${randomUUID()}`,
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
  ): Promise<string> {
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
    return res.json().data.id as string;
  }

  beforeAll(async () => {
    const base = new URL(envOr('MIGRATION_DATABASE_URL'));
    const maintenanceUrl = urlForDatabase(base, 'postgres');
    dbName = `apim6_it_${randomBytes(4).toString('hex')}`;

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

      const relTypes = await admin.query<{ id: string; key: string }>(
        'SELECT id, key FROM public.relation_types WHERE tenant_id = $1',
        [tenantAId],
      );
      for (const row of relTypes.rows) relationTypeIds.set(row.key, row.id);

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

      artifacts = createMemoryArtifactStore();
      const production = buildProductionApp({
        env: {
          DATABASE_URL: urlForRole(base, 'bc_runtime', envOr('BC_RUNTIME_PASSWORD'), dbName),
          AUTH_RESOLVER_DATABASE_URL: urlForRole(
            base,
            'bc_resolver',
            envOr('BC_RESOLVER_PASSWORD'),
            dbName,
          ),
          MODEL_PROVIDER: 'none',
        },
        artifactStore: artifacts,
        verifier,
      });
      app = production.app;
      await ensureObjectTypes();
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

  it('exports two contacts and a company with a relation and reads manifest counts', async () => {
    const token = await ownerToken();
    const contactA = await createObject(token, tenantAId, 'contact', { name: 'it contact one' });
    await createObject(token, tenantAId, 'contact', { name: 'it contact two' });
    const company = await createObject(token, tenantAId, 'company', { name: 'it company' });
    const relationTypeId = relationTypeIds.get('contact_company');
    if (relationTypeId === undefined) throw new Error('contact_company relation type missing');

    const rel = await req(
      'POST',
      '/v1/relations',
      token,
      tenantAId,
      {
        relation_type_id: relationTypeId,
        source_id: contactA,
        target_id: company,
      },
      `rel-${randomUUID()}`,
    );
    expect(rel.statusCode).toBe(200);

    const created = await req(
      'POST',
      '/v1/exports',
      token,
      tenantAId,
      { format: 'jsonl', include_schema: true, include_relations: true },
      `exp-${randomUUID()}`,
    );
    expect(created.statusCode).toBe(200);
    const exportId = created.json().data.id as string;

    let state = '';
    for (let i = 0; i < 200 && state !== 'READY' && state !== 'FAILED'; i += 1) {
      const res = await req('GET', `/v1/exports/${exportId}`, token, tenantAId);
      expect(res.statusCode).toBe(200);
      state = res.json().data.state as string;
      if (state !== 'READY' && state !== 'FAILED') {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    expect(state).toBe('READY');

    if (artifacts === null) throw new Error('artifact store missing');
    const chunks: Uint8Array[] = [];
    for await (const chunk of artifacts.read(
      `tenant/${tenantAId}/exports/${exportId}/export.zip`,
    )) {
      chunks.push(chunk);
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const zip = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      zip.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const manifestEntry = readZip(zip).find((entry) => entry.name === 'manifest.json');
    expect(manifestEntry).toBeDefined();
    const manifest = JSON.parse(new TextDecoder().decode(manifestEntry?.bytes)) as {
      record_counts: Record<string, number>;
      relation_count: number;
      workspace_id: string;
    };
    expect(manifest.workspace_id).toBe(tenantAId);
    expect(manifest.record_counts.contact).toBe(2);
    expect(manifest.record_counts.company).toBe(1);
    expect(manifest.relation_count).toBe(1);
  }, 60_000);

  it('lists workspace members for two tenants without identity fields', async () => {
    const token = await ownerToken();
    const resA = await req('GET', '/v1/workspace/members', token, tenantAId);
    expect(resA.statusCode).toBe(200);
    const membersA = resA.json().data as Array<Record<string, unknown>>;
    expect(membersA.length).toBeGreaterThan(0);
    for (const member of membersA) {
      expect(Object.keys(member).sort()).toEqual([
        'capabilities',
        'created_at',
        'email',
        'principal_id',
        'role',
        'role_id',
      ]);
    }
    const rawA = JSON.stringify(resA.json());
    expect(rawA).not.toContain('identity_key');
    expect(rawA).not.toContain('subject');

    // Tenant A's owner is not a member of tenant B: no access at all.
    const denied = await req('GET', '/v1/workspace/members', token, tenantBId);
    expect(denied.statusCode).toBe(403);

    const tokenB = await signToken!('seed-owner-tenant-b');
    const resB = await req('GET', '/v1/workspace/members', tokenB, tenantBId);
    expect(resB.statusCode).toBe(200);
    const membersB = resB.json().data as Array<{ principal_id: string }>;
    const idsA = new Set(membersA.map((member) => member.principal_id));
    for (const member of membersB) {
      expect(idsA.has(member.principal_id)).toBe(false);
    }
  }, 60_000);

  it('keeps preferences per person and per workspace (M9)', async () => {
    const token = await ownerToken();
    const before = await req('GET', '/v1/me/preferences', token, tenantAId);
    expect(before.statusCode).toBe(200);
    expect(before.json().data).toEqual({ tour_seen_at: null, theme: null, text_size: null });

    const saved = await req('PATCH', '/v1/me/preferences', token, tenantAId, { tour_seen: true, theme: 'dark' });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().data.theme).toBe('dark');
    expect(typeof saved.json().data.tour_seen_at).toBe('string');

    const reread = await req('GET', '/v1/me/preferences', token, tenantAId);
    expect(reread.json().data.theme).toBe('dark');

    const tokenB = await signToken!('seed-owner-tenant-b');
    const other = await req('GET', '/v1/me/preferences', tokenB, tenantBId);
    expect(other.json().data).toEqual({ tour_seen_at: null, theme: null, text_size: null });
    const crossTenant = await req('GET', '/v1/me/preferences', token, tenantBId);
    expect(crossTenant.statusCode).toBe(403);
  }, 60_000);

  it('lets a new person create workspaces and keeps them apart (M8)', async () => {
    const newcomer = await signToken!('newcomer-m8');
    const stranger = await signToken!('stranger-m8');

    const none = await req('GET', '/v1/workspaces', newcomer, tenantAId);
    expect(none.statusCode).toBe(200);
    expect(none.json().data).toEqual([]);

    const bad = await req('POST', '/v1/workspaces', newcomer, tenantAId, { name: '' });
    expect(bad.statusCode).toBe(400);

    const created = await req('POST', '/v1/workspaces', newcomer, tenantAId, { name: '  Acme   Studio ' });
    expect(created.statusCode).toBe(201);
    const ws = created.json().data as { id: string; name: string };
    expect(ws.name).toBe('Acme Studio');

    const listed = await req('GET', '/v1/workspaces', newcomer, tenantAId);
    expect((listed.json().data as Array<{ id: string }>).map((w) => w.id)).toEqual([ws.id]);

    // The new owner can use the workspace at once, with every CRM type published.
    const types = await req('GET', '/v1/object-types?status=published', newcomer, ws.id);
    expect(types.statusCode).toBe(200);
    const keys = (types.json().data as Array<{ key: string }>).map((t) => t.key);
    for (const key of ['contact', 'company', 'deal', 'lead', 'pipeline', 'segment', 'campaign', 'activity']) {
      expect(keys).toContain(key);
    }
    const prefs = await req('GET', '/v1/me/preferences', newcomer, ws.id);
    expect(prefs.json().data.tour_seen_at).toBeNull();

    // Another person sees nothing and cannot use it.
    const strangerList = await req('GET', '/v1/workspaces', stranger, tenantAId);
    expect(strangerList.json().data).toEqual([]);
    const denied = await req('GET', '/v1/object-types', stranger, ws.id);
    expect(denied.statusCode).toBe(403);

    // At most three per person.
    expect((await req('POST', '/v1/workspaces', newcomer, tenantAId, { name: 'Two' })).statusCode).toBe(201);
    expect((await req('POST', '/v1/workspaces', newcomer, tenantAId, { name: 'Three' })).statusCode).toBe(201);
    const fourth = await req('POST', '/v1/workspaces', newcomer, tenantAId, { name: 'Four' });
    expect(fourth.statusCode).toBe(403);
    expect(fourth.json().error.code).toBe('FORBIDDEN');

    // No token, no list.
    const anon = await app!.inject({ method: 'GET', url: '/v1/workspaces' });
    expect(anon.statusCode).toBe(401);
  }, 60_000);
});
