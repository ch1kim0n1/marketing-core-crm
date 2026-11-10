import { randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Capability, TenantContext } from '@bc/contracts';

import {
  call,
  createTestApp,
  PRINCIPAL_A,
  TENANT_A,
  TENANT_B,
  type TestApp,
} from '../helpers.ts';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  ctx.store.seedCrmTypes(TENANT_A);
  ctx.store.seedCrmTypes(TENANT_B);
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

function storeCtx(tenantId: string, principalId = PRINCIPAL_A): TenantContext {
  return {
    tenantId,
    principalId,
    requestId: 'crm-test',
    capabilities: new Set<Capability>(),
  };
}

async function publishedTypeIds(
  app: FastifyInstance,
  token: string,
  workspace: string,
): Promise<Map<string, string>> {
  const res = await call(app, {
    method: 'GET',
    path: '/v1/object-types?status=published',
    token,
    workspace,
  });
  expect(res.statusCode).toBe(200);
  const ids = new Map<string, string>();
  for (const type of res.json().data as Array<{ id: string; key: string; version: number }>) {
    ids.set(type.key, type.id);
  }
  return ids;
}

async function seedObjects(
  tenantId: string,
  typeId: string,
  rows: Array<Record<string, unknown>>,
): Promise<string[]> {
  const ids: string[] = [];
  await ctx.store.uow.withTenant(storeCtx(tenantId), async (tx) => {
    for (const data of rows) {
      const record = await ctx.store.objects.create(tx, { type_id: typeId, data });
      ids.push(record.id);
    }
  });
  return ids;
}

const PIPELINE_BODY = {
  name: 'Sales pipeline',
  stages: [
    { key: 'lead_qual', name: 'Lead qualification', position: 1 },
    { key: 'proposal', name: 'Proposal', position: 2 },
    { key: 'won', name: 'Won', position: 3 },
    { key: 'lost', name: 'Lost', position: 4 },
  ],
};

async function createPipeline(
  app: FastifyInstance,
  token: string,
  workspace: string,
  body: unknown = PIPELINE_BODY,
  idempotencyKey = `pipe-${randomUUID()}`,
) {
  return call(app, {
    method: 'POST',
    path: '/v1/crm/pipelines',
    ...authed(token, workspace),
    body,
    idempotencyKey,
  });
}

async function createDeal(
  app: FastifyInstance,
  token: string,
  workspace: string,
  data: Record<string, unknown>,
): Promise<{ id: string; version: number }> {
  const typeIds = await publishedTypeIds(app, token, workspace);
  const typeId = typeIds.get('deal');
  if (typeId === undefined) throw new Error('deal type missing');
  const res = await ctx.store.uow.withTenant(storeCtx(workspace), async (tx) =>
    ctx.store.objects.create(tx, {
      type_id: typeId,
      data: { title: 'Synthetic deal', currency: 'USD', ...data },
    }),
  );
  return { id: res.id, version: res.version };
}

const SIMPLE_FILTER = {
  op: 'and',
  clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'customer' }],
};

async function createSegment(
  app: FastifyInstance,
  token: string,
  workspace: string,
  body: unknown = { name: 'Customers', filter_ast: SIMPLE_FILTER },
  idempotencyKey = `seg-${randomUUID()}`,
) {
  return call(app, {
    method: 'POST',
    path: '/v1/crm/segments',
    ...authed(token, workspace),
    body,
    idempotencyKey,
  });
}

