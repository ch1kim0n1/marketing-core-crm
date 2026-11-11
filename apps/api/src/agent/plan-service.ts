import {
  DomainError,
  type AgentAuthority,
  type AgentPlanRecord,
  type AgentPlanState,
  type AgentStep,
  type AgentStepOutcome,
  type AgentStepType,
  type Capability,
  type IdempotencyKey,
  type ObjectRecord,
  type StoredResponse,
  type TenantContext,
  type TenantTx,
} from '@bc/contracts';
import { hashPlanSteps } from '@bc/domain';

import { executeSteps, undoSteps, AgentStepFailure } from './executor.ts';
import { agentPlanTtlHours, stepCapability, validateAgentSteps } from './steps.ts';
import { successEnvelope } from '../envelope.ts';
import { effectiveCapabilities, requireCapability, type ApiDeps } from '../routes.ts';
import type {
  ApiAgentPlan,
  ApiAgentStepOutcome,
  ApiAgentStepPreview,
  ApiAgentStepView,
} from '../types.ts';
import { toApiAgentPlan } from '../types.ts';

// M11b plan lifecycle (contract v14 section 3). Every function runs inside
// deps.uow.withTenant so capability checks use the transaction's grants.

const AGENT_DEPENDENCIES = ['agentPlans', 'agentAuthority', 'agentActions', 'management'] as const;

function requireAgentDeps(deps: ApiDeps): {
  agentPlans: NonNullable<ApiDeps['agentPlans']>;
  agentAuthority: NonNullable<ApiDeps['agentAuthority']>;
} {
  for (const name of AGENT_DEPENDENCIES) {
    if (deps[name] === undefined) {
      throw new DomainError('NOT_CONFIGURED', 'Agent plans are not configured.');
    }
  }
  return {
    agentPlans: deps.agentPlans as NonNullable<ApiDeps['agentPlans']>,
    agentAuthority: deps.agentAuthority as NonNullable<ApiDeps['agentAuthority']>,
  };
}

// Thrown inside the proposal transaction when auto execution fails; the whole
// transaction (plan row plus partial step writes) rolls back and the caller
// retries with auto disabled so the plan waits for a person.
class AutoRunFallback {
  readonly cause: DomainError;
  constructor(cause: DomainError) {
    this.cause = cause;
  }
}

async function decideAuto(
  deps: ApiDeps,
  ports: { agentPlans: NonNullable<ApiDeps['agentPlans']> },
  tx: TenantTx,
  steps: readonly AgentStep[],
  authority: AgentAuthority,
): Promise<boolean> {
  const types = [...new Set(steps.map((step) => step.type))];
  const counts = new Map<AgentStepType, number>();
  for (const type of types) {
    const rule = authority[type];
    if (rule?.mode !== 'auto') return false;
    counts.set(type, steps.filter((step) => step.type === type).length);
  }
  for (const [type, count] of counts) {
    const used = await ports.agentPlans.autoStepsToday(tx, type);
    const limit = authority[type]?.daily_limit ?? 20;
    if (used + (count ?? 0) > limit) return false;
  }
  return true;
}

async function createPlanRecord(
  deps: ApiDeps,
  ports: ReturnType<typeof requireAgentDeps>,
  tx: TenantTx,
  ctx: TenantContext,
  input: { title: string; steps: AgentStep[]; source: 'api' | 'assistant' },
  allowAuto: boolean,
): Promise<AgentPlanRecord> {
  const authority = await ports.agentAuthority.get(tx);
  await validateAgentSteps(deps, tx, ctx, input.steps, authority);
  const auto = allowAuto && (await decideAuto(deps, ports, tx, input.steps, authority));
  const ttlMs = agentPlanTtlHours(deps) * 60 * 60 * 1000;
  const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + ttlMs).toISOString();
  const record = await ports.agentPlans.create(tx, {
    title: input.title,
    source: input.source,
    steps: input.steps,
    plan_hash: hashPlanSteps(input.steps),
    expires_at: expiresAt,
    auto,
  });
  if (!auto) return record;
  try {
    const outcomes = await executeSteps(deps, tx, record.steps);
    return await ports.agentPlans.recordExecution(tx, record.id, {
      outcome: 'DONE',
      steps: outcomes,
    });
  } catch (error) {
    if (error instanceof DomainError) throw new AutoRunFallback(error);
    throw error;
  }
}

