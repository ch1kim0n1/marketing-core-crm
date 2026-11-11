import { randomUUID } from 'node:crypto';

import type { TenantContext, Capability } from '@bc/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AssistantProviderError } from '../../src/assistant/provider-openai.ts';
import type { AssistantModel } from '../../src/assistant/model.ts';
import {
  ALL_CAPABILITIES,
  call,
  createTestApp,
  PRINCIPAL_A,
  TENANT_A,
  TENANT_B,
  type TestApp,
} from '../helpers.ts';

// M11b contract tests (contract v14): governed agent plans, delegation
// authority, the action log, the management summary and assistant plans.

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp({});
  ctx.store.seedCrmTypes(TENANT_A);
  ctx.store.seedCrmTypes(TENANT_B);
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

function tenantCtx(tenantId: string, principalId: string = PRINCIPAL_A): TenantContext {
  return {
    tenantId,
    principalId,
    requestId: 'test-driver-m11b',
    capabilities: new Set<Capability>(ALL_CAPABILITIES),
  };
}

async function contactTypeId(): Promise<string> {
  return ctx.store.uow.withTenant(tenantCtx(TENANT_A), async (tx) => {
    const types = await ctx.store.objectTypes.listPublished(tx);
    const contact = types.find((type) => type.key === 'contact');
    if (contact === undefined) throw new Error('contact type missing');
    return contact.id;
  });
}

async function seedContact(name: string): Promise<{ id: string; typeId: string; version: number }> {
  const typeId = await contactTypeId();
  return ctx.store.uow.withTenant(tenantCtx(TENANT_A), async (tx) => {
    const record = await ctx.store.objects.create(tx, { type_id: typeId, data: { name } });
    return { id: record.id, typeId, version: record.version };
  });
}

function createPlanBody(steps: unknown[], title = 'Test plan') {
  return { title, steps };
}

async function proposePlan(
  token: string,
  steps: unknown[],
  title = 'Test plan',
): Promise<{ status: number; body: { data: { id: string } & Record<string, unknown> } }> {
  const res = await call(ctx.app, {
    method: 'POST',
    path: '/v1/agent/plans',
    ...authed(token),
    body: createPlanBody(steps, title),
    idempotencyKey: `plan-${randomUUID()}`,
  });
  return { status: res.statusCode, body: res.json() };
}

const createStep = (name = 'Plan contact') => ({
  type: 'object.create' as const,
  type_key: 'contact',
  data: { name },
});

async function createApiKey(scope: 'read' | 'write'): Promise<string> {
  const res = await call(ctx.app, {
    method: 'POST',
    path: '/v1/api-keys',
    ...authed(ctx.tokens.alice),
    body: { name: `key-${scope}`, scope },
  });
  expect(res.statusCode).toBe(201);
  return res.json().data.secret as string;
}

describe('M11b route authentication and authorization', () => {
  it('answers 401 without a token on every new route', async () => {
    const id = randomUUID();
    const routes: Array<{ method: 'GET' | 'POST' | 'PUT'; path: string; body?: unknown }> = [
      { method: 'POST', path: '/v1/agent/plans', body: {} },
      { method: 'GET', path: '/v1/agent/plans' },
      { method: 'GET', path: '/v1/agent/plans/pending-count' },
      { method: 'GET', path: `/v1/agent/plans/${id}` },
      { method: 'POST', path: `/v1/agent/plans/${id}/approve` },
      { method: 'POST', path: `/v1/agent/plans/${id}/reject`, body: {} },
      { method: 'POST', path: `/v1/agent/plans/${id}/undo` },
      { method: 'GET', path: '/v1/agent/actions' },
      { method: 'GET', path: '/v1/workspace/agent-authority' },
      { method: 'PUT', path: '/v1/workspace/agent-authority', body: {} },
      { method: 'GET', path: '/v1/management/summary' },
      { method: 'POST', path: '/v1/assistant/plan', body: { instruction: 'do it' } },
    ];
    for (const route of routes) {
      const res = await call(ctx.app, {
        method: route.method,
        path: route.path,
        ...(route.body !== undefined ? { body: route.body } : {}),
      });
      expect(res.statusCode, `${route.method} ${route.path}`).toBe(401);
    }
  });

  it('refuses viewers and read-only members on propose', async () => {
    for (const token of [ctx.tokens.carol, ctx.tokens.dave, ctx.tokens.erin]) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: '/v1/agent/plans',
        ...authed(token),
        body: createPlanBody([createStep()]),
        idempotencyKey: `plan-${randomUUID()}`,
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it('lets a member propose but not approve, while an admin can do both', async () => {
    const proposed = await proposePlan(ctx.tokens.frank, [createStep('Member plan')]);
    expect(proposed.status).toBe(200);
    const planId = proposed.body.data.id as string;

    const memberApprove = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.frank),
    });
    expect(memberApprove.statusCode).toBe(403);

    const adminApprove = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });
    expect(adminApprove.statusCode).toBe(200);
    expect(adminApprove.json().data.state).toBe('DONE');
  });
});