describe('POST /v1/crm/pipelines', () => {
  it('creates a pipeline with stages sorted by position', async () => {
    const res = await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.id).toBeTruthy();
    expect(data.name).toBe('Sales pipeline');
    expect(data.stages.map((s: { key: string }) => s.key)).toEqual([
      'lead_qual',
      'proposal',
      'won',
      'lost',
    ]);
    expect(res.json().meta.request_id).toBe(res.headers['x-request-id']);
  });

  it('rejects invalid pipelines with 400', async () => {
    const cases: unknown[] = [
      { name: '', stages: PIPELINE_BODY.stages },
      { stages: PIPELINE_BODY.stages },
      { name: 'x', stages: [] },
      {
        name: 'x',
        stages: [
          { key: 'a', name: 'A', position: 1 },
          { key: 'a', name: 'B', position: 2 },
        ],
      },
      {
        name: 'x',
        stages: [
          { key: 'a', name: 'A', position: 1 },
          { key: 'b', name: 'B', position: 1 },
        ],
      },
      { name: 'x', stages: [{ key: 'Bad Key', name: 'A', position: 0 }] },
      {
        name: 'x',
        stages: Array.from({ length: 31 }, (_, i) => ({ key: `s${i}`, name: 'S', position: i })),
      },
      { name: 'x', stages: PIPELINE_BODY.stages, admin: true },
    ];
    for (const body of cases) {
      const res = await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('requires auth, capability and idempotency key', async () => {
    const noToken = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/pipelines',
      workspace: TENANT_A,
      body: PIPELINE_BODY,
      idempotencyKey: 'k1',
    });
    expect(noToken.statusCode).toBe(401);

    const viewer = await createPipeline(ctx.app, ctx.tokens.carol, TENANT_A);
    expect(viewer.statusCode).toBe(403);
    expect(viewer.json().error.code).toBe('FORBIDDEN');

    const noKey = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/pipelines',
      ...authed(ctx.tokens.alice),
      body: PIPELINE_BODY,
    });
    expect(noKey.statusCode).toBe(400);
  });

  it('replays an idempotent POST and rejects a conflicting payload', async () => {
    const key = `pipe-idem-${randomUUID()}`;
    const first = await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A, PIPELINE_BODY, key);
    const second = await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A, PIPELINE_BODY, key);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.id).toBe(first.json().data.id);

    const conflict = await createPipeline(
      ctx.app,
      ctx.tokens.alice,
      TENANT_A,
      { name: 'Other', stages: PIPELINE_BODY.stages },
      key,
    );
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });
});