// POST /v1/agent/plans and the second half of POST /v1/assistant/plan. The
// idempotency key is looked up and saved inside the same transaction as the
// plan write, so a replay never creates a second plan.
export async function proposeAgentPlan(
  deps: ApiDeps,
  ctx: TenantContext,
  input: { title: string; steps: AgentStep[]; source: 'api' | 'assistant' },
  idem: IdempotencyKey,
): Promise<StoredResponse> {
  const ports = requireAgentDeps(deps);
  const attempt = (allowAuto: boolean): Promise<StoredResponse> =>
    deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'agent:plan', 'agent_plan');
      const existing = await deps.idempotency.lookup(tx, idem);
      if (existing !== null) return existing;
      const record = await createPlanRecord(deps, ports, tx, ctx, input, allowAuto);
      const body = successEnvelope(await planView(deps, tx, ctx, record), ctx.requestId);
      const stored: StoredResponse = { status: 200, body };
      await deps.idempotency.save(tx, idem, stored);
      return stored;
    });
  try {
    return await attempt(true);
  } catch (error) {
    if (error instanceof AutoRunFallback) return attempt(false);
    throw error;
  }
}

// --- step previews ----------------------------------------------------------

export function genericPreview(step: AgentStep): ApiAgentStepPreview {
  switch (step.type) {
    case 'object.create':
      return { summary: `Create a ${step.type_key} record`, changes: [] };
    case 'object.update':
      return { summary: 'Update a record', changes: [] };
    case 'deal.move_stage':
      return { summary: `Move a deal to ${step.to_stage}`, changes: [] };
    case 'relation.create':
      return { summary: 'Link two records', changes: [] };
    case 'playbook.start':
      return { summary: `Start playbook ${step.playbook_key}`, changes: [] };
  }
}

function recordLabel(record: ObjectRecord): string {
  const name = record.data.name ?? record.data.title ?? record.data.email;
  return typeof name === 'string' && name.length > 0 ? name : `record ${record.id.slice(0, 8)}`;
}

function changeList(
  patch: Record<string, unknown>,
  current: Record<string, unknown>,
): ApiAgentStepPreview['changes'][number][] {
  return Object.keys(patch).map((field) => ({
    field,
    before: field in current ? current[field] : null,
    after: patch[field],
  }));
}

async function stageDisplayName(deps: ApiDeps, tx: TenantTx, toStage: string): Promise<string> {
  const types = await deps.objectTypes.listPublished(tx);
  let pipelineType = null;
  for (const type of types) {
    if (type.key === 'pipeline' && (pipelineType === null || type.version > pipelineType.version)) {
      pipelineType = type;
    }
  }
  if (pipelineType === null) return toStage;
  const page = await deps.objects.list(tx, { type_id: pipelineType.id, limit: 1 });
  const stages = page.items[0]?.data.stages;
  if (Array.isArray(stages)) {
    for (const stage of stages) {
      if (
        typeof stage === 'object' &&
        stage !== null &&
        (stage as Record<string, unknown>).key === toStage &&
        typeof (stage as Record<string, unknown>).name === 'string'
      ) {
        return (stage as Record<string, unknown>).name as string;
      }
    }
  }
  return toStage;
}

export async function previewStep(
  deps: ApiDeps,
  tx: TenantTx,
  step: AgentStep,
): Promise<ApiAgentStepPreview> {
  switch (step.type) {
    case 'object.create': {
      const changes = Object.keys(step.data).map((field) => ({
        field,
        before: null,
        after: step.data[field],
      }));
      const label = step.data.name ?? step.data.title ?? step.data.email;
      const summary =
        typeof label === 'string' && label.length > 0
          ? `Create ${step.type_key} ${label}`
          : `Create a ${step.type_key} record`;
      return { summary, changes };
    }
    case 'object.update': {
      const record = await deps.objects.get(tx, step.object_id);
      if (record === null) {
        return { summary: 'Update a record that is no longer available', changes: [] };
      }
      return {
        summary: `Update ${recordLabel(record)}`,
        changes: changeList(step.patch, record.data),
      };
    }
    case 'deal.move_stage': {
      const record = await deps.objects.get(tx, step.object_id);
      if (record === null) {
        return { summary: 'Move a deal that is no longer available', changes: [] };
      }
      const stageName = await stageDisplayName(deps, tx, step.to_stage);
      const current = record.data.stage;
      return {
        summary: `Move deal ${recordLabel(record)} to ${stageName}`,
        changes: [{ field: 'stage', before: current ?? null, after: step.to_stage }],
      };
    }
    case 'relation.create': {
      const [source, target] = await Promise.all([
        deps.objects.get(tx, step.source_id),
        deps.objects.get(tx, step.target_id),
      ]);
      const sourceLabel = source === null ? 'a missing record' : recordLabel(source);
      const targetLabel = target === null ? 'a missing record' : recordLabel(target);
      return { summary: `Link ${sourceLabel} to ${targetLabel}`, changes: [] };
    }
    case 'playbook.start': {
      const [playbook, record] = await Promise.all([
        deps.playbooks?.getByKey(tx, step.playbook_key) ?? Promise.resolve(null),
        deps.objects.get(tx, step.object_id),
      ]);
      const title = playbook?.title ?? step.playbook_key;
      if (record === null) {
        return { summary: `Start '${title}' on a record that is no longer available`, changes: [] };
      }
      return { summary: `Start '${title}' on ${recordLabel(record)}`, changes: [] };
    }
  }
}

