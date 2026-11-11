import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createImportHarness,
  type ImportHarness,
  type ImportSession,
} from '../integration/harness/imports.ts';
import {
  seedTenant,
  withTestDb,
  type SeededTenant,
  type TestDb,
} from '../integration/harness/index.ts';

// M11b database security (contract v14): the agent plan tables keep tenant
// RLS like every other tenant table, the CHECK constraints reject malformed
// plans at the storage layer, and workspace_settings.agent_authority only
// accepts a JSON object. The runtime role can technically rewrite
// agent_plans rows, so tamper evidence comes from plan_hash being recomputed
// at approval, which tests/integration/m11b.test.ts covers end to end.

const PLAN_HASH = createHash('sha256').update('sec-m11b').digest('hex');

const PLAN_INSERT = `INSERT INTO public.agent_plans
  (tenant_id, principal_id, plan_hash, state, steps, expires_at, title, source, auto)
  VALUES ($1, $2, $3, 'PROPOSED', $4::jsonb, now() + interval '1 day', 'sec plan', 'api', false)`;

const PLAN_STEPS = JSON.stringify([
  {
    type: 'object.update',
    object_id: randomUUID(),
    patch: { name: 'sec' },
    expected_version: 1,
  },
]);

const PLAN_PARAMS = (tenant: SeededTenant, hash = PLAN_HASH, steps = PLAN_STEPS) => [
  tenant.tenantId,
  tenant.principalId,
  hash,
  steps,
];

describe('m11b agent tables', () => {
  let db: TestDb;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;

  beforeAll(async () => {
    db = await withTestDb();
    tenantA = await seedTenant('sec-m11b-a');
    tenantB = await seedTenant('sec-m11b-b');

    await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `${PLAN_INSERT} RETURNING id::text AS id`,
        PLAN_PARAMS(tenantA),
      );
      const planId = rows[0]?.id;
      if (planId === undefined) throw new Error('plan insert returned no id');

      await client.query(
        `INSERT INTO public.agent_approvals (tenant_id, plan_id, approved_by, plan_hash, expires_at)
         VALUES ($1, $2, $3, $4, now())`,
        [tenantA.tenantId, planId, tenantA.principalId, PLAN_HASH],
      );
      const { rows: execRows } = await client.query<{ id: string }>(
        `INSERT INTO public.agent_executions (tenant_id, plan_id, state)
         VALUES ($1, $2, 'DONE') RETURNING id::text AS id`,
        [tenantA.tenantId, planId],
      );
      const executionId = execRows[0]?.id;
      if (executionId === undefined) throw new Error('execution insert returned no id');
      await client.query(
        `INSERT INTO public.agent_execution_steps
           (tenant_id, execution_id, step_number, capability, state, result)
         VALUES ($1, $2, 0, 'object.update', 'done', '{}'::jsonb)`,
        [tenantA.tenantId, executionId],
      );
    });
  });

  it('hides every agent table row from the other tenant and from no context', async () => {
    const tables = [
      'agent_plans',
      'agent_approvals',
      'agent_executions',
      'agent_execution_steps',
    ] as const;

    for (const table of tables) {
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
        'SELECT count(*)::int AS n FROM public.agent_plans',
      );
      return rows[0]?.n;
    });
    expect(countA).toBe(1);
  });

  it('rejects malformed plans at the storage layer', async () => {
    await expect(
      db.asTenant(tenantA.tenantId, (client) =>
        client.query(PLAN_INSERT, PLAN_PARAMS(tenantA, 'not-a-sha')),
      ),
    ).rejects.toThrow(/agent_plans_hash_check|check constraint/i);

    await expect(
      db.asTenant(tenantA.tenantId, (client) =>
        client.query(PLAN_INSERT, PLAN_PARAMS(tenantA, PLAN_HASH, '[]')),
      ),
    ).rejects.toThrow(/agent_plans_steps_len_check|check constraint/i);

    await expect(
      db.asTenant(tenantA.tenantId, (client) =>
        client.query(
          `INSERT INTO public.agent_plans
             (tenant_id, principal_id, plan_hash, state, steps, expires_at)
           VALUES ($1, $2, $3, 'BOGUS', $4::jsonb, now() + interval '1 day')`,
          [tenantA.tenantId, tenantA.principalId, PLAN_HASH, PLAN_STEPS],
        ),
      ),
    ).rejects.toThrow(/agent_plans_state_check|check constraint/i);

    await expect(
      db.asTenant(tenantA.tenantId, (client) =>
        client.query(
          `INSERT INTO public.agent_plans
             (tenant_id, principal_id, plan_hash, state, steps, expires_at, source)
           VALUES ($1, $2, $3, 'PROPOSED', $4::jsonb, now() + interval '1 day', 'robot')`,
          [tenantA.tenantId, tenantA.principalId, PLAN_HASH, PLAN_STEPS],
        ),
      ),
    ).rejects.toThrow(/check constraint/i);
  });

  it('keeps agent_authority a JSON object and documents the runtime grant', async () => {
    await expect(
      db.asTenant(tenantA.tenantId, (client) =>
        client.query(
          `INSERT INTO public.workspace_settings (tenant_id, agent_authority)
           VALUES ($1, '[]'::jsonb)`,
          [tenantA.tenantId],
        ),
      ),
    ).rejects.toThrow(/check constraint/i);

    // bc_runtime holds UPDATE on agent_plans by design (the repositories run
    // as this role). plan_hash tampering is caught because approval recomputes
    // the hash, not because the column is immutable. This assertion pins the
    // grant so a future change is deliberate.
    const { rows } = await db.admin.query<{ can_update: boolean }>(
      `SELECT has_table_privilege('bc_runtime', 'public.agent_plans', 'UPDATE') AS can_update`,
    );
    expect(rows[0]?.can_update).toBe(true);
  });

  it('lets the runtime role rewrite plan_hash; the approval hash check is the control', async () => {
    const forged = createHash('sha256').update('sec-m11b-forged').digest('hex');
    await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows } = await client.query<{ plan_hash: string }>(
        'UPDATE public.agent_plans SET plan_hash = $2 WHERE tenant_id = $1 RETURNING plan_hash',
        [tenantA.tenantId, forged],
      );
      expect(rows[0]?.plan_hash).toBe(forged);
    });
  });
});