describe('POST /v1/agent/plans', () => {
  it('requires an Idempotency-Key and validates the body', async () => {
    const noKey = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.alice),
      body: createPlanBody([createStep()]),
    });
    expect(noKey.statusCode).toBe(400);

    const bad = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.alice),
      body: { title: 'x', steps: [{ type: 'object.delete' }] },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('replays the stored response for a repeated idempotency key', async () => {
    const key = `plan-${randomUUID()}`;
    const body = createPlanBody([createStep('Once')]);
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: key,
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: key,
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json().data.id).toBe(first.json().data.id);
  });

  it('stores a PROPOSED plan with a hash and expiry', async () => {
    const { status, body } = await proposePlan(ctx.tokens.alice, [createStep('Hash me')]);
    expect(status).toBe(200);
    const plan = body.data;
    expect(plan.state).toBe('PROPOSED');
    expect(plan.source).toBe('api');
    expect(plan.plan_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.auto).toBe(false);
    const steps = plan.steps as Array<{
      type: string;
      input: unknown;
      outcome: unknown;
      preview: { changes: unknown[] };
    }>;
    expect(steps).toHaveLength(1);
    expect(steps[0]?.type).toBe('object.create');
    expect(steps[0]?.input).toEqual(createStep('Hash me'));
    expect(steps[0]?.outcome).toBeNull();
    expect(steps[0]?.preview.changes.length).toBeGreaterThan(0);
    expect(Date.parse(plan.expires_at as string)).toBeGreaterThan(Date.now());
  });

  it('rejects unknown step types, bad uuids and oversized plans', async () => {
    const badUuid = await proposePlan(ctx.tokens.alice, [
      { type: 'object.update', object_id: 'nope', patch: { a: 1 }, expected_version: 1 },
    ]);
    expect(badUuid.status).toBe(400);

    const tooMany = await proposePlan(
      ctx.tokens.alice,
      Array.from({ length: 26 }, () => createStep()),
    );
    expect(tooMany.status).toBe(400);

    const badTypeKey = await proposePlan(ctx.tokens.alice, [
      { type: 'object.create', type_key: 'invoice', data: {} },
    ]);
    expect(badTypeKey.status).toBe(400);
  });
});

describe('plan visibility', () => {
  it('shows a member only their own plans while an admin sees all', async () => {
    const mine = await proposePlan(ctx.tokens.frank, [createStep('Frank plan')]);
    const other = await proposePlan(ctx.tokens.alice, [createStep('Alice plan')]);
    expect(mine.status).toBe(200);
    expect(other.status).toBe(200);

    const frankList = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.frank),
    });
    const frankPlans = frankList.json().data as Array<{ id: string; principal_id: string }>;
    expect(frankPlans).toHaveLength(1);
    expect(frankPlans[0]?.id).toBe(mine.body.data.id);

    const aliceList = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.alice),
    });
    expect((aliceList.json().data as unknown[]).length).toBe(2);

    const foreignGet = await call(ctx.app, {
      method: 'GET',
      path: `/v1/agent/plans/${other.body.data.id}`,
      ...authed(ctx.tokens.frank),
    });
    expect(foreignGet.statusCode).toBe(404);
  });

  it('returns 404 for a plan in another tenant', async () => {
    const bobPlan = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      ...authed(ctx.tokens.bob, TENANT_B),
      body: createPlanBody([createStep('Bob plan')]),
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(bobPlan.statusCode).toBe(200);
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/agent/plans/${bobPlan.json().data.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(404);
  });

  it('supports the state filter', async () => {
    await proposePlan(ctx.tokens.alice, [createStep('Filtered')]);
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans?state=PROPOSED',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect((res.json().data as unknown[]).length).toBe(1);
    const bad = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans?state=NOPE',
      ...authed(ctx.tokens.alice),
    });
    expect(bad.statusCode).toBe(400);
  });
});

