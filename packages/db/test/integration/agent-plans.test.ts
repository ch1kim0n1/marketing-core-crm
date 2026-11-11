import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type {
  AgentPlanRecord,
  AgentPlanRepository,
  AgentStep,
  AgentStepOutcome,
} from '@bc/contracts';

import { ctxFor, setupTestDb, withGuc, type TenantFixture, type TestDb } from './helpers.ts';

// M11b database tests (lane db12): agent plan storage, authority, action log
// and the management summary. One throwaway database per run with the d12_
// prefix. tenant-a carries the plan lifecycle and action log; tenant-b carries
// the management summary and the cross-tenant read check.

let testDb: TestDb;

beforeAll(async () => {
  testDb = await setupTestDb('d12_');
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

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function planHash(): string {
  return randomBytes(32).toString('hex');
}

function defaultStep(): AgentStep {
  return {
    type: 'object.update',
    object_id: randomUUID(),
    patch: { name: 'Plan field' },
    expected_version: 1,
  };
}

type PlanInput = Parameters<AgentPlanRepository['create']>[1];

function planInput(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    title: 'Test plan',
    source: 'api',
    steps: [defaultStep()],
    plan_hash: planHash(),
    expires_at: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    auto: false,
    ...overrides,
  };
}

function doneStep(step: number, type: AgentStepOutcome['type'], objectId?: string): AgentStepOutcome {
  return {
    step,
    type,
    state: 'done',
    result: objectId === undefined ? {} : { object_id: objectId, after_version: 1 },
  };
}

async function createPlan(
  fixture: TenantFixture,
  requestId: string,
  overrides: Partial<PlanInput> = {},
): Promise<AgentPlanRecord> {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor(fixture, requestId), (tx) =>
    db.agentPlans.create(tx, planInput(overrides)),
  );
}

async function getPlan(fixture: TenantFixture, requestId: string, id: string) {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor(fixture, requestId), (tx) => db.agentPlans.get(tx, id));
}