// API-level proposal guards (contract v14): the compiled step validator is
// the boundary, so destructive types, foreign ids and stray keys never reach
// storage, and API keys still cannot decide a plan.
describe('m11b plan proposal guards', () => {
  let h: ImportHarness;
  let owner: ImportSession;
  let other: ImportSession;
  let foreignContactId = '';

  beforeAll(async () => {
    h = await createImportHarness({ slugs: ['sec-m12-a', 'sec-m12-b'] });
    owner = h.session('sec-m12-a');
    other = h.session('sec-m12-b');

    const typeRes = await h.call(other, 'GET', '/v1/object-types?status=published');
    expect(typeRes.statusCode).toBe(200);
    const contactType = (
      typeRes.json() as { data: Array<{ id: string; key: string }> }
    ).data.find((type) => type.key === 'contact');
    if (contactType === undefined) throw new Error('published contact type missing');
    const created = await h.call(other, 'POST', '/v1/objects', {
      body: { type_id: contactType.id, data: { name: 'Foreign Sec' } },
      idemKey: `sec-obj-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(200);
    foreignContactId = (created.json() as { data: { id: string } }).data.id;
  });

  afterAll(async () => {
    await h.close();
  });

  function propose(steps: unknown[]) {
    return h.call(owner, 'POST', '/v1/agent/plans', {
      body: { title: 'sec plan', steps },
      idemKey: `sec-plan-${randomUUID()}`,
    });
  }

  it('refuses archive and delete step types and unknown step keys', async () => {
    for (const step of [
      { type: 'object.archive', object_id: foreignContactId },
      { type: 'object.delete', object_id: foreignContactId },
      {
        type: 'object.update',
        object_id: foreignContactId,
        patch: { name: 'x' },
        expected_version: 1,
        extra: 'key',
      },
      { type: 'object.update', object_id: foreignContactId, patch: {}, expected_version: 1 },
    ]) {
      const res = await propose([step]);
      expect(res.statusCode, JSON.stringify(step)).toBe(400);
      expect(
        (res.json() as { error: { code: string } }).error.code,
        JSON.stringify(step),
      ).toBe('VALIDATION_ERROR');
    }

    // Keys outside the plan body schema are refused the same way.
    const extraTop = await h.call(owner, 'POST', '/v1/agent/plans', {
      body: {
        title: 'sec plan',
        steps: [
          {
            type: 'object.update',
            object_id: randomUUID(),
            patch: { name: 'x' },
            expected_version: 1,
          },
        ],
        rogue: true,
      },
      idemKey: `sec-plan-${randomUUID()}`,
    });
    expect(extraTop.statusCode).toBe(400);
    expect((extraTop.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');
  });

  it('refuses an object id from another tenant as not found, naming the step, and stores no plan', async () => {
    const res = await propose([
      {
        type: 'object.update',
        object_id: foreignContactId,
        patch: { name: 'cross tenant' },
        expected_version: 1,
      },
    ]);
    // A bad id inside a plan body is a validation error that names the step (path steps[0].object_id),
    // so the person sees which step is wrong; the answer is identical for a missing and a foreign id.
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_ERROR');

    const list = await h.call(owner, 'GET', '/v1/agent/plans');
    expect(list.statusCode).toBe(200);
    expect((list.json() as { data: unknown[] }).data).toHaveLength(0);
  });

  it('keeps API keys out of plan decisions', async () => {
    const contactRes = await h.call(owner, 'GET', '/v1/object-types?status=published');
    const contactType = (
      contactRes.json() as { data: Array<{ id: string; key: string }> }
    ).data.find((type) => type.key === 'contact');
    if (contactType === undefined) throw new Error('published contact type missing');
    const own = await h.call(owner, 'POST', '/v1/objects', {
      body: { type_id: contactType.id, data: { name: 'Sec Own' } },
      idemKey: `sec-own-${randomUUID()}`,
    });
    const ownId = (own.json() as { data: { id: string; version: number } }).data;

    const keyRes = await h.call(owner, 'POST', '/v1/api-keys', {
      body: { name: 'Sec Agent Key', scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    const key = (keyRes.json() as { data: { secret: string } }).data.secret;

    const proposed = await h.app.inject({
      method: 'POST',
      url: '/v1/agent/plans',
      headers: {
        authorization: `Bearer ${key}`,
        'x-workspace-id': owner.tenant.tenantId,
        'content-type': 'application/json',
        'idempotency-key': `sec-keyplan-${randomUUID()}`,
      },
      payload: JSON.stringify({
        title: 'key plan',
        steps: [
          {
            type: 'object.update',
            object_id: ownId.id,
            patch: { notes: 'key proposed' },
            expected_version: ownId.version,
          },
        ],
      }),
    });
    expect(proposed.statusCode).toBe(200);
    const planId = (proposed.json() as { data: { id: string } }).data.id;

    const approve = await h.app.inject({
      method: 'POST',
      url: `/v1/agent/plans/${planId}/approve`,
      headers: {
        authorization: `Bearer ${key}`,
        'x-workspace-id': owner.tenant.tenantId,
      },
    });
    expect(approve.statusCode).toBe(403);
    expect((approve.json() as { error: { code: string } }).error.code).toBe('FORBIDDEN');
  });
});
