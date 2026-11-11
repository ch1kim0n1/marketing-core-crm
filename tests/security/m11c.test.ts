import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  seedTenant,
  withTestDb,
  type SeededTenant,
  type TestDb,
} from '../integration/harness/index.ts';

// M11c database security (contract v15): the connector tables keep tenant RLS
// like every other tenant table, connector_oauth_states stores only the sha256
// of the state, worker_private.connector_queue carries ids only, and
// purge_tenant removes connector rows and queue rows with the workspace.
// Token sealing and API key refusal are covered end to end in
// tests/integration/m11c.test.ts.

const TENANT_TABLES = [
  'connector_accounts',
  'connector_oauth_states',
  'connector_sync_runs',
  'diagnostic_snapshots',
] as const;

async function insertAccount(
  db: TestDb,
  tenant: SeededTenant,
  provider: 'hubspot' | 'pipedrive',
): Promise<string> {
  const { rows } = await db.admin.query<{ id: string }>(
    `INSERT INTO public.connector_accounts
       (tenant_id, provider, status, display_name, scopes, access_token_sealed,
        refresh_token_sealed, token_expires_at, api_base, connected_by)
     VALUES ($1, $2, 'connected', 'sec example', '{read}', 'sealed-access',
             'sealed-refresh', now() + interval '1 hour',
             $3, $4)
     RETURNING id::text AS id`,
    [
      tenant.tenantId,
      provider,
      provider === 'pipedrive' ? 'https://sec.pipedrive.com' : null,
      tenant.principalId,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('connector account insert returned no id');
  return id;
}

async function insertRun(db: TestDb, tenant: SeededTenant, accountId: string): Promise<string> {
  const { rows } = await db.admin.query<{ id: string }>(
    `INSERT INTO public.connector_sync_runs
       (tenant_id, account_id, provider, state, requested_by)
     VALUES ($1, $2, 'hubspot', 'DONE', $3)
     RETURNING id::text AS id`,
    [tenant.tenantId, accountId, tenant.principalId],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('connector run insert returned no id');
  return id;
}

describe('m11c connector tables', () => {
  let db: TestDb;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;
  let accountA: string;
  let runA: string;

  beforeAll(async () => {
    db = await withTestDb();
    tenantA = await seedTenant('sec-m11c-a');
    tenantB = await seedTenant('sec-m11c-b');

    accountA = await insertAccount(db, tenantA, 'hubspot');
    runA = await insertRun(db, tenantA, accountA);
    await db.admin.query(
      `INSERT INTO public.connector_oauth_states
         (state_sha256, tenant_id, principal_id, provider, expires_at)
       VALUES ($1, $2, $3, 'hubspot', now() + interval '10 minutes')`,
      [createHash('sha256').update('sec-m11c-state').digest('hex'), tenantA.tenantId, tenantA.principalId],
    );
    await db.admin.query(
      `INSERT INTO public.diagnostic_snapshots (tenant_id, created_by, overall_level, areas)
       VALUES ($1, $2, 3, '{"data_quality": 3}'::jsonb)`,
      [tenantA.tenantId, tenantA.principalId],
    );
    await db.admin.query(
      `INSERT INTO worker_private.connector_queue (run_id, tenant_id, principal_id)
       VALUES ($1, $2, $3)`,
      [runA, tenantA.tenantId, tenantA.principalId],
    );
  });

  afterAll(async () => {
    await db.close();
  });

  it('hides connector rows from the other tenant and from no context', async () => {
    for (const table of TENANT_TABLES) {
      const countB = await db.asTenant(tenantB.tenantId, async (client) => {
        const { rows } = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM public.${table}`,
        );
        return rows[0]?.n;
      });
      expect(countB, `${table} visible to tenant B`).toBe(0);

      const { rows } = await db.runtime.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${table}`,
      );
      expect(rows[0]?.n, `${table} visible without tenant context`).toBe(0);
    }

    const countA = await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM public.connector_accounts',
      );
      return rows[0]?.n;
    });
    expect(countA).toBe(1);
  });

  it('stores only the sha256 of an oauth state and rejects anything else', async () => {
    const { rows: columns } = await db.admin.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'connector_oauth_states'
       ORDER BY ordinal_position`,
    );
    expect(columns.map((row) => row.column_name)).toEqual([
      'state_sha256',
      'tenant_id',
      'principal_id',
      'provider',
      'expires_at',
      'used_at',
      'created_at',
    ]);

    // The stored value is 64 lowercase hex and never the raw state.
    const { rows: states } = await db.admin.query<{ state_sha256: string }>(
      'SELECT state_sha256 FROM public.connector_oauth_states WHERE tenant_id = $1',
      [tenantA.tenantId],
    );
    expect(states).toHaveLength(1);
    expect(states[0]?.state_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(states[0]?.state_sha256).not.toContain('sec-m11c-state');

    await expect(
      db.admin.query(
        `INSERT INTO public.connector_oauth_states
           (state_sha256, tenant_id, principal_id, provider, expires_at)
         VALUES ('plaintext-state-value', $1, $2, 'hubspot', now())`,
        [tenantA.tenantId, tenantA.principalId],
      ),
    ).rejects.toThrow(/check constraint/i);

    await expect(
      db.admin.query(
        `INSERT INTO public.connector_oauth_states
           (state_sha256, tenant_id, principal_id, provider, expires_at)
         VALUES ($1, $2, $3, 'hubspot', now())`,
        [createHash('sha256').update('sec-m11c-state-2').digest('hex').toUpperCase(), tenantA.tenantId, tenantA.principalId],
      ),
    ).rejects.toThrow(/check constraint/i);
  });

  it('keeps worker_private.connector_queue to ids and timing columns', async () => {
    const { rows: columns } = await db.admin.query<{
      column_name: string;
      data_type: string;
    }>(
      `SELECT column_name, data_type FROM information_schema.columns
       WHERE table_schema = 'worker_private' AND table_name = 'connector_queue'
       ORDER BY ordinal_position`,
    );
    expect(columns.map((row) => row.column_name)).toEqual([
      'run_id',
      'tenant_id',
      'principal_id',
      'available_at',
      'locked_until',
      'attempts',
      'created_at',
    ]);
    // No text or jsonb column can carry tokens, codes or row values.
    for (const column of columns) {
      expect(['uuid', 'timestamp with time zone', 'integer']).toContain(column.data_type);
    }
  });

  it('refuses a Pipedrive api_domain outside pipedrive.com without the insecure flag', async () => {
    // pipedriveApiBase is the single check every Pipedrive call goes through
    // (token exchange, refresh, data reads). Import lazily so the rest of
    // this file still runs before the conn13 lane lands.
    const mod = (await import('../../packages/migration-core/src/connectors/pipedrive.ts')) as {
      pipedriveApiBase?: (apiBase: string | null, allowInsecure: boolean) => string;
    };
    expect(mod.pipedriveApiBase, 'pipedriveApiBase export').toBeTypeOf('function');
    const check = mod.pipedriveApiBase as (apiBase: string | null, allowInsecure: boolean) => string;
    expect(() => check('https://evil.example.com', false)).toThrow(/not allowed/i);
    expect(() => check('http://acme.pipedrive.com', false)).toThrow(/not allowed/i);
    expect(() => check('https://acme.pipedrive.com.evil.com', false)).toThrow(/not allowed/i);
    expect(check('https://acme.pipedrive.com', false)).toBe('https://acme.pipedrive.com');
    // The test-only escape hatch exists for the mock provider.
    expect(check('http://localhost:1', true)).toBe('http://localhost:1');
  });

  it('purges connector rows and queue rows with a deleted workspace', async () => {
    const doomed = await seedTenant('sec-m11c-doomed');
    const keeper = await seedTenant('sec-m11c-keeper');

    const doomedAccount = await insertAccount(db, doomed, 'pipedrive');
    const doomedRun = await insertRun(db, doomed, doomedAccount);
    const keeperAccount = await insertAccount(db, keeper, 'hubspot');
    const keeperRun = await insertRun(db, keeper, keeperAccount);
    await db.admin.query(
      `INSERT INTO public.connector_oauth_states
         (state_sha256, tenant_id, principal_id, provider, expires_at)
       VALUES ($1, $2, $3, 'pipedrive', now() + interval '10 minutes'),
              ($4, $5, $6, 'hubspot', now() + interval '10 minutes')`,
      [
        createHash('sha256').update('sec-m11c-doomed-state').digest('hex'),
        doomed.tenantId,
        doomed.principalId,
        createHash('sha256').update('sec-m11c-keeper-state').digest('hex'),
        keeper.tenantId,
        keeper.principalId,
      ],
    );
    await db.admin.query(
      `INSERT INTO public.diagnostic_snapshots (tenant_id, created_by, overall_level, areas)
       VALUES ($1, $2, 4, '{"freshness": 4}'::jsonb),
              ($3, $4, 2, '{"access": 2}'::jsonb)`,
      [doomed.tenantId, doomed.principalId, keeper.tenantId, keeper.principalId],
    );
    await db.admin.query(
      `INSERT INTO worker_private.connector_queue (run_id, tenant_id, principal_id)
       VALUES ($1, $2, $3), ($4, $5, $6)`,
      [doomedRun, doomed.tenantId, doomed.principalId, keeperRun, keeper.tenantId, keeper.principalId],
    );

    await db.admin.query(
      `UPDATE public.tenants
       SET status = 'deleted', deleted_at = now(), purge_after = now() - interval '1 hour'
       WHERE id = $1`,
      [doomed.tenantId],
    );
    const { rows: purged } = await db.admin.query<{ purge_tenant: number }>(
      'SELECT public.purge_tenant($1) AS purge_tenant',
      [doomed.tenantId],
    );
    expect(purged[0]?.purge_tenant).toBeGreaterThan(0);

    for (const table of [...TENANT_TABLES]) {
      const { rows } = await db.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`,
        [doomed.tenantId],
      );
      expect(rows[0]?.n, `${table} rows for purged tenant`).toBe(0);
    }
    const { rows: queueRows } = await db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_private.connector_queue WHERE tenant_id = $1',
      [doomed.tenantId],
    );
    expect(queueRows[0]?.n).toBe(0);

    // The keeper workspace keeps its connector rows and queue row.
    for (const table of TENANT_TABLES) {
      const { rows } = await db.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.${table} WHERE tenant_id = $1`,
        [keeper.tenantId],
      );
      expect(rows[0]?.n, `${table} rows for keeper tenant`).toBeGreaterThan(0);
    }
    const { rows: keeperQueue } = await db.admin.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM worker_private.connector_queue WHERE tenant_id = $1',
      [keeper.tenantId],
    );
    expect(keeperQueue[0]?.n).toBe(1);
  });
});