describe('agent plan lifecycle', () => {
  it('creates, reads and lists plans', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const expires = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const created = await createPlan(tenantA, 'pl-1', { title: 'First plan', expires_at: expires });
    expect(created.state).toBe('PROPOSED');
    expect(created.title).toBe('First plan');
    expect(created.source).toBe('api');
    expect(created.principal_id).toBe(tenantA.principalId);
    expect(created.plan_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(created.steps).toHaveLength(1);
    expect(created.decided_at).toBeNull();
    expect(created.decided_by).toBeNull();
    expect(created.reject_reason).toBeNull();
    expect(created.auto).toBe(false);
    expect(created.execution).toBeNull();
    expect(Date.parse(created.expires_at)).toBe(Date.parse(expires));

    const got = await getPlan(tenantA, 'pl-2', created.id);
    expect(got?.id).toBe(created.id);
    expect(got?.steps).toEqual(created.steps);
    expect(got?.state).toBe('PROPOSED');

    expect(await getPlan(tenantA, 'pl-3', randomUUID())).toBeNull();

    const invalid = await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'pl-4'), (tx) =>
        db.agentPlans.create(tx, planInput({ plan_hash: 'not-a-hash' })),
      ),
      'VALIDATION_ERROR',
    );
    expect(invalid.message).toContain('plan_hash');
  });

  it('lists newest first with filters, stable order and an opaque cursor', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const p1 = await createPlan(tenantA, 'ls-1', { title: 'List one' });
    const p2 = await createPlan(tenantA, 'ls-2', { title: 'List two' });
    const p3 = await createPlan(tenantA, 'ls-3', { title: 'List three' });

    const all = await db.uow.withTenant(ctxFor(tenantA, 'ls-4'), (tx) =>
      db.agentPlans.list(tx, { limit: 100 }),
    );
    const ids = all.items.map((item) => item.id);
    for (const plan of [p1, p2, p3]) {
      expect(ids).toContain(plan.id);
    }
    // Stable order: created_at descending (id breaks ties in SQL).
    for (let i = 1; i < all.items.length; i += 1) {
      const prev = all.items[i - 1];
      const curr = all.items[i];
      if (prev === undefined || curr === undefined) throw new Error('unreachable');
      expect(Date.parse(prev.created_at)).toBeGreaterThanOrEqual(Date.parse(curr.created_at));
    }

    // Cursor paging returns every row exactly once.
    const paged: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 50; page += 1) {
      const result = await db.uow.withTenant(ctxFor(tenantA, `ls-p${page}`), (tx) =>
        db.agentPlans.list(tx, { limit: 2, cursor: cursor ?? undefined }),
      );
      paged.push(...result.items.map((item) => item.id));
      cursor = result.nextCursor;
      if (cursor === null) break;
    }
    expect(paged).toHaveLength(all.items.length);
    expect(new Set(paged).size).toBe(paged.length);
    expect([...paged].sort()).toEqual([...ids].sort());

    // principal_id filter and invalid inputs.
    const own = await db.uow.withTenant(ctxFor(tenantA, 'ls-5'), (tx) =>
      db.agentPlans.list(tx, { principal_id: tenantA.principalId, limit: 100 }),
    );
    expect(own.items.length).toBe(all.items.length);
    const other = await db.uow.withTenant(ctxFor(tenantA, 'ls-6'), (tx) =>
      db.agentPlans.list(tx, { principal_id: randomUUID() }),
    );
    expect(other.items).toHaveLength(0);
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'ls-7'), (tx) => db.agentPlans.list(tx, { limit: 0 })),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'ls-8'), (tx) =>
        db.agentPlans.list(tx, { limit: 2, cursor: 'bogus' }),
      ),
      'VALIDATION_ERROR',
    );
  });

  it('computes EXPIRED for proposed plans past expires_at', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const before = await db.uow.withTenant(ctxFor(tenantA, 'ex-0'), (tx) =>
      db.agentPlans.pendingCount(tx),
    );
    const expired = await createPlan(tenantA, 'ex-1', {
      title: 'Expired plan',
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });

    const got = await getPlan(tenantA, 'ex-2', expired.id);
    expect(got?.state).toBe('EXPIRED');

    const expiredList = await db.uow.withTenant(ctxFor(tenantA, 'ex-3'), (tx) =>
      db.agentPlans.list(tx, { state: 'EXPIRED', limit: 100 }),
    );
    expect(expiredList.items.map((item) => item.id)).toContain(expired.id);

    const proposedList = await db.uow.withTenant(ctxFor(tenantA, 'ex-4'), (tx) =>
      db.agentPlans.list(tx, { state: 'PROPOSED', limit: 100 }),
    );
    expect(proposedList.items.map((item) => item.id)).not.toContain(expired.id);

    const after = await db.uow.withTenant(ctxFor(tenantA, 'ex-5'), (tx) =>
      db.agentPlans.pendingCount(tx),
    );
    expect(after).toBe(before);
  });

  it('rejects an open plan once and refuses decided, expired and unknown plans', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const plan = await createPlan(tenantA, 'rj-1', { title: 'Reject me' });
    const rejected = await db.uow.withTenant(ctxFor(tenantA, 'rj-2'), (tx) =>
      db.agentPlans.reject(tx, plan.id, 'Not needed'),
    );
    expect(rejected.state).toBe('REJECTED');
    expect(rejected.decided_by).toBe(tenantA.principalId);
    expect(rejected.decided_at).not.toBeNull();
    expect(rejected.reject_reason).toBe('Not needed');
    expect(rejected.execution).toBeNull();

    const { rows: audits } = await testDb.admin.query<{ capability: string; outcome: string }>(
      `SELECT capability, outcome FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'agent_plan' AND target_id = $2`,
      [tenantA.tenantId, plan.id],
    );
    expect(audits).toContainEqual({ capability: 'agent:execute', outcome: 'rejected' });

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'rj-3'), (tx) => db.agentPlans.reject(tx, plan.id, null)),
      'CONFLICT',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'rj-4'), (tx) =>
        db.agentPlans.reject(tx, randomUUID(), null),
      ),
      'NOT_FOUND',
    );
    const expired = await createPlan(tenantA, 'rj-5', {
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'rj-6'), (tx) => db.agentPlans.reject(tx, expired.id, null)),
      'CONFLICT',
    );
  });

  it('records a DONE execution with approval, steps and audit', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const plan = await createPlan(tenantA, 'dn-1', { title: 'Run me' });
    const objectA = randomUUID();
    const objectB = randomUUID();
    const steps: AgentStepOutcome[] = [
      doneStep(0, 'object.create', objectA),
      {
        step: 1,
        type: 'object.update',
        state: 'done',
        result: { object_id: objectB, before_version: 2, after_version: 3, before: { name: 'Old' } },
      },
    ];
    const done = await db.uow.withTenant(ctxFor(tenantA, 'dn-2'), (tx) =>
      db.agentPlans.recordExecution(tx, plan.id, { outcome: 'DONE', steps }),
    );
    expect(done.state).toBe('DONE');
    expect(done.decided_by).toBe(tenantA.principalId);
    expect(done.decided_at).not.toBeNull();
    expect(done.execution?.finished_at).not.toBeNull();
    expect(done.execution?.error).toBeNull();
    expect(done.execution?.undone_at).toBeNull();
    expect(done.execution?.steps).toEqual(steps);

    const { rows: approvals } = await testDb.admin.query<{
      approved_by: string;
      plan_hash: string;
      expires_at: Date;
    }>(
      `SELECT approved_by, plan_hash, expires_at FROM public.agent_approvals WHERE plan_id = $1`,
      [plan.id],
    );
    expect(approvals).toHaveLength(1);
    expect(approvals[0]?.approved_by).toBe(tenantA.principalId);
    expect(approvals[0]?.plan_hash).toBe(plan.plan_hash);
    expect(approvals[0]?.expires_at.getTime()).toBeLessThanOrEqual(Date.now());

    const { rows: executions } = await testDb.admin.query<{ state: string; error: string | null }>(
      `SELECT state, error FROM public.agent_executions WHERE plan_id = $1`,
      [plan.id],
    );
    expect(executions).toEqual([{ state: 'DONE', error: null }]);

    const { rows: stepRows } = await testDb.admin.query<{
      step_number: number;
      capability: string;
      state: string;
    }>(
      `SELECT s.step_number, s.capability, s.state
       FROM public.agent_execution_steps s
       JOIN public.agent_executions e ON e.tenant_id = s.tenant_id AND e.id = s.execution_id
       WHERE e.plan_id = $1
       ORDER BY s.step_number`,
      [plan.id],
    );
    expect(stepRows).toEqual([
      { step_number: 0, capability: 'object.create', state: 'done' },
      { step_number: 1, capability: 'object.update', state: 'done' },
    ]);

    const { rows: audits } = await testDb.admin.query<{ capability: string; outcome: string }>(
      `SELECT capability, outcome FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'agent_plan' AND target_id = $2`,
      [tenantA.tenantId, plan.id],
    );
    expect(audits).toContainEqual({ capability: 'agent:execute', outcome: 'executed' });
  });

  it('records a FAILED execution with error and skipped steps', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const plan = await createPlan(tenantA, 'fl-1', { title: 'Will fail' });
    const steps: AgentStepOutcome[] = [
      { step: 0, type: 'object.update', state: 'failed', result: { error: 'Version conflict' } },
      { step: 1, type: 'object.update', state: 'skipped', result: { error: 'Earlier step failed' } },
    ];
    const failed = await db.uow.withTenant(ctxFor(tenantA, 'fl-2'), (tx) =>
      db.agentPlans.recordExecution(tx, plan.id, {
        outcome: 'FAILED',
        error: 'Version conflict',
        steps,
      }),
    );
    expect(failed.state).toBe('FAILED');
    expect(failed.execution?.error).toBe('Version conflict');
    expect(failed.execution?.steps).toEqual(steps);

    const { rows: approvals } = await testDb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.agent_approvals WHERE plan_id = $1`,
      [plan.id],
    );
    expect(approvals[0]?.n).toBe(1);

    const { rows: audits } = await testDb.admin.query<{ outcome: string }>(
      `SELECT outcome FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'agent_plan' AND target_id = $2`,
      [tenantA.tenantId, plan.id],
    );
    expect(audits.map((row) => row.outcome)).toContain('failed');
  });

  it('refuses recordExecution on a decided or expired plan', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const steps: AgentStepOutcome[] = [doneStep(0, 'object.update')];

    const plan = await createPlan(tenantA, 'dc-1');
    await db.uow.withTenant(ctxFor(tenantA, 'dc-2'), (tx) =>
      db.agentPlans.recordExecution(tx, plan.id, { outcome: 'DONE', steps }),
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'dc-3'), (tx) =>
        db.agentPlans.recordExecution(tx, plan.id, { outcome: 'DONE', steps }),
      ),
      'CONFLICT',
    );

    const rejected = await createPlan(tenantA, 'dc-4');
    await db.uow.withTenant(ctxFor(tenantA, 'dc-5'), (tx) => db.agentPlans.reject(tx, rejected.id, null));
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'dc-6'), (tx) =>
        db.agentPlans.recordExecution(tx, rejected.id, { outcome: 'DONE', steps }),
      ),
      'CONFLICT',
    );

    const expired = await createPlan(tenantA, 'dc-7', {
      expires_at: new Date(Date.now() - 1000).toISOString(),
    });
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'dc-8'), (tx) =>
        db.agentPlans.recordExecution(tx, expired.id, { outcome: 'DONE', steps }),
      ),
      'CONFLICT',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'dc-9'), (tx) =>
        db.agentPlans.recordExecution(tx, randomUUID(), { outcome: 'DONE', steps }),
      ),
      'NOT_FOUND',
    );
  });

  it('undoes a DONE plan once and merges skip reasons into step results', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const plan = await createPlan(tenantA, 'ud-1', { title: 'Undo me' });
    const createdId = randomUUID();
    const updatedId = randomUUID();
    await db.uow.withTenant(ctxFor(tenantA, 'ud-2'), (tx) =>
      db.agentPlans.recordExecution(tx, plan.id, {
        outcome: 'DONE',
        steps: [
          doneStep(0, 'object.create', createdId),
          {
            step: 1,
            type: 'object.update',
            state: 'done',
            result: {
              object_id: updatedId,
              before_version: 4,
              after_version: 5,
              before: { name: 'Before' },
            },
          },
        ],
      }),
    );

    const undoSteps: AgentStepOutcome[] = [
      { step: 1, type: 'object.update', state: 'skipped', result: { error: 'Changed since the plan ran' } },
      { step: 0, type: 'object.create', state: 'undone', result: {} },
    ];
    const undone = await db.uow.withTenant(ctxFor(tenantA, 'ud-3'), (tx) =>
      db.agentPlans.recordUndo(tx, plan.id, undoSteps),
    );
    expect(undone.state).toBe('UNDONE');
    expect(undone.execution?.undone_at).not.toBeNull();
    const byStep = new Map((undone.execution?.steps ?? []).map((step) => [step.step, step]));
    expect(byStep.get(0)?.state).toBe('undone');
    const skipped = byStep.get(1);
    expect(skipped?.state).toBe('skipped');
    expect(skipped?.result['error']).toBe('Changed since the plan ran');
    // The stored result keeps the ids and versions from the original run.
    expect(skipped?.result['object_id']).toBe(updatedId);
    expect(skipped?.result['after_version']).toBe(5);

    const { rows: execRows } = await testDb.admin.query<{ undone_by: string }>(
      `SELECT undone_by FROM public.agent_executions
       WHERE plan_id = $1 ORDER BY started_at DESC LIMIT 1`,
      [plan.id],
    );
    expect(execRows[0]?.undone_by).toBe(tenantA.principalId);

    const { rows: audits } = await testDb.admin.query<{ outcome: string }>(
      `SELECT outcome FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'agent_plan' AND target_id = $2`,
      [tenantA.tenantId, plan.id],
    );
    expect(audits.map((row) => row.outcome)).toContain('undone');

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'ud-4'), (tx) => db.agentPlans.recordUndo(tx, plan.id, undoSteps)),
      'CONFLICT',
    );
    const other = await createPlan(tenantA, 'ud-5');
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'ud-6'), (tx) => db.agentPlans.recordUndo(tx, other.id, undoSteps)),
      'CONFLICT',
    );
  });

  it('counts auto steps only for auto DONE executions of today', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const autoPlan = await createPlan(tenantA, 'at-1', { auto: true });
    await db.uow.withTenant(ctxFor(tenantA, 'at-2'), (tx) =>
      db.agentPlans.recordExecution(tx, autoPlan.id, {
        outcome: 'DONE',
        steps: [
          doneStep(0, 'object.update'),
          doneStep(1, 'object.update'),
          doneStep(2, 'object.create'),
        ],
      }),
    );

    const manualPlan = await createPlan(tenantA, 'at-3');
    await db.uow.withTenant(ctxFor(tenantA, 'at-4'), (tx) =>
      db.agentPlans.recordExecution(tx, manualPlan.id, {
        outcome: 'DONE',
        steps: [doneStep(0, 'object.update')],
      }),
    );

    const failedAuto = await createPlan(tenantA, 'at-5', { auto: true });
    await db.uow.withTenant(ctxFor(tenantA, 'at-6'), (tx) =>
      db.agentPlans.recordExecution(tx, failedAuto.id, {
        outcome: 'FAILED',
        error: 'Step failed',
        steps: [{ step: 0, type: 'object.update', state: 'failed', result: { error: 'Step failed' } }],
      }),
    );

    const countFor = (type: AgentStepOutcome['type']) =>
      db.uow.withTenant(ctxFor(tenantA, `at-c-${type}`), (tx) => db.agentPlans.autoStepsToday(tx, type));

    // Only the two object.update steps of the auto DONE plan count; the manual
    // plan and the failed auto execution do not.
    expect(await countFor('object.update')).toBe(2);
    expect(await countFor('object.create')).toBe(1);
    expect(await countFor('deal.move_stage')).toBe(0);

    // Steps of an execution started yesterday are outside the UTC day window.
    await testDb.admin.query(
      `UPDATE public.agent_executions SET started_at = now() - interval '2 days'
       WHERE plan_id = $1`,
      [autoPlan.id],
    );
    expect(await countFor('object.update')).toBe(0);
    expect(await countFor('object.create')).toBe(0);
  });
});

describe('agent authority', () => {
  it('stores and returns the authority object without touching model settings', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const initial = await db.uow.withTenant(ctxFor(tenantA, 'au-1'), (tx) =>
      db.agentAuthority.get(tx),
    );
    expect(initial).toEqual({});

    // Model key and AI switch share the workspace_settings row.
    await db.uow.withTenant(ctxFor(tenantA, 'au-2'), async (tx) => {
      await db.workspaceSettings.setModel(tx, {
        provider: 'openai',
        model: 'gpt-5-mini',
        key_sealed: 'sealed-test-key',
        last4: 'wxyz',
      });
      await db.aiSettings.setAiEnabled(tx, false);
    });

    const authority = {
      'object.update': { mode: 'auto' as const, daily_limit: 50 },
      'object.create': { mode: 'approve' as const },
      'deal.move_stage': { mode: 'never' as const },
    };
    const stored = await db.uow.withTenant(ctxFor(tenantA, 'au-3'), (tx) =>
      db.agentAuthority.set(tx, authority),
    );
    expect(stored).toEqual(authority);

    const got = await db.uow.withTenant(ctxFor(tenantA, 'au-4'), (tx) => db.agentAuthority.get(tx));
    expect(got).toEqual(authority);

    const model = await db.uow.withTenant(ctxFor(tenantA, 'au-5'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(model?.model).toBe('gpt-5-mini');
    expect(model?.last4).toBe('wxyz');
    expect(model?.key_sealed).toBe('sealed-test-key');

    const ai = await db.uow.withTenant(ctxFor(tenantA, 'au-6'), (tx) => db.aiSettings.getAi(tx));
    expect(ai.ai_enabled).toBe(false);

    const { rows: audits } = await testDb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'workspace_settings'
         AND capability = 'workspace:admin'`,
      [tenantA.tenantId],
    );
    expect(audits[0]?.n).toBeGreaterThanOrEqual(2);
  });
});