describe('POST /v1/crm/deals/:id/transition', () => {
  it('transitions a deal to a pipeline stage', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, { stage: 'lead_qual' });
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'proposal', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).toBe(deal.id);
    expect(res.json().data.data.stage).toBe('proposal');
    expect(res.json().data.version).toBe(2);
  });

  it('returns 409 with the current object on a stale expected_version', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, { stage: 'lead_qual' });
    const first = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'proposal', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(first.statusCode).toBe(200);

    const stale = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'won', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe('VERSION_CONFLICT');
    const current = stale.json().error.details.current;
    expect(current.id).toBe(deal.id);
    expect(current.version).toBe(2);
    expect(current.data.stage).toBe('proposal');
  });

  it('treats a same-stage transition as a no-op', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, { stage: 'lead_qual' });
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'lead_qual', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.version).toBe(1);
    expect(res.json().data.data.stage).toBe('lead_qual');
  });

  it('allows leaving a terminal stage', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, { stage: 'won' });
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'lost', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.data.stage).toBe('lost');
  });

  it('rejects an unknown stage with 422 and details.field', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, { stage: 'lead_qual' });
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'bogus', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.details.field).toBe('to_stage');
  });

  it('rejects with 422 when the tenant has no pipeline', async () => {
    const deal = await createDeal(ctx.app, ctx.tokens.bob, TENANT_B, { stage: 'lead_qual' });
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.bob, TENANT_B),
      body: { to_stage: 'lead_qual', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.message).toBe('Create a pipeline first');
  });

  it('uses the oldest pipeline when several exist', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    // created_at has millisecond precision; keep the two pipelines distinct.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A, {
      name: 'Second',
      stages: [{ key: 'other_stage', name: 'Other', position: 0 }],
    });
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, {});
    const bad = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'other_stage', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(bad.statusCode).toBe(422);
    const good = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'proposal', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(good.statusCode).toBe(200);
  });

  it('returns 404 for unknown deals and non-deal objects', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const missing = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${randomUUID()}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'won', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(missing.statusCode).toBe(404);

    const typeIds = await publishedTypeIds(ctx.app, ctx.tokens.alice, TENANT_A);
    const contactIds = await seedObjects(TENANT_A, typeIds.get('contact') as string, [
      { name: 'Not a deal' },
    ]);
    const contactObjectId = contactIds[0];
    if (contactObjectId === undefined) throw new Error('seed failed');
    const wrongType = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${contactObjectId}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'won', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(wrongType.statusCode).toBe(404);
  });

  it('enforces auth and capability', async () => {
    await createPipeline(ctx.app, ctx.tokens.alice, TENANT_A);
    const deal = await createDeal(ctx.app, ctx.tokens.alice, TENANT_A, {});
    const noToken = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      workspace: TENANT_A,
      body: { to_stage: 'won', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(noToken.statusCode).toBe(401);
    const viewer = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.carol),
      body: { to_stage: 'won', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(viewer.statusCode).toBe(403);
  });

  it('returns 404 for another tenant deal', async () => {
    const deal = await createDeal(ctx.app, ctx.tokens.bob, TENANT_B, {});
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/crm/deals/${deal.id}/transition`,
      ...authed(ctx.tokens.alice),
      body: { to_stage: 'won', expected_version: 1 },
      idempotencyKey: `tr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /v1/crm/segments and GET members', () => {
  it('creates a segment with member_count and lists members', async () => {
    const typeIds = await publishedTypeIds(ctx.app, ctx.tokens.alice, TENANT_A);
    const contactType = typeIds.get('contact') as string;
    await seedObjects(TENANT_A, contactType, [
      { name: 'A', lifecycle_stage: 'customer' },
      { name: 'B', lifecycle_stage: 'customer' },
      { name: 'C', lifecycle_stage: 'lead' },
    ]);
    const created = await createSegment(ctx.app, ctx.tokens.alice, TENANT_A);
    expect(created.statusCode).toBe(200);
    const segment = created.json().data;
    expect(segment.name).toBe('Customers');
    expect(segment.filter_ast).toEqual(SIMPLE_FILTER);
    expect(segment.member_count).toBe(2);

    const members = await call(ctx.app, {
      method: 'GET',
      path: `/v1/crm/segments/${segment.id}/members`,
      ...authed(ctx.tokens.alice),
    });
    expect(members.statusCode).toBe(200);
    const rows = members.json().data as Array<{ data: Record<string, unknown> }>;
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.data.name).sort()).toEqual(['A', 'B']);
  });

  it('rejects invalid filter_ast with 400', async () => {
    const deep = {
      op: 'and',
      clauses: [
        {
          op: 'or',
          clauses: [
            { op: 'and', clauses: [{ op: 'or', clauses: [{ op: 'and', clauses: [{ field: 'a', cmp: 'eq', value: 1 }] }] }] },
          ],
        },
      ],
    };
    const res = await createSegment(ctx.app, ctx.tokens.alice, TENANT_A, {
      name: 'Deep',
      filter_ast: deep,
    });
    expect(res.statusCode).toBe(400);

    const badField = await createSegment(ctx.app, ctx.tokens.alice, TENANT_A, {
      name: 'Bad',
      filter_ast: { op: 'and', clauses: [{ field: 'Bad-Field', cmp: 'eq', value: 1 }] },
    });
    expect(badField.statusCode).toBe(400);

    const nullWithValue = await createSegment(ctx.app, ctx.tokens.alice, TENANT_A, {
      name: 'Null',
      filter_ast: { op: 'and', clauses: [{ field: 'a', cmp: 'is_null', value: null }] },
    });
    expect(nullWithValue.statusCode).toBe(400);
  });

  it('pages members deterministically over 120 contacts', async () => {
    const typeIds = await publishedTypeIds(ctx.app, ctx.tokens.alice, TENANT_A);
    const contactType = typeIds.get('contact') as string;
    const rows = Array.from({ length: 120 }, (_, i) => ({
      name: `Contact ${String(i).padStart(3, '0')}`,
      lifecycle_stage: 'customer',
    }));
    const ids = await seedObjects(TENANT_A, contactType, rows);
    const created = await createSegment(ctx.app, ctx.tokens.alice, TENANT_A, {
      name: 'All customers',
      filter_ast: { op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'customer' }] },
    });
    const segmentId = created.json().data.id as string;

    async function collectAll(): Promise<string[]> {
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const path =
          `/v1/crm/segments/${segmentId}/members` + (cursor === null ? '' : `?cursor=${encodeURIComponent(cursor)}`);
        const res = await call(ctx.app, { method: 'GET', path, ...authed(ctx.tokens.alice) });
        expect(res.statusCode).toBe(200);
        seen.push(...(res.json().data as Array<{ id: string }>).map((r) => r.id));
        cursor = res.json().meta.next_cursor as string | null;
      } while (cursor !== null);
      return seen;
    }

    const first = await collectAll();
    const second = await collectAll();
    expect(first).toHaveLength(120);
    expect(new Set(first).size).toBe(120);
    expect(first).toEqual(second);
    expect(new Set(first)).toEqual(new Set(ids));
  });

  it('returns 404 for unknown segments and non-segment objects', async () => {
    const missing = await call(ctx.app, {
      method: 'GET',
      path: `/v1/crm/segments/${randomUUID()}/members`,
      ...authed(ctx.tokens.alice),
    });
    expect(missing.statusCode).toBe(404);

    const typeIds = await publishedTypeIds(ctx.app, ctx.tokens.alice, TENANT_A);
    const contactIds = await seedObjects(TENANT_A, typeIds.get('contact') as string, [
      { name: 'Not a segment' },
    ]);
    const contactObjectId = contactIds[0];
    if (contactObjectId === undefined) throw new Error('seed failed');
    const wrongType = await call(ctx.app, {
      method: 'GET',
      path: `/v1/crm/segments/${contactObjectId}/members`,
      ...authed(ctx.tokens.alice),
    });
    expect(wrongType.statusCode).toBe(404);
  });

  it('enforces auth and capability on segment routes', async () => {
    const created = await createSegment(ctx.app, ctx.tokens.alice, TENANT_A);
    const segmentId = created.json().data.id as string;
    const noToken = await call(ctx.app, {
      method: 'GET',
      path: `/v1/crm/segments/${segmentId}/members`,
      workspace: TENANT_A,
    });
    expect(noToken.statusCode).toBe(401);
    const postViewer = await createSegment(ctx.app, ctx.tokens.carol, TENANT_A);
    expect(postViewer.statusCode).toBe(403);
  });
});

