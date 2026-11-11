import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  DomainError,
  type AgentAuthority,
  type AgentPlanState,
  type TenantContext,
} from '@bc/contracts';

import {
  approveAgentPlan,
  agentPendingCount,
  getAgentAuthority,
  getAgentPlan,
  getManagementSummary,
  listAgentActions,
  listAgentPlans,
  proposeAgentPlan,
  rejectAgentPlan,
  setAgentAuthority,
  undoAgentPlan,
} from './agent/plan-service.ts';
import { parseAgentAuthority, parseAgentPlanCreate, parseAgentReject } from './agent/steps.ts';
import { successEnvelope } from './envelope.ts';
import { buildIdempotencyKey } from './idempotency.ts';
import {
  requireIdempotencyKey,
  tenantContext,
  type ApiDeps,
} from './routes.ts';
import { parseCursorQuery, parseLimitQuery, uuidParam } from './validate.ts';

// M11b governed agent routes (contract v14 section 3). Plan decisions are
// sign-in only: any API key bearer gets FORBIDDEN before capability checks so
// the refusal message is exact.

const AGENT_PLAN_STATES: ReadonlySet<string> = new Set([
  'PROPOSED',
  'DONE',
  'FAILED',
  'REJECTED',
  'EXPIRED',
  'UNDONE',
]);

function queryRecord(request: FastifyRequest): Record<string, unknown> {
  const query = request.query;
  return typeof query === 'object' && query !== null && !Array.isArray(query)
    ? (query as Record<string, unknown>)
    : {};
}

function parseStateQuery(raw: unknown): AgentPlanState | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !AGENT_PLAN_STATES.has(raw)) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid plan state filter', [
      { path: 'state', reason: 'invalid' },
    ]);
  }
  return raw as AgentPlanState;
}

function parseDaysQuery(raw: unknown): number {
  if (raw === undefined) return 7;
  const value = typeof raw === 'string' && /^-?\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > 90) {
    throw new DomainError('VALIDATION_ERROR', 'days must be an integer between 1 and 90', [
      { path: 'days', reason: 'invalid' },
    ]);
  }
  return value;
}

function pageQuery(request: FastifyRequest): { cursor?: string; limit?: number } {
  const query = queryRecord(request);
  const cursor = parseCursorQuery(query.cursor);
  const limit = parseLimitQuery(query.limit);
  return {
    ...(cursor !== undefined ? { cursor } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function requireSignIn(ctx: TenantContext): void {
  if (ctx.keyScope !== undefined) {
    throw new DomainError('FORBIDDEN', 'API keys cannot decide or run plans.');
  }
}

export function registerAgentRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.post('/agent/plans', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseAgentPlanCreate(request.body);
    const idemKey = requireIdempotencyKey(request);
    const key = buildIdempotencyKey({
      principalId: ctx.principalId,
      operation: 'proposeAgentPlan',
      key: idemKey,
      payload: { params: request.params, body: request.body ?? null },
    });
    const stored = await proposeAgentPlan(
      deps,
      ctx,
      { title: input.title, steps: input.steps, source: 'api' },
      key,
    );
    return reply.status(stored.status).send(stored.body);
  });

  app.get('/agent/plans', async (request, reply) => {
    const ctx = tenantContext(request);
    const state = parseStateQuery(queryRecord(request).state);
    const result = await listAgentPlans(deps, ctx, {
      ...(state !== undefined ? { state } : {}),
      ...pageQuery(request),
    });
    return reply.send(successEnvelope(result.items, ctx.requestId, result.nextCursor));
  });

  app.get('/agent/plans/pending-count', async (request, reply) => {
    const ctx = tenantContext(request);
    const count = await agentPendingCount(deps, ctx);
    return reply.send(successEnvelope({ count }, ctx.requestId));
  });

  app.get('/agent/plans/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const plan = await getAgentPlan(deps, ctx, id);
    return reply.send(successEnvelope(plan, ctx.requestId));
  });

  app.post('/agent/plans/:id/approve', async (request, reply) => {
    const ctx = tenantContext(request);
    requireSignIn(ctx);
    const id = uuidParam(request.params, 'id');
    const plan = await approveAgentPlan(deps, ctx, id);
    return reply.send(successEnvelope(plan, ctx.requestId));
  });

  app.post('/agent/plans/:id/reject', async (request, reply) => {
    const ctx = tenantContext(request);
    requireSignIn(ctx);
    const id = uuidParam(request.params, 'id');
    const { reason } = parseAgentReject(request.body);
    const plan = await rejectAgentPlan(deps, ctx, id, reason);
    return reply.send(successEnvelope(plan, ctx.requestId));
  });

  app.post('/agent/plans/:id/undo', async (request, reply) => {
    const ctx = tenantContext(request);
    requireSignIn(ctx);
    const id = uuidParam(request.params, 'id');
    const plan = await undoAgentPlan(deps, ctx, id);
    return reply.send(successEnvelope(plan, ctx.requestId));
  });

  app.get('/agent/actions', async (request, reply) => {
    const ctx = tenantContext(request);
    const result = await listAgentActions(deps, ctx, pageQuery(request));
    return reply.send(successEnvelope(result.items, ctx.requestId, result.nextCursor));
  });

  app.get('/workspace/agent-authority', async (request, reply) => {
    const ctx = tenantContext(request);
    const authority = await getAgentAuthority(deps, ctx);
    return reply.send(successEnvelope(authority, ctx.requestId));
  });

  app.put('/workspace/agent-authority', async (request, reply) => {
    const ctx = tenantContext(request);
    requireSignIn(ctx);
    const authority: AgentAuthority = parseAgentAuthority(request.body);
    const stored = await setAgentAuthority(deps, ctx, authority);
    return reply.send(successEnvelope(stored, ctx.requestId));
  });

  app.get('/management/summary', async (request, reply) => {
    const ctx = tenantContext(request);
    const summary = await getManagementSummary(deps, ctx, parseDaysQuery(queryRecord(request).days));
    return reply.send(successEnvelope(summary, ctx.requestId));
  });
}