describe('approve, reject and undo', () => {
  it('approve executes the plan and changes the record', async () => {
    const contact = await seedContact('Before');
    const { body } = await proposePlan(ctx.tokens.alice, [
      {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'After' },
        expected_version: contact.version,
      },
    ]);
    const planId = body.data.id as string;

    const approved = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });
    expect(approved.statusCode).toBe(200);
    const plan = approved.json().data;
    expect(plan.state).toBe('DONE');
    expect(plan.decided_by).toBe(PRINCIPAL_A);
    expect(plan.steps[0].outcome.state).toBe('done');
    expect(plan.steps[0].outcome.result.before).toEqual({ name: 'Before' });

    const record = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.objects.get(tx, contact.id),
    );
    expect(record?.data.name).toBe('After');
  });

  it('a second approve answers CONFLICT', async () => {
    const { body } = await proposePlan(ctx.tokens.alice, [createStep('Twice')]);
    const planId = body.data.id as string;
    await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('CONFLICT');
  });

  it('reject stores the reason and refuses a second decision', async () => {
    const { body } = await proposePlan(ctx.tokens.alice, [createStep('No')]);
    const planId = body.data.id as string;
    const rejected = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/reject`,
      ...authed(ctx.tokens.alice),
      body: { reason: 'not needed' },
    });
    expect(rejected.statusCode).toBe(200);
    expect(rejected.json().data.state).toBe('REJECTED');
    expect(rejected.json().data.reject_reason).toBe('not needed');

    const again = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/reject`,
      ...authed(ctx.tokens.alice),
      body: {},
    });
    expect(again.statusCode).toBe(409);
  });

  it('undo restores values and a second undo conflicts', async () => {
    const contact = await seedContact('Original');
    const { body } = await proposePlan(ctx.tokens.alice, [
      {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'Changed' },
        expected_version: contact.version,
      },
    ]);
    const planId = body.data.id as string;
    await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });

    const undone = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/undo`,
      ...authed(ctx.tokens.alice),
    });
    expect(undone.statusCode).toBe(200);
    expect(undone.json().data.state).toBe('UNDONE');
    expect(undone.json().data.undone_at).not.toBeNull();
    expect(undone.json().data.steps[0].outcome.state).toBe('undone');

    const record = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.objects.get(tx, contact.id),
    );
    expect(record?.data.name).toBe('Original');

    const second = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/undo`,
      ...authed(ctx.tokens.alice),
    });
    expect(second.statusCode).toBe(409);
  });

  it('a tampered plan hash is refused and stays PROPOSED', async () => {
    // Store a plan whose hash does not match its steps, as if tampered.
    const doctored = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.agentPlans.create(tx, {
        title: 'Doctored',
        source: 'api',
        steps: [createStep('Real')],
        plan_hash: 'a'.repeat(64),
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
        auto: false,
      }),
    );
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${doctored.id}/approve`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.message).toBe('The plan changed since it was proposed.');
    const after = await call(ctx.app, {
      method: 'GET',
      path: `/v1/agent/plans/${doctored.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(after.json().data.state).toBe('PROPOSED');
  });

  it('a stale version fails the plan without running later steps', async () => {
    const contact = await seedContact('Stable');
    const { body } = await proposePlan(ctx.tokens.alice, [
      {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'First' },
        expected_version: contact.version,
      },
      {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'Second' },
        expected_version: 999,
      },
    ]);
    const planId = body.data.id as string;
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const plan = res.json().data;
    expect(plan.state).toBe('FAILED');
    expect(plan.execution_error).toBeTruthy();
    const states = plan.steps.map((step: { outcome: { state: string } | null }) => step.outcome?.state);
    expect(states).toEqual(['skipped', 'failed']);

    const record = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.objects.get(tx, contact.id),
    );
    expect(record?.data.name).toBe('Stable');
    expect(record?.version).toBe(contact.version);
  });
});