describe('GET/POST /v1/crm/views', () => {
  const VIEW_BODY = {
    type: 'contact',
    filter_ast: SIMPLE_FILTER,
    sort: [{ field: 'name', direction: 'asc' }],
    columns: ['name', 'email'],
    name: 'Customers view',
  };

  it('creates a view and lists views newest first', async () => {
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/views',
      ...authed(ctx.tokens.alice),
      body: VIEW_BODY,
      idempotencyKey: `view-${randomUUID()}`,
    });
    expect(first.statusCode).toBe(200);
    const view = first.json().data;
    expect(Object.keys(view).sort()).toEqual(['columns', 'filter_ast', 'id', 'sort', 'type']);
    expect(view.type).toBe('contact');

    // created_at has millisecond precision; keep the two views distinct.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/views',
      ...authed(ctx.tokens.alice),
      body: { ...VIEW_BODY, type: 'deal', name: 'Deals view' },
      idempotencyKey: `view-${randomUUID()}`,
    });
    expect(second.statusCode).toBe(200);

    const list = await call(ctx.app, {
      method: 'GET',
      path: '/v1/crm/views',
      ...authed(ctx.tokens.alice),
    });
    expect(list.statusCode).toBe(200);
    const views = list.json().data as Array<{ id: string; type: string }>;
    expect(views).toHaveLength(2);
    expect(views[0]?.id).toBe(second.json().data.id);

    const filtered = await call(ctx.app, {
      method: 'GET',
      path: '/v1/crm/views?type=contact',
      ...authed(ctx.tokens.alice),
    });
    expect(filtered.json().data).toHaveLength(1);
    expect(filtered.json().data[0].type).toBe('contact');
  });

  it('rejects invalid view bodies with 400', async () => {
    const cases: unknown[] = [
      { filter_ast: SIMPLE_FILTER, sort: [], columns: [] },
      { type: 'contact', sort: [], columns: [] },
      { type: 'contact', filter_ast: { op: 'and', clauses: [{ field: 'A', cmp: 'eq', value: 1 }] }, sort: [], columns: [] },
      { type: 'contact', filter_ast: SIMPLE_FILTER, sort: 'x', columns: [] },
      { type: 'contact', filter_ast: SIMPLE_FILTER, sort: [], columns: [1] },
      { type: 'contact', filter_ast: SIMPLE_FILTER, sort: [], columns: [], extra: 1 },
    ];
    for (const body of cases) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: '/v1/crm/views',
        ...authed(ctx.tokens.alice),
        body,
        idempotencyKey: `view-bad-${randomUUID()}`,
      });
      expect(res.statusCode).toBe(400);
    }
  });

  it('enforces auth and capability and replays idempotency', async () => {
    const noToken = await call(ctx.app, {
      method: 'GET',
      path: '/v1/crm/views',
      workspace: TENANT_A,
    });
    expect(noToken.statusCode).toBe(401);
    const viewerPost = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/views',
      ...authed(ctx.tokens.carol),
      body: VIEW_BODY,
      idempotencyKey: `view-${randomUUID()}`,
    });
    expect(viewerPost.statusCode).toBe(403);

    const key = `view-idem-${randomUUID()}`;
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/views',
      ...authed(ctx.tokens.alice),
      body: VIEW_BODY,
      idempotencyKey: key,
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/crm/views',
      ...authed(ctx.tokens.alice),
      body: VIEW_BODY,
      idempotencyKey: key,
    });
    expect(second.json().data.id).toBe(first.json().data.id);
  });
});