async function buildStepViews(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  record: AgentPlanRecord,
): Promise<ApiAgentStepView[]> {
  const canRead = effectiveCapabilities(tx, ctx).has('object:read');
  const outcomes = new Map<number, ApiAgentStepOutcome>();
  for (const outcome of record.execution?.steps ?? []) {
    outcomes.set(outcome.step, {
      state: outcome.state,
      result: { ...(outcome.result as unknown as Record<string, unknown>) },
    });
  }
  const views: ApiAgentStepView[] = [];
  for (const [index, step] of record.steps.entries()) {
    const preview = canRead ? await previewStep(deps, tx, step) : genericPreview(step);
    views.push({
      step: index,
      type: step.type,
      input: { ...(step as unknown as Record<string, unknown>) },
      preview,
      outcome: outcomes.get(index) ?? null,
    });
  }
  return views;
}

async function planView(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  record: AgentPlanRecord,
): Promise<ApiAgentPlan> {
  return toApiAgentPlan(record, await buildStepViews(deps, tx, ctx, record));
}

// --- reads ------------------------------------------------------------------

async function planScope(deps: ApiDeps, tx: TenantTx, ctx: TenantContext): Promise<'all' | 'own'> {
  if (effectiveCapabilities(tx, ctx).has('agent:execute')) return 'all';
  requireCapability(deps, tx, ctx, 'agent:plan', 'agent_plan');
  return 'own';
}

export async function getAgentPlan(
  deps: ApiDeps,
  ctx: TenantContext,
  id: string,
): Promise<ApiAgentPlan> {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    const scope = await planScope(deps, tx, ctx);
    const record = await deps.agentPlans!.get(tx, id);
    if (record === null || (scope === 'own' && record.principal_id !== ctx.principalId)) {
      throw new DomainError('NOT_FOUND', 'Agent plan not found');
    }
    return planView(deps, tx, ctx, record);
  });
}

export async function listAgentPlans(
  deps: ApiDeps,
  ctx: TenantContext,
  query: { state?: AgentPlanState; cursor?: string; limit?: number },
): Promise<{ items: ApiAgentPlan[]; nextCursor: string | null }> {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    const scope = await planScope(deps, tx, ctx);
    const page = await deps.agentPlans!.list(tx, {
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(scope === 'own' ? { principal_id: ctx.principalId } : {}),
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    const items: ApiAgentPlan[] = [];
    for (const record of page.items) {
      items.push(await planView(deps, tx, ctx, record));
    }
    return { items, nextCursor: page.nextCursor };
  });
}

export async function agentPendingCount(deps: ApiDeps, ctx: TenantContext): Promise<number> {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    const scope = await planScope(deps, tx, ctx);
    return deps.agentPlans!.pendingCount(tx, scope === 'own' ? ctx.principalId : undefined);
  });
}

// --- decisions ---------------------------------------------------------------

async function openPlan(deps: ApiDeps, tx: TenantTx, id: string): Promise<AgentPlanRecord> {
  const plan = await deps.agentPlans!.get(tx, id);
  if (plan === null) throw new DomainError('NOT_FOUND', 'Agent plan not found');
  if (plan.state !== 'PROPOSED') {
    throw new DomainError('CONFLICT', 'Only a proposed plan that has not expired can be executed');
  }
  if (hashPlanSteps(plan.steps) !== plan.plan_hash) {
    throw new DomainError('CONFLICT', 'The plan changed since it was proposed.');
  }
  return plan;
}