describe('agent action log', () => {
  it('lists all five events newest first with actor, role, email and objects', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    // An accepted invitation gives the actor an email, like a member who joined
    // by link. The seed owner has none, so this also proves the null path is
    // covered by other entries only if it were absent; here every event shares
    // the actor.
    await testDb.admin.query(
      `INSERT INTO public.workspace_invitations
         (tenant_id, role_id, email_normalized, token_sha256, created_by, expires_at, accepted_at, accepted_by)
       VALUES ($1, $2, 'owner@example.test', $3, $4, now() + interval '7 days', now(), $4)`,
      [tenantA.tenantId, tenantA.roleId, randomBytes(32).toString('hex'), tenantA.principalId],
    );

    const pExec = await createPlan(tenantA, 'al-e', { title: 'Exec plan' });
    const objectIds = Array.from({ length: 6 }, () => randomUUID());
    await db.uow.withTenant(ctxFor(tenantA, 'al-e2'), (tx) =>
      db.agentPlans.recordExecution(tx, pExec.id, {
        outcome: 'DONE',
        steps: objectIds.map((id, index) => doneStep(index, 'object.update', id)),
      }),
    );

    const pFail = await createPlan(tenantA, 'al-f', { title: 'Fail plan' });
    await db.uow.withTenant(ctxFor(tenantA, 'al-f2'), (tx) =>
      db.agentPlans.recordExecution(tx, pFail.id, {
        outcome: 'FAILED',
        error: 'Step failed',
        steps: [{ step: 0, type: 'object.update', state: 'failed', result: { error: 'Step failed' } }],
      }),
    );

    const pRej = await createPlan(tenantA, 'al-r', { title: 'Reject plan' });
    await db.uow.withTenant(ctxFor(tenantA, 'al-r2'), (tx) =>
      db.agentPlans.reject(tx, pRej.id, 'No'),
    );

    const pUndo = await createPlan(tenantA, 'al-u', { title: 'Undo plan' });
    await db.uow.withTenant(ctxFor(tenantA, 'al-u2'), (tx) =>
      db.agentPlans.recordExecution(tx, pUndo.id, {
        outcome: 'DONE',
        steps: [doneStep(0, 'object.create', randomUUID())],
      }),
    );
    await db.uow.withTenant(ctxFor(tenantA, 'al-u3'), (tx) =>
      db.agentPlans.recordUndo(tx, pUndo.id, [
        { step: 0, type: 'object.create', state: 'undone', result: {} },
      ]),
    );

    const page = await db.uow.withTenant(ctxFor(tenantA, 'al-1'), (tx) =>
      db.agentActions.list(tx, { limit: 100 }),
    );
    const byId = new Map(page.items.map((entry) => [entry.id, entry]));

    const proposed = byId.get(`${pExec.id}:proposed`);
    expect(proposed).toMatchObject({
      event: 'proposed',
      plan_id: pExec.id,
      title: 'Exec plan',
      source: 'api',
      actor_id: tenantA.principalId,
      actor_role: 'owner',
      actor_email: 'owner@example.test',
      step_count: 1,
      objects: [],
      auto: false,
    });

    const executed = byId.get(`${pExec.id}:executed`);
    expect(executed?.event).toBe('executed');
    // At most 5 records are listed, in step order.
    expect(executed?.objects).toHaveLength(5);
    expect(executed?.objects.map((object) => object.id)).toEqual(objectIds.slice(0, 5));
    expect(executed?.objects.every((object) => object.step === 'object.update')).toBe(true);

    expect(byId.get(`${pFail.id}:failed`)?.event).toBe('failed');
    expect(byId.get(`${pFail.id}:failed`)?.objects).toEqual([]);
    expect(byId.get(`${pRej.id}:rejected`)?.event).toBe('rejected');
    expect(byId.get(`${pRej.id}:rejected`)?.actor_role).toBe('owner');
    expect(byId.get(`${pUndo.id}:executed`)?.event).toBe('executed');
    expect(byId.get(`${pUndo.id}:undone`)?.event).toBe('undone');
    expect(byId.get(`${pUndo.id}:undone`)?.objects).toEqual([]);

    // Newest first: the undo was the last write, so it leads the list.
    expect(page.items[0]?.id).toBe(`${pUndo.id}:undone`);
    for (let i = 1; i < page.items.length; i += 1) {
      const prev = page.items[i - 1];
      const curr = page.items[i];
      if (prev === undefined || curr === undefined) throw new Error('unreachable');
      expect(Date.parse(prev.at) >= Date.parse(curr.at)).toBe(true);
    }

    // Cursor paging covers every entry once.
    const first = await db.uow.withTenant(ctxFor(tenantA, 'al-2'), (tx) =>
      db.agentActions.list(tx, { limit: 3 }),
    );
    expect(first.nextCursor).not.toBeNull();
    const second = await db.uow.withTenant(ctxFor(tenantA, 'al-3'), (tx) =>
      db.agentActions.list(tx, { limit: 3, cursor: first.nextCursor ?? undefined }),
    );
    const firstIds = new Set(first.items.map((entry) => entry.id));
    expect(second.items.some((entry) => firstIds.has(entry.id))).toBe(false);
    expect(second.items.length).toBeGreaterThan(0);

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'al-4'), (tx) => db.agentActions.list(tx, { limit: 0 })),
      'VALIDATION_ERROR',
    );
  });
});