describe('GET /v1/crm/metrics', () => {
  const METRIC_KEYS = [
    'contacts_total',
    'companies_total',
    'leads_open_count',
    'deals_open_count',
    'deals_open_value_minor',
    'deals_won_count',
    'deals_won_value_minor',
    'campaigns_active_count',
  ];

  it('returns every allowlisted metric with empty-data semantics on tenant B', async () => {
    for (const key of METRIC_KEYS) {
      const res = await call(ctx.app, {
        method: 'GET',
        path: `/v1/crm/metrics?metric=${key}`,
        token: ctx.tokens.bob,
        workspace: TENANT_B,
      });
      expect(res.statusCode).toBe(200);
      const metric = res.json().data;
      expect(metric.key).toBe(key);
      expect(metric.window).toBe('all');
      expect(metric.timezone).toBe('UTC');
      expect(metric.source_coverage).toBe(1);
      expect(typeof metric.definition).toBe('string');
      expect(metric.definition.length).toBeGreaterThan(0);
      expect(metric.freshness_at).toBeTruthy();
      if (key.endsWith('_value_minor')) {
        expect(metric.unit).toBe('minor_currency');
        expect(metric.value).toBeNull();
      } else {
        expect(metric.unit).toBe('count');
        expect(metric.value).toBe(0);
      }
    }
  });

  it('counts contacts, companies, leads, deals, won deals and active campaigns', async () => {
    const typeIds = await publishedTypeIds(ctx.app, ctx.tokens.alice, TENANT_A);
    await seedObjects(TENANT_A, typeIds.get('contact') as string, [
      { name: 'C1' },
      { name: 'C2' },
    ]);
    await seedObjects(TENANT_A, typeIds.get('company') as string, [{ name: 'Co' }]);
    // lead.status is required by the type schema, so every lead carries it.
    // 'new' is open; won, lost and closed are not.
    await seedObjects(TENANT_A, typeIds.get('lead') as string, [
      { status: 'new' },
      { status: 'won' },
      { status: 'lost' },
      { status: 'closed' },
    ]);
    await seedObjects(TENANT_A, typeIds.get('deal') as string, [
      { title: 'D1', currency: 'USD', stage: 'proposal', amount_minor: 1000 },
      { title: 'D2', currency: 'USD', stage: 'won', amount_minor: 500 },
      { title: 'D3', currency: 'USD' },
    ]);
    await seedObjects(TENANT_A, typeIds.get('campaign') as string, [
      { name: 'Camp', channel: 'email', status: 'active' },
      { name: 'Old', channel: 'email', status: 'paused' },
    ]);

    async function metric(key: string): Promise<{ value: number | null; coverage: number; definition: string }> {
      const res = await call(ctx.app, {
        method: 'GET',
        path: `/v1/crm/metrics?metric=${key}`,
        ...authed(ctx.tokens.alice),
      });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      return { value: data.value, coverage: data.source_coverage, definition: data.definition };
    }

    expect((await metric('contacts_total')).value).toBe(2);
    expect((await metric('companies_total')).value).toBe(1);
    // leads: only 'new' is open
    const leads = await metric('leads_open_count');
    expect(leads.value).toBe(1);
    expect(leads.coverage).toBe(1);
    // deals: proposal and no-stage are open; won is not. D3 lacks stage, so
    // coverage over the open deals is 1/2.
    const openCount = await metric('deals_open_count');
    expect(openCount.value).toBe(2);
    expect(openCount.coverage).toBe(0.5);
    expect((await metric('deals_won_count')).value).toBe(1);
    expect((await metric('campaigns_active_count')).value).toBe(1);
    // open deals: proposal USD 1000 + no-stage USD (no amount) -> 1000, coverage 1/2
    const openValue = await metric('deals_open_value_minor');
    expect(openValue.value).toBe(1000);
    expect(openValue.coverage).toBeCloseTo(0.5);
    // won deal USD 500
    expect((await metric('deals_won_value_minor')).value).toBe(500);
  });

  it('returns null with a mixed-currencies definition for mixed currency deals', async () => {
    const typeIds = await publishedTypeIds(ctx.app, ctx.tokens.alice, TENANT_A);
    await seedObjects(TENANT_A, typeIds.get('deal') as string, [
      { title: 'D1', currency: 'USD', stage: 'proposal', amount_minor: 100 },
      { title: 'D2', currency: 'EUR', stage: 'proposal', amount_minor: 200 },
    ]);
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/crm/metrics?metric=deals_open_value_minor',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data;
    expect(data.value).toBeNull();
    expect(data.definition).toContain('mixed currencies');
    expect(data.source_coverage).toBe(1);
  });

  it('honors window and timezone parameters', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/crm/metrics?metric=contacts_total&window=7d&timezone=America/New_York',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.window).toBe('7d');
    expect(res.json().data.timezone).toBe('America/New_York');
  });

  it('rejects unknown metric, bad window and bad timezone with 400', async () => {
    for (const path of [
      '/v1/crm/metrics',
      '/v1/crm/metrics?metric=bogus',
      '/v1/crm/metrics?metric=contacts_total&window=1y',
      '/v1/crm/metrics?metric=contacts_total&timezone=Not/AZone',
    ]) {
      const res = await call(ctx.app, { method: 'GET', path, ...authed(ctx.tokens.alice) });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces auth on metrics', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/crm/metrics?metric=contacts_total',
      workspace: TENANT_A,
    });
    expect(res.statusCode).toBe(401);
  });
});