async function requireStepCapabilities(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  steps: readonly AgentStep[],
): Promise<void> {
  const capabilities = effectiveCapabilities(tx, ctx);
  const needed = new Set<Capability>(steps.map((step) => stepCapability(step.type)));
  for (const capability of needed) {
    if (!capabilities.has(capability)) {
      throw new DomainError('FORBIDDEN', `Approving this plan needs the ${capability} permission.`);
    }
  }
}

export async function approveAgentPlan(
  deps: ApiDeps,
  ctx: TenantContext,
  id: string,
): Promise<ApiAgentPlan> {
  requireAgentDeps(deps);
  try {
    return await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'agent:execute', 'agent_plan');
      const plan = await openPlan(deps, tx, id);
      await requireStepCapabilities(deps, tx, ctx, plan.steps);
      const outcomes = await executeSteps(deps, tx, plan.steps);
      const record = await deps.agentPlans!.recordExecution(tx, id, {
        outcome: 'DONE',
        steps: outcomes,
      });
      return planView(deps, tx, ctx, record);
    });
  } catch (error) {
    if (!(error instanceof AgentStepFailure)) throw error;
    // The execution transaction rolled back; record the FAILED plan in a new
    // one so the failure itself is durable.
    const message = error.stepError.message.slice(0, 200);
    return deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'agent:execute', 'agent_plan');
      const plan = await deps.agentPlans!.get(tx, id);
      if (plan === null) throw new DomainError('NOT_FOUND', 'Agent plan not found');
      const steps: AgentStepOutcome[] = plan.steps.map((step, index) =>
        index === error.stepIndex
          ? { step: index, type: step.type, state: 'failed' as const, result: { error: message } }
          : { step: index, type: step.type, state: 'skipped' as const, result: {} },
      );
      const record = await deps.agentPlans!.recordExecution(tx, id, {
        outcome: 'FAILED',
        error: message,
        steps,
      });
      return planView(deps, tx, ctx, record);
    });
  }
}

export async function rejectAgentPlan(
  deps: ApiDeps,
  ctx: TenantContext,
  id: string,
  reason: string | null,
): Promise<ApiAgentPlan> {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, 'agent:execute', 'agent_plan');
    const record = await deps.agentPlans!.reject(tx, id, reason);
    return planView(deps, tx, ctx, record);
  });
}

export async function undoAgentPlan(
  deps: ApiDeps,
  ctx: TenantContext,
  id: string,
): Promise<ApiAgentPlan> {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, 'agent:execute', 'agent_plan');
    const plan = await deps.agentPlans!.get(tx, id);
    if (plan === null) throw new DomainError('NOT_FOUND', 'Agent plan not found');
    if (plan.state !== 'DONE') {
      throw new DomainError('CONFLICT', 'Only a completed plan can be undone');
    }
    if (plan.execution === null || plan.execution.undone_at !== null) {
      throw new DomainError('CONFLICT', 'This plan has no execution left to undo');
    }
    await requireStepCapabilities(deps, tx, ctx, plan.steps);
    const outcomes = await undoSteps(deps, tx, plan);
    const record = await deps.agentPlans!.recordUndo(tx, id, outcomes);
    return planView(deps, tx, ctx, record);
  });
}

// --- auxiliary reads ---------------------------------------------------------

export async function listAgentActions(
  deps: ApiDeps,
  ctx: TenantContext,
  query: { cursor?: string; limit?: number },
) {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, 'agent:plan', 'agent_plan');
    const page = await deps.agentActions!.list(tx, {
      ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    });
    return { items: page.items, nextCursor: page.nextCursor };
  });
}

export async function getAgentAuthority(deps: ApiDeps, ctx: TenantContext) {
  const ports = requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, 'object:read', 'agent_authority');
    return ports.agentAuthority.get(tx);
  });
}

export async function setAgentAuthority(
  deps: ApiDeps,
  ctx: TenantContext,
  authority: AgentAuthority,
) {
  const ports = requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, 'workspace:admin', 'workspace_settings');
    return ports.agentAuthority.set(tx, authority);
  });
}

export async function getManagementSummary(deps: ApiDeps, ctx: TenantContext, days: number) {
  requireAgentDeps(deps);
  return deps.uow.withTenant(ctx, async (tx) => {
    requireCapability(deps, tx, ctx, 'audit:read', 'management');
    return deps.management!.summary(tx, days);
  });
}
