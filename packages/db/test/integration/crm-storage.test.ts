import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { FilterAst } from '@bc/contracts';

import { runSeedSynthetic } from '../../src/index.ts';
import { ctxFor, setupTestDb, type TenantFixture, type TestDb } from './helpers.ts';

// M5 storage: ObjectRepository.count and aggregate over the generic object
// store, plus the CRM type seed from tests/fixtures/crm-types.v1.json.

let testDb: TestDb;

beforeAll(async () => {
  testDb = await setupTestDb();
}, 120_000);

afterAll(async () => {
  await testDb?.close();
});

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code} but the call succeeded`);
}

async function typeIdByKey(fixture: TenantFixture, key: string): Promise<string> {
  const type = await testDb.db.uow.withTenant(ctxFor(fixture, 'type-lookup'), (tx) =>
    testDb.db.objectTypes.getPublished(tx, key, 1),
  );
  if (type === null) throw new Error(`Published type ${key} not found`);
  return type.id;
}

function createDeal(fixture: TenantFixture, data: Record<string, unknown>, requestId = 'req') {
  return testDb.db.uow.withTenant(ctxFor(fixture, requestId), (tx) =>
    testDb.db.objects.create(tx, { type_id: fixture.typeIds.deal, data }),
  );
}

function countDeals(fixture: TenantFixture, filter?: FilterAst) {
  return testDb.db.uow.withTenant(ctxFor(fixture, 'count-deals'), (tx) =>
    testDb.db.objects.count(tx, { type_id: fixture.typeIds.deal, filter }),
  );
}

describe('object count', () => {
  it('counts non-archived objects of a type, with and without a filter', async () => {
    const { tenantA } = testDb;
    const wonFilter: FilterAst = {
      op: 'and',
      clauses: [{ field: 'stage', cmp: 'eq', value: 'won' }],
    };
    const allBefore = await countDeals(tenantA);
    const wonBefore = await countDeals(tenantA, wonFilter);

    const first = await createDeal(tenantA, {
      title: 'Count One',
      currency: 'USD',
      stage: 'won',
      amount_minor: 100,
    });
    await createDeal(tenantA, { title: 'Count Two', currency: 'USD', stage: 'lost', amount_minor: 200 });
    await createDeal(tenantA, { title: 'Count Three', currency: 'EUR', amount_minor: 300 });

    expect(await countDeals(tenantA)).toBe(allBefore + 3);
    expect(await countDeals(tenantA, wonFilter)).toBe(wonBefore + 1);

    // Archived rows leave both counts.
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'count-archive'), (tx) =>
      testDb.db.objects.archive(tx, first.id, 1),
    );
    expect(await countDeals(tenantA)).toBe(allBefore + 2);
    expect(await countDeals(tenantA, wonFilter)).toBe(wonBefore);
  });

  it('scopes count to the tenant', async () => {
    const { tenantA, tenantB } = testDb;
    const bBefore = await countDeals(tenantB);

    await createDeal(tenantA, { title: 'Tenant A Deal', currency: 'USD', stage: 'open' });
    expect(await countDeals(tenantA)).toBeGreaterThan(bBefore);

    // Tenant B counting its own deal type sees none of tenant A's rows.
    expect(await countDeals(tenantB)).toBe(bBefore);
    // Even when pointed at tenant A's type id, RLS hides the rows.
    const hidden = await testDb.db.uow.withTenant(ctxFor(tenantB, 'count-cross'), (tx) =>
      testDb.db.objects.count(tx, { type_id: tenantA.typeIds.deal }),
    );
    expect(hidden).toBe(0);
  });
});

describe('object aggregate', () => {
  it('groups by a data field, sums a numeric field and puts the null key last', async () => {
    const { tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'agg-basic');
    const leadTypeId = await typeIdByKey(tenantA, 'lead');
    const createLead = (data: Record<string, unknown>) =>
      testDb.db.uow.withTenant(ctx, (tx) =>
        testDb.db.objects.create(tx, { type_id: leadTypeId, data }),
      );

    await createLead({ status: 'open', source: 'web', score: 10, external_id: '10' });
    await createLead({ status: 'open', source: 'web', score: 20, external_id: '20.5' });
    await createLead({ status: 'won', source: 'referral', score: 30, external_id: 'abc' });
    await createLead({ status: 'won', source: 'referral', score: 40 });
    await createLead({ status: 'lost', score: 50, external_id: '-5' });

    const byScore = await testDb.db.uow.withTenant(ctx, (tx) =>
      testDb.db.objects.aggregate(tx, { type_id: leadTypeId, group_by: 'source', sum_field: 'score' }),
    );
    expect(byScore).toEqual([
      { key: 'referral', count: 2, sum: 70 },
      { key: 'web', count: 2, sum: 30 },
      { key: null, count: 1, sum: 50 },
    ]);

    // Non-numeric text and missing values do not contribute to the sum.
    const byExternalId = await testDb.db.uow.withTenant(ctx, (tx) =>
      testDb.db.objects.aggregate(tx, { type_id: leadTypeId, group_by: 'source', sum_field: 'external_id' }),
    );
    expect(byExternalId).toEqual([
      { key: 'referral', count: 2, sum: null },
      { key: 'web', count: 2, sum: 30.5 },
      { key: null, count: 1, sum: -5 },
    ]);

    // Without sum_field every group reports sum null.
    const noSum = await testDb.db.uow.withTenant(ctx, (tx) =>
      testDb.db.objects.aggregate(tx, { type_id: leadTypeId, group_by: 'source' }),
    );
    expect(noSum.map((row) => row.sum)).toEqual([null, null, null]);

    // A filter restricts the rows before grouping.
    const openOnly: FilterAst = {
      op: 'and',
      clauses: [{ field: 'status', cmp: 'eq', value: 'open' }],
    };
    const filtered = await testDb.db.uow.withTenant(ctx, (tx) =>
      testDb.db.objects.aggregate(tx, {
        type_id: leadTypeId,
        group_by: 'source',
        sum_field: 'score',
        filter: openOnly,
      }),
    );
    expect(filtered).toEqual([{ key: 'web', count: 2, sum: 30 }]);
  });

  it('rejects invalid group_by and sum_field names', async () => {
    const { tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'agg-invalid');
    const leadTypeId = await typeIdByKey(tenantA, 'lead');
    const injection = "x'); drop table objects;--";

    await expectDomainError(
      testDb.db.uow.withTenant(ctx, (tx) =>
        testDb.db.objects.aggregate(tx, { type_id: leadTypeId, group_by: injection }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      testDb.db.uow.withTenant(ctx, (tx) =>
        testDb.db.objects.aggregate(tx, { type_id: leadTypeId, group_by: 'source', sum_field: injection }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      testDb.db.uow.withTenant(ctx, (tx) =>
        testDb.db.objects.aggregate(tx, { type_id: leadTypeId, group_by: 'Source' }),
      ),
      'VALIDATION_ERROR',
    );

    // The objects table is intact and count still works.
    expect(await typeIdByKey(tenantA, 'lead')).toBe(leadTypeId);
    const { rows } = await testDb.admin.query<{ count: string }>(
      'SELECT count(*)::text AS count FROM public.objects',
    );
    expect(Number(rows[0]?.count)).toBeGreaterThan(0);
  });

  it('scopes aggregate to the tenant', async () => {
    const { tenantA, tenantB } = testDb;
    const leadTypeIdA = await typeIdByKey(tenantA, 'lead');
    const leadTypeIdB = await typeIdByKey(tenantB, 'lead');
    const ctxA = ctxFor(tenantA, 'agg-tenant-a');
    const ctxB = ctxFor(tenantB, 'agg-tenant-b');

    await testDb.db.uow.withTenant(ctxA, (tx) =>
      testDb.db.objects.create(tx, {
        type_id: leadTypeIdA,
        data: { status: 'open', source: 'tenant-a-only' },
      }),
    );

    const forB = await testDb.db.uow.withTenant(ctxB, (tx) =>
      testDb.db.objects.aggregate(tx, { type_id: leadTypeIdB, group_by: 'source' }),
    );
    expect(forB).toEqual([]);

    // Pointed at tenant A's type id, tenant B still sees nothing.
    const hidden = await testDb.db.uow.withTenant(ctxB, (tx) =>
      testDb.db.objects.aggregate(tx, { type_id: leadTypeIdA, group_by: 'source' }),
    );
    expect(hidden).toEqual([]);

    const forA = await testDb.db.uow.withTenant(ctxA, (tx) =>
      testDb.db.objects.aggregate(tx, { type_id: leadTypeIdA, group_by: 'source' }),
    );
    expect(forA.some((row) => row.key === 'tenant-a-only')).toBe(true);
  });
});

describe('CRM type seed', () => {
  const CRM_OBJECT_KEYS = ['lead', 'pipeline', 'segment', 'view', 'campaign', 'activity'];
  const CRM_RELATION_KEYS = [
    'deal_contact',
    'deal_company',
    'lead_contact',
    'campaign_segment',
    'activity_contact',
  ];

  it('publishes the CRM types for both tenants and stays idempotent', async () => {
    const { admin, superUrl, tenantA, tenantB } = testDb;

    const snapshot = async () => {
      const { rows } = await admin.query<{
        slug: string;
        object_types: string;
        relation_types: string;
      }>(
        `SELECT t.slug,
                (SELECT count(*) FROM public.object_types ot WHERE ot.tenant_id = t.id) AS object_types,
                (SELECT count(*) FROM public.relation_types rt WHERE rt.tenant_id = t.id) AS relation_types
         FROM public.tenants t WHERE t.slug IN ('tenant-a', 'tenant-b') ORDER BY t.slug`,
      );
      return rows;
    };

    const before = await snapshot();
    await runSeedSynthetic({ connectionString: superUrl });
    await runSeedSynthetic({ connectionString: superUrl });
    expect(await snapshot()).toEqual(before);

    for (const [slug, fixture] of [
      ['tenant-a', tenantA],
      ['tenant-b', tenantB],
    ] as const) {
      const { rows: objectRows } = await admin.query<{ key: string }>(
        `SELECT key FROM public.object_types
         WHERE tenant_id = $1 AND version = 1 AND status = 'published' AND key = ANY($2)`,
        [fixture.tenantId, CRM_OBJECT_KEYS],
      );
      expect(objectRows.map((row) => row.key).sort(), `${slug} CRM object types`).toEqual(
        [...CRM_OBJECT_KEYS].sort(),
      );

      const { rows: relationRows } = await admin.query<{ key: string }>(
        `SELECT rt.key FROM public.relation_types rt
         WHERE rt.tenant_id = $1 AND rt.key = ANY($2)`,
        [fixture.tenantId, CRM_RELATION_KEYS],
      );
      expect(relationRows.map((row) => row.key).sort(), `${slug} CRM relation types`).toEqual(
        [...CRM_RELATION_KEYS].sort(),
      );

      // Each CRM relation type resolves to published endpoint types.
      const { rows: endpointRows } = await admin.query<{ key: string; unresolved: string }>(
        `SELECT rt.key,
                CASE WHEN st.status = 'published' AND tt.status = 'published' THEN 'ok' ELSE 'bad' END AS unresolved
         FROM public.relation_types rt
         JOIN public.object_types st ON st.tenant_id = rt.tenant_id AND st.id = rt.source_type_id
         JOIN public.object_types tt ON tt.tenant_id = rt.tenant_id AND tt.id = rt.target_type_id
         WHERE rt.tenant_id = $1 AND rt.key = ANY($2)`,
        [fixture.tenantId, CRM_RELATION_KEYS],
      );
      expect(endpointRows).toHaveLength(CRM_RELATION_KEYS.length);
      expect(endpointRows.every((row) => row.unresolved === 'ok'), `${slug} relation endpoints`).toBe(true);
    }
  });
});