describe('API key restrictions', () => {
  it('refuses decisions and authority writes with the exact message', async () => {
    const writeKey = await createApiKey('write');
    const { body } = await proposePlan(ctx.tokens.alice, [createStep('Key plan')]);
    const planId = body.data.id as string;

    for (const action of ['approve', 'reject', 'undo'] as const) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: `/v1/agent/plans/${planId}/${action}`,
        token: writeKey,
        workspace: TENANT_A,
        body: {},
      });
      expect(res.statusCode, action).toBe(403);
      expect(res.json().error.message, action).toBe('API keys cannot decide or run plans.');
    }

    const put = await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      token: writeKey,
      workspace: TENANT_A,
      body: {},
    });
    expect(put.statusCode).toBe(403);
    expect(put.json().error.message).toBe('API keys cannot decide or run plans.');
  });

  it('lets a write key propose but not a read key', async () => {
    const writeKey = await createApiKey('write');
    const ok = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      token: writeKey,
      workspace: TENANT_A,
      body: createPlanBody([createStep('Key propose')]),
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().data.source).toBe('api');

    const readKey = await createApiKey('read');
    const denied = await call(ctx.app, {
      method: 'POST',
      path: '/v1/agent/plans',
      token: readKey,
      workspace: TENANT_A,
      body: createPlanBody([createStep('Read propose')]),
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(denied.statusCode).toBe(403);
  });
});

describe('delegation authority', () => {
  it('reads an empty authority and replaces it whole', async () => {
    const empty = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json().data).toEqual({});

    const put = await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
      body: {
        'object.update': { mode: 'auto', daily_limit: 2 },
        'object.create': { mode: 'never' },
      },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().data).toEqual({
      'object.update': { mode: 'auto', daily_limit: 2 },
      'object.create': { mode: 'never' },
    });

    const read = await call(ctx.app, {
      method: 'GET',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
    });
    expect(read.json().data).toEqual(put.json().data);
  });

  it('validates authority input', async () => {
    const res = await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
      body: { 'object.update': { mode: 'auto', daily_limit: 501 } },
    });
    expect(res.statusCode).toBe(400);
    const bad = await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
      body: { 'object.delete': { mode: 'auto' } },
    });
    expect(bad.statusCode).toBe(400);
  });

  it('requires workspace:admin for writes', async () => {
    const res = await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.frank),
      body: { 'object.update': { mode: 'never' } },
    });
    expect(res.statusCode).toBe(403);
  });

  it('never refuses plans containing that step type', async () => {
    await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
      body: { 'object.update': { mode: 'never' } },
    });
    const contact = await seedContact('Never');
    const res = await proposePlan(ctx.tokens.alice, [
      {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'X' },
        expected_version: contact.version,
      },
    ]);
    expect(res.status).toBe(400);
  });

  it('auto runs at proposal and the plan over the daily limit queues', async () => {
    await call(ctx.app, {
      method: 'PUT',
      path: '/v1/workspace/agent-authority',
      ...authed(ctx.tokens.alice),
      body: { 'object.create': { mode: 'auto', daily_limit: 2 } },
    });

    const first = await proposePlan(ctx.tokens.alice, [createStep('Auto 1')]);
    expect(first.status).toBe(200);
    expect(first.body.data.state).toBe('DONE');
    expect(first.body.data.auto).toBe(true);

    const second = await proposePlan(ctx.tokens.alice, [createStep('Auto 2')]);
    expect(second.body.data.state).toBe('DONE');

    const third = await proposePlan(ctx.tokens.alice, [createStep('Auto 3')]);
    expect(third.body.data.state).toBe('PROPOSED');
    expect(third.body.data.auto).toBe(false);
  });
});