describe('management summary', () => {
  it('counts people, agent work, imports and records inside the window', async () => {
    const { tenantB } = testDb;
    const { db } = testDb;

    // A member with zero actions must still appear in people.
    const memberRole = await testDb.admin.query<{ id: string }>(
      `SELECT id FROM public.roles WHERE tenant_id = $1 AND name = 'member'`,
      [tenantB.tenantId],
    );
    const quietId = randomUUID();
    // The directory trigger runs as bc_migrator under RLS, so the inserts need
    // the tenant GUC like every other raw-SQL fixture write.
    await withGuc(testDb.admin, tenantB.tenantId, async () => {
      await testDb.admin.query(
        `INSERT INTO public.principals (id, tenant_id, subject, kind)
         VALUES ($1, $2, $3, 'user')`,
        [quietId, tenantB.tenantId, `d12-quiet-${quietId}`],
      );
      await testDb.admin.query(
        `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
         VALUES ($1, $2, $3)`,
        [tenantB.tenantId, quietId, memberRole.rows[0]?.id],
      );
    });

    // Record writes: one create, one update, one archive.
    const contact = await db.uow.withTenant(ctxFor(tenantB, 'mg-1'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantB.typeIds.contact,
        data: { name: 'Summary Person' },
      }),
    );
    await db.uow.withTenant(ctxFor(tenantB, 'mg-2'), (tx) =>
      db.objects.update(tx, contact.id, {
        expectedVersion: contact.version,
        patch: { name: 'Summary Person Two' },
      }),
    );
    await db.uow.withTenant(ctxFor(tenantB, 'mg-3'), (tx) =>
      db.objects.archive(tx, contact.id, contact.version + 1),
    );

    // Imports: one running, one complete, one failed, plus one complete job
    // whose update is outside the 7 day window.
    const { jobIds } = await db.uow.withTenant(ctxFor(tenantB, 'mg-4'), async (tx) => {
      const artifact = await db.imports.createArtifact(tx, {
        id: randomUUID(),
        sha256: sha256('d12-management-artifact'),
        uploaded_by: tenantB.principalId,
        filename: 'd12.csv',
        size_bytes: 16,
      });
      const jobs = [];
      for (let index = 0; index < 4; index += 1) {
        jobs.push(
          await db.imports.createJob(tx, {
            artifact_id: artifact.id,
            created_by: tenantB.principalId,
            metadata: {},
          }),
        );
      }
      return { jobIds: jobs.map((job) => job.id) };
    });
    await testDb.admin.query(`UPDATE public.import_jobs SET state = 'COMPLETE' WHERE id = $1`, [
      jobIds[1],
    ]);
    await testDb.admin.query(`UPDATE public.import_jobs SET state = 'FAILED' WHERE id = $1`, [
      jobIds[2],
    ]);
    await testDb.admin.query(
      `UPDATE public.import_jobs SET state = 'COMPLETE', updated_at = now() - interval '10 days' WHERE id = $1`,
      [jobIds[3]],
    );

    // Agent plans: one left open, one executed (decision aged out of 7d), one
    // failed, one rejected, one auto executed today.
    await createPlan(tenantB, 'mg-open', { title: 'Open plan' });
    const pDone = await createPlan(tenantB, 'mg-done');
    await db.uow.withTenant(ctxFor(tenantB, 'mg-done-x'), (tx) =>
      db.agentPlans.recordExecution(tx, pDone.id, {
        outcome: 'DONE',
        steps: [doneStep(0, 'object.update')],
      }),
    );
    await testDb.admin.query(
      `UPDATE public.agent_plans SET decided_at = now() - interval '10 days' WHERE id = $1`,
      [pDone.id],
    );
    const pFail = await createPlan(tenantB, 'mg-fail');
    await db.uow.withTenant(ctxFor(tenantB, 'mg-fail-x'), (tx) =>
      db.agentPlans.recordExecution(tx, pFail.id, {
        outcome: 'FAILED',
        error: 'Step failed',
        steps: [{ step: 0, type: 'object.update', state: 'failed', result: { error: 'Step failed' } }],
      }),
    );
    const pRej = await createPlan(tenantB, 'mg-rej');
    await db.uow.withTenant(ctxFor(tenantB, 'mg-rej-x'), (tx) =>
      db.agentPlans.reject(tx, pRej.id, 'No'),
    );
    const pAuto = await createPlan(tenantB, 'mg-auto', { auto: true });
    await db.uow.withTenant(ctxFor(tenantB, 'mg-auto-x'), (tx) =>
      db.agentPlans.recordExecution(tx, pAuto.id, {
        outcome: 'DONE',
        steps: [doneStep(0, 'object.update'), doneStep(1, 'object.update')],
      }),
    );

    // Rows outside the window: an old audit event and an old proposed plan.
    await testDb.admin.query(
      `INSERT INTO public.audit_events
         (tenant_id, actor_id, capability, target_type, request_id, outcome, created_at)
       VALUES ($1, $2, 'object:create', 'object', 'd12-aged', 'success', now() - interval '10 days')`,
      [tenantB.tenantId, tenantB.principalId],
    );
    const agedPlan = await createPlan(tenantB, 'mg-aged');
    await testDb.admin.query(
      `UPDATE public.agent_plans SET created_at = now() - interval '10 days' WHERE id = $1`,
      [agedPlan.id],
    );

    const s7 = await db.uow.withTenant(ctxFor(tenantB, 'mg-s7'), (tx) =>
      db.management.summary(tx, 7),
    );
    expect(s7.days).toBe(7);
    expect(Date.parse(s7.since)).toBeLessThanOrEqual(Date.now() - 6.9 * 24 * 60 * 60 * 1000);
    expect(Date.parse(s7.since)).toBeGreaterThan(Date.now() - 7.1 * 24 * 60 * 60 * 1000);

    expect(s7.people).toHaveLength(2);
    const owner = s7.people.find((person) => person.principal_id === tenantB.principalId);
    const quiet = s7.people.find((person) => person.principal_id === quietId);
    expect(owner?.role).toBe('owner');
    expect(owner?.email).toBeNull();
    const { rows: actionCount } = await testDb.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_events
       WHERE tenant_id = $1 AND actor_id = $2 AND created_at >= $3::timestamptz`,
      [tenantB.tenantId, tenantB.principalId, s7.since],
    );
    expect(owner?.actions).toBe(actionCount[0]?.n);
    expect(owner?.last_active_at).not.toBeNull();
    expect(quiet).toMatchObject({ role: 'member', email: null, actions: 0, last_active_at: null });

    expect(s7.agent).toEqual({
      pending: 2,
      proposed: 5,
      executed: 1,
      failed: 1,
      rejected: 1,
      auto_steps: 2,
    });
    expect(s7.imports).toEqual({ running: 1, completed: 1, failed: 1 });
    expect(s7.records).toEqual({ created: 1, updated: 1, archived: 1 });
    expect(s7.recent.length).toBeGreaterThan(0);
    expect(s7.recent.length).toBeLessThanOrEqual(20);
    for (let i = 1; i < s7.recent.length; i += 1) {
      const prev = s7.recent[i - 1];
      const curr = s7.recent[i];
      if (prev === undefined || curr === undefined) throw new Error('unreachable');
      expect(Date.parse(prev.at) >= Date.parse(curr.at)).toBe(true);
    }
    expect(s7.recent[0]).toMatchObject({
      capability: expect.any(String),
      target_type: expect.any(String),
      outcome: expect.any(String),
    });

    const s30 = await db.uow.withTenant(ctxFor(tenantB, 'mg-s30'), (tx) =>
      db.management.summary(tx, 30),
    );
    expect(s30.agent.proposed).toBe(6);
    expect(s30.agent.executed).toBe(2);
    expect(s30.agent.pending).toBe(2);
    expect(s30.imports.completed).toBe(2);
    expect(s30.records.created).toBe(2);
    expect(s30.records.updated).toBe(1);
    expect(s30.records.archived).toBe(1);

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'mg-bad'), (tx) => db.management.summary(tx, 0)),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'mg-bad2'), (tx) => db.management.summary(tx, 91)),
      'VALIDATION_ERROR',
    );
  });
});

describe('tenant isolation', () => {
  it('hides tenant-a plans from a tenant-b context', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;

    const plan = await createPlan(tenantA, 'rls-1', { title: 'Tenant A only' });
    const asB = ctxFor(tenantB, 'rls-b');

    expect(await db.uow.withTenant(asB, (tx) => db.agentPlans.get(tx, plan.id))).toBeNull();

    const listB = await db.uow.withTenant(asB, (tx) => db.agentPlans.list(tx, { limit: 100 }));
    expect(listB.items.some((item) => item.id === plan.id)).toBe(false);

    await expectDomainError(
      db.uow.withTenant(asB, (tx) => db.agentPlans.reject(tx, plan.id, null)),
      'NOT_FOUND',
    );
    await expectDomainError(
      db.uow.withTenant(asB, (tx) =>
        db.agentPlans.recordExecution(tx, plan.id, { outcome: 'DONE', steps: [doneStep(0, 'object.update')] }),
      ),
      'NOT_FOUND',
    );
  });
});

describe('open plan limit', () => {
  it('refuses the 51st open plan', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const open = await db.uow.withTenant(ctxFor(tenantA, 'cap-0'), (tx) =>
      db.agentPlans.pendingCount(tx),
    );
    const needed = 50 - open;
    expect(needed).toBeGreaterThanOrEqual(0);

    // The count sees uncommitted rows of the same transaction, so one unit of
    // work can fill the workspace to the cap.
    await db.uow.withTenant(ctxFor(tenantA, 'cap-1'), async (tx) => {
      for (let index = 0; index < needed; index += 1) {
        await db.agentPlans.create(tx, planInput({ title: `Cap plan ${index}` }));
      }
    });

    const error = await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cap-2'), (tx) =>
        db.agentPlans.create(tx, planInput({ title: 'One too many' })),
      ),
      'CONFLICT',
    );
    expect(error.message).toContain('50');

    const pending = await db.uow.withTenant(ctxFor(tenantA, 'cap-4'), (tx) =>
      db.agentPlans.pendingCount(tx),
    );
    expect(pending).toBe(50);
  });
});