describe('expiry', () => {
  it('reports EXPIRED on read and refuses decisions', async () => {
    await ctx.app.close();
    ctx = await createTestApp({ agentPlanTtlHours: -1 });
    ctx.store.seedCrmTypes(TENANT_A);
    const { body } = await proposePlan(ctx.tokens.alice, [createStep('Old')]);
    expect(body.data.state).toBe('EXPIRED');

    const approve = await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${body.data.id}/approve`,
      ...authed(ctx.tokens.alice),
    });
    expect(approve.statusCode).toBe(409);

    const count = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans/pending-count',
      ...authed(ctx.tokens.alice),
    });
    expect(count.json().data.count).toBe(0);
  });
});

describe('pending count and action log', () => {
  it('counts open plans per scope', async () => {
    await proposePlan(ctx.tokens.frank, [createStep('F1')]);
    await proposePlan(ctx.tokens.frank, [createStep('F2')]);
    await proposePlan(ctx.tokens.alice, [createStep('A1')]);

    const frank = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans/pending-count',
      ...authed(ctx.tokens.frank),
    });
    expect(frank.json().data.count).toBe(2);

    const alice = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/plans/pending-count',
      ...authed(ctx.tokens.alice),
    });
    expect(alice.json().data.count).toBe(3);
  });

  it('lists proposed, executed, rejected and undone events', async () => {
    ctx.store.seedMember(TENANT_A, {
      principal_id: PRINCIPAL_A,
      role: 'owner',
      role_id: 'role-owner',
      email: 'alice@example.test',
      capabilities: [],
      created_at: '2026-01-01T00:00:00.000Z',
    });
    const contact = await seedContact('Log');
    const { body } = await proposePlan(ctx.tokens.alice, [
      {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'Logged' },
        expected_version: contact.version,
      },
    ], 'Logged plan');
    const planId = body.data.id as string;
    await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/approve`,
      ...authed(ctx.tokens.alice),
    });
    await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${planId}/undo`,
      ...authed(ctx.tokens.alice),
    });
    const second = await proposePlan(ctx.tokens.alice, [createStep('Rejected')], 'Rejected plan');
    await call(ctx.app, {
      method: 'POST',
      path: `/v1/agent/plans/${second.body.data.id}/reject`,
      ...authed(ctx.tokens.alice),
      body: {},
    });

    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/actions?limit=50',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const events = res.json().data as Array<Record<string, unknown>>;
    const forPlan = events.filter((event) => event.plan_id === planId);
    expect(forPlan.map((event) => event.event).sort()).toEqual(['executed', 'proposed', 'undone']);
    const executed = forPlan.find((event) => event.event === 'executed');
    expect(executed?.objects).toEqual([{ id: contact.id, step: 'object.update' }]);
    expect(executed?.actor_role).toBeTruthy();
    const rejectedEvent = events.find(
      (event) => event.plan_id === second.body.data.id && event.event === 'rejected',
    );
    expect(rejectedEvent).toBeDefined();
  });

  it('requires agent:plan for the action log', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/agent/actions',
      ...authed(ctx.tokens.dave),
    });
    expect(res.statusCode).toBe(403);
  });
});

describe('management summary', () => {
  it('returns the summary shape and counts', async () => {
    ctx.store.seedMember(TENANT_A, {
      principal_id: PRINCIPAL_A,
      role: 'owner',
      role_id: 'role-owner',
      email: 'alice@example.test',
      capabilities: [],
      created_at: '2026-01-01T00:00:00.000Z',
    });
    await proposePlan(ctx.tokens.alice, [createStep('Summary')]);
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/management/summary?days=7',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const summary = res.json().data;
    expect(summary.days).toBe(7);
    expect(summary.agent.pending).toBe(1);
    expect(summary.agent.proposed).toBe(1);
    expect(summary.people.length).toBeGreaterThan(0);
    expect(summary.imports).toEqual({ running: 0, completed: 0, failed: 0 });
    expect(summary.records).toEqual({ created: 0, updated: 0, archived: 0 });
    expect(Array.isArray(summary.recent)).toBe(true);

    const bad = await call(ctx.app, {
      method: 'GET',
      path: '/v1/management/summary?days=91',
      ...authed(ctx.tokens.alice),
    });
    expect(bad.statusCode).toBe(400);
  });

  it('requires audit:read', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/management/summary',
      ...authed(ctx.tokens.frank),
    });
    expect(res.statusCode).toBe(403);
    const ok = await call(ctx.app, {
      method: 'GET',
      path: '/v1/management/summary',
      ...authed(ctx.tokens.erin),
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe('POST /v1/assistant/plan', () => {
  function fakeModel(plan: { title: string; steps: unknown }): AssistantModel {
    return {
      async complete() {
        return { answer: 'unused', cited_ids: [], insufficient: true };
      },
      async plan() {
        return plan;
      },
    };
  }

  it('answers 503 NOT_CONFIGURED with no model', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'create a contact' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('NOT_CONFIGURED');
  });

  it('answers 503 NOT_CONFIGURED, not 500, when the provider fails', async () => {
    await ctx.app.close();
    ctx = await createTestApp({
      assistant: {
        model: {
          async complete() {
            return { answer: 'unused', cited_ids: [], insufficient: true };
          },
          async plan() {
            throw new AssistantProviderError('Model request failed with status 400');
          },
        },
      },
    });
    ctx.store.seedCrmTypes(TENANT_A);
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'create a contact' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('NOT_CONFIGURED');
    expect(JSON.stringify(res.json())).not.toContain('status 400');
  });

  it('answers 403 AI_DISABLED before any model call', async () => {
    await ctx.app.close();
    ctx = await createTestApp({
      assistant: { model: fakeModel({ title: 'x', steps: [createStep()] }) },
    });
    ctx.store.seedCrmTypes(TENANT_A);
    await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.aiSettings.setAiEnabled(tx, false),
    );
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'create a contact' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('AI_DISABLED');
  });

  it('accepts a valid model plan and stores it as assistant source', async () => {
    await ctx.app.close();
    ctx = await createTestApp({
      assistant: {
        model: fakeModel({
          title: 'Assistant draft',
          steps: [createStep('From assistant')],
        }),
      },
    });
    ctx.store.seedCrmTypes(TENANT_A);
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'create a contact for the new lead' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    const plan = res.json().data;
    expect(plan.source).toBe('assistant');
    expect(plan.state).toBe('PROPOSED');
    expect(plan.title).toBe('Assistant draft');
  });

  it('refuses a model id outside the retrieved set with 422', async () => {
    await ctx.app.close();
    ctx = await createTestApp({
      assistant: {
        model: fakeModel({
          title: 'Bad id',
          steps: [
            {
              type: 'object.update',
              object_id: randomUUID(),
              patch: { name: 'X' },
              expected_version: 1,
            },
          ],
        }),
      },
    });
    ctx.store.seedCrmTypes(TENANT_A);
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'update the contact record' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    expect(res.json().error.message).toBe('The assistant suggested a record it was not given.');
  });

  it('refuses invalid model output with 422', async () => {
    await ctx.app.close();
    ctx = await createTestApp({
      assistant: {
        model: fakeModel({ title: 'Bad', steps: [{ type: 'object.delete' }] }),
      },
    });
    ctx.store.seedCrmTypes(TENANT_A);
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'delete everything' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('never writes raw model output to logs', async () => {
    const { PassThrough } = await import('node:stream');
    const stream = new PassThrough();
    let logged = '';
    stream.on('data', (chunk) => {
      logged += chunk.toString();
    });
    await ctx.app.close();
    ctx = await createTestApp({
      assistant: {
        model: fakeModel({
          title: 'Quiet title',
          steps: [createStep('Quiet contact')],
        }),
      },
      logStream: stream,
    });
    ctx.store.seedCrmTypes(TENANT_A);
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/assistant/plan',
      ...authed(ctx.tokens.alice),
      body: { instruction: 'make a contact' },
      idempotencyKey: `plan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(logged).not.toContain('type_key');
    expect(logged).not.toContain('Quiet contact');
  });
});
