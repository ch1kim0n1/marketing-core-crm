import type { FastifyInstance } from 'fastify';
import {
  DomainError,
  type Page,
  type PlaybookRecord,
  type PlaybookRunRecord,
  type PlaybookStepDef,
} from '@bc/contracts';
import { STARTER_PLAYBOOKS } from '@bc/domain/playbooks';

import { successEnvelope } from './envelope.ts';
import { requireCapability, runRead, runWrite, tenantContext, type ApiDeps } from './routes.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';

// M11d playbook routes (contract v16 section 3). Reads need object:read,
// management needs workspace:admin, running and ticking needs object:update.
// The repository owns state rules (open run conflicts, step snapshots,
// reopen on un-tick); this file only parses and envelopes.

const KEY_PATTERN = /^[a-z][a-z0-9-]{1,59}$/;
const MAX_TITLE = 120;
const MAX_DESCRIPTION = 500;
const MAX_STEP_TITLE = 140;
const MAX_STEP_DETAIL = 300;
const MAX_STEPS = 20;
const APPLIES_TO = new Set(['contact', 'company', 'deal', 'campaign']);

function parseSteps(raw: unknown, path: string): PlaybookStepDef[] {
  const errors: Array<{ path: string; reason: string }> = [];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_STEPS) {
    validationFailed([{ path, reason: `must have between 1 and ${MAX_STEPS} items` }]);
  }
  const steps: PlaybookStepDef[] = [];
  for (const [index, item] of (raw as unknown[]).entries()) {
    const itemPath = `${path}[${index}]`;
    if (!isPlainObject(item)) {
      errors.push({ path: itemPath, reason: 'invalid' });
      continue;
    }
    for (const key of Object.keys(item)) {
      if (key !== 'title' && key !== 'detail') {
        errors.push({ path: `${itemPath}.${key}`, reason: 'unexpected_field' });
      }
    }
    const title = item.title;
    if (typeof title !== 'string' || title.trim().length < 1 || title.length > MAX_STEP_TITLE) {
      errors.push({
        path: `${itemPath}.title`,
        reason: title === undefined ? 'required' : 'invalid',
      });
      continue;
    }
    const step: PlaybookStepDef = { title: title.trim() };
    if (item.detail !== undefined) {
      if (typeof item.detail !== 'string' || item.detail.length > MAX_STEP_DETAIL) {
        errors.push({ path: `${itemPath}.detail`, reason: 'invalid' });
        continue;
      }
      if (item.detail.length > 0) step.detail = item.detail;
    }
    steps.push(step);
  }
  if (errors.length > 0) validationFailed(errors);
  return steps;
}

function parseAppliesTo(raw: unknown, path: string): PlaybookRecord['applies_to'] | undefined {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string' && APPLIES_TO.has(raw)) return raw as PlaybookRecord['applies_to'];
  validationFailed([{ path, reason: 'invalid' }]);
  return undefined;
}

function parsePlaybookCreate(body: unknown): {
  key: string;
  title: string;
  description: string;
  applies_to: PlaybookRecord['applies_to'];
  steps: PlaybookStepDef[];
} {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: Array<{ path: string; reason: string }> = [];
  for (const key of Object.keys(body)) {
    if (!['key', 'title', 'description', 'applies_to', 'steps'].includes(key)) {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const key = body.key;
  if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
    errors.push({ path: 'key', reason: key === undefined ? 'required' : 'invalid' });
  }
  const title = body.title;
  if (typeof title !== 'string' || title.trim().length < 1 || title.length > MAX_TITLE) {
    errors.push({ path: 'title', reason: title === undefined ? 'required' : 'invalid' });
  }
  let description = '';
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > MAX_DESCRIPTION) {
      errors.push({ path: 'description', reason: 'invalid' });
    } else {
      description = body.description;
    }
  }
  let appliesTo: PlaybookRecord['applies_to'] = null;
  if (body.applies_to !== undefined) {
    const parsed = parseAppliesTo(body.applies_to, 'applies_to');
    appliesTo = parsed === undefined ? null : parsed;
  }
  if (!('steps' in body)) {
    errors.push({ path: 'steps', reason: 'required' });
  }
  if (
    errors.length > 0 ||
    typeof key !== 'string' ||
    typeof title !== 'string' ||
    !('steps' in body)
  ) {
    validationFailed(errors);
  }
  const steps = parseSteps(body.steps, 'steps');
  return {
    key: key as string,
    title: (title as string).trim(),
    description,
    applies_to: appliesTo,
    steps,
  };
}

function parsePlaybookPatch(body: unknown): {
  title?: string;
  description?: string;
  steps?: PlaybookStepDef[];
  archived?: boolean;
} {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: Array<{ path: string; reason: string }> = [];
  const patch: {
    title?: string;
    description?: string;
    steps?: PlaybookStepDef[];
    archived?: boolean;
  } = {};
  const allowed = ['title', 'description', 'steps', 'archived'];
  const keys = Object.keys(body).filter((key) => allowed.includes(key));
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) errors.push({ path: key, reason: 'unexpected_field' });
  }
  if (keys.length === 0) errors.push({ path: 'body', reason: 'must change at least one field' });
  if (body.title !== undefined) {
    if (
      typeof body.title !== 'string' ||
      body.title.trim().length < 1 ||
      body.title.length > MAX_TITLE
    ) {
      errors.push({ path: 'title', reason: 'invalid' });
    } else {
      patch.title = body.title.trim();
    }
  }
  if (body.description !== undefined) {
    if (typeof body.description !== 'string' || body.description.length > MAX_DESCRIPTION) {
      errors.push({ path: 'description', reason: 'invalid' });
    } else {
      patch.description = body.description;
    }
  }
  if (body.steps !== undefined) {
    patch.steps = parseSteps(body.steps, 'steps');
  }
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') {
      errors.push({ path: 'archived', reason: 'invalid' });
    } else {
      patch.archived = body.archived;
    }
  }
  if (errors.length > 0) validationFailed(errors);
  return patch;
}

function parseRunStart(body: unknown): { object_id: string; due_at?: string | null } {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: Array<{ path: string; reason: string }> = [];
  for (const key of Object.keys(body)) {
    if (key !== 'object_id' && key !== 'due_at')
      errors.push({ path: key, reason: 'unexpected_field' });
  }
  const objectId = body.object_id;
  const uuidPattern =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  if (typeof objectId !== 'string' || !uuidPattern.test(objectId)) {
    errors.push({ path: 'object_id', reason: objectId === undefined ? 'required' : 'invalid' });
  }
  let dueAt: string | null | undefined;
  if ('due_at' in body && body.due_at !== undefined) {
    if (body.due_at === null) {
      dueAt = null;
    } else if (typeof body.due_at === 'string' && !Number.isNaN(Date.parse(body.due_at))) {
      dueAt = body.due_at;
    } else {
      errors.push({ path: 'due_at', reason: 'invalid' });
    }
  }
  if (errors.length > 0) validationFailed(errors);
  return {
    object_id: objectId as string,
    ...(dueAt !== undefined ? { due_at: dueAt } : {}),
  };
}

function parseStepSet(body: unknown): { done: boolean } {
  if (!isPlainObject(body)) validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: Array<{ path: string; reason: string }> = [];
  for (const key of Object.keys(body)) {
    if (key !== 'done') errors.push({ path: key, reason: 'unexpected_field' });
  }
  if (typeof body.done !== 'boolean') errors.push({ path: 'done', reason: 'required' });
  if (errors.length > 0) validationFailed(errors);
  return { done: body.done as boolean };
}

function parseStepIndex(raw: unknown): number {
  const value = typeof raw === 'string' ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 0 || value > 19) {
    validationFailed([{ path: 'index', reason: 'invalid' }]);
  }
  return value as number;
}

function parseRunsQuery(query: Record<string, unknown>): {
  object_id?: string;
  state?: 'OPEN' | 'DONE' | 'CANCELLED';
  started_by?: string;
  cursor?: string;
  limit?: number;
} {
  const errors: Array<{ path: string; reason: string }> = [];
  const out: ReturnType<typeof parseRunsQuery> = {};
  const uuidPattern =
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
  if (query.object_id !== undefined) {
    if (typeof query.object_id === 'string' && uuidPattern.test(query.object_id))
      out.object_id = query.object_id;
    else errors.push({ path: 'object_id', reason: 'invalid' });
  }
  if (query.state !== undefined) {
    if (query.state === 'OPEN' || query.state === 'DONE' || query.state === 'CANCELLED') {
      out.state = query.state;
    } else {
      errors.push({ path: 'state', reason: 'invalid' });
    }
  }
  if (query.mine !== undefined) {
    if (query.mine === 'true' || query.mine === '1') out.started_by = '__mine__';
    else if (query.mine !== 'false' && query.mine !== '0')
      errors.push({ path: 'mine', reason: 'invalid' });
  }
  if (query.cursor !== undefined) {
    if (typeof query.cursor === 'string') out.cursor = query.cursor;
    else errors.push({ path: 'cursor', reason: 'invalid' });
  }
  if (query.limit !== undefined) {
    const value = Number(query.limit);
    if (Number.isInteger(value) && value >= 1 && value <= 100) out.limit = value;
    else errors.push({ path: 'limit', reason: 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return out;
}

function requirePlaybooks(deps: ApiDeps) {
  if (deps.playbooks === undefined) {
    throw new DomainError('NOT_CONFIGURED', 'Playbooks are not configured.');
  }
  return deps.playbooks;
}

export function registerPlaybookRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.get('/playbooks', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = typeof request.query === 'object' && request.query !== null ? request.query : {};
    const includeArchived = (query as Record<string, unknown>).include_archived;
    const playbooks = await runRead(deps, ctx, 'object:read', 'playbook', async (tx) => {
      const repo = requirePlaybooks(deps);
      return repo.list(
        tx,
        includeArchived === 'true' || includeArchived === '1' ? { include_archived: true } : {},
      );
    });
    return reply.send(successEnvelope(playbooks, ctx.requestId));
  });

  app.post('/playbooks', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parsePlaybookCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createPlaybook',
      'workspace:admin',
      'playbook',
      async (tx, writeCtx) => {
        const playbook = await requirePlaybooks(deps).create(tx, input);
        return { status: 200, body: successEnvelope(playbook, writeCtx.requestId) };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/playbooks/starters', async (request, reply) => {
    const ctx = tenantContext(request);
    const result = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'playbook');
      const installed = await requirePlaybooks(deps).installStarters(
        tx,
        STARTER_PLAYBOOKS.map((starter) => ({
          ...starter,
          steps: starter.steps.map((step) => ({ ...step })),
        })),
      );
      return {
        status: 200,
        body: successEnvelope({ installed, total: STARTER_PLAYBOOKS.length }, ctx.requestId),
      };
    });
    return reply.status(result.status).send(result.body);
  });

  app.patch('/playbooks/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const patch = parsePlaybookPatch(request.body);
    const result = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'playbook');
      const playbook = await requirePlaybooks(deps).update(tx, id, patch);
      return { status: 200, body: successEnvelope(playbook, ctx.requestId) };
    });
    return reply.status(result.status).send(result.body);
  });

  app.post('/playbooks/:id/runs', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseRunStart(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'startPlaybookRun',
      'object:update',
      'playbook_run',
      async (tx, writeCtx) => {
        const repo = requirePlaybooks(deps);
        const playbook = await repo.get(tx, id);
        if (playbook === null || playbook.archived) {
          throw new DomainError('NOT_FOUND', 'Playbook not found');
        }
        const run = await repo.startRun(tx, {
          playbook_id: playbook.id,
          object_id: input.object_id,
          ...(input.due_at !== undefined ? { due_at: input.due_at } : {}),
        });
        return { status: 200, body: successEnvelope(run, writeCtx.requestId) };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/playbook-runs', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = queryRecord(request);
    const parsed = parseRunsQuery(query);
    const page: Page<PlaybookRunRecord> = await runRead(
      deps,
      ctx,
      'object:read',
      'playbook_run',
      async (tx) => {
        const repo = requirePlaybooks(deps);
        return repo.listRuns(tx, {
          ...(parsed.object_id !== undefined ? { object_id: parsed.object_id } : {}),
          ...(parsed.state !== undefined ? { state: parsed.state } : {}),
          ...(parsed.started_by === '__mine__'
            ? { started_by: ctx.principalId }
            : parsed.started_by !== undefined
              ? { started_by: parsed.started_by }
              : {}),
          ...(parsed.cursor !== undefined ? { cursor: parsed.cursor } : {}),
          ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
        });
      },
    );
    return reply.send(successEnvelope(page.items, ctx.requestId, page.nextCursor));
  });

  app.patch('/playbook-runs/:id/steps/:index', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const index = parseStepIndex((request.params as Record<string, unknown>).index);
    const input = parseStepSet(request.body);
    const run = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'object:update', 'playbook_run');
      return requirePlaybooks(deps).setStep(tx, id, index, input.done);
    });
    return reply.send(successEnvelope(run, ctx.requestId));
  });

  app.post('/playbook-runs/:id/cancel', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const run = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'object:update', 'playbook_run');
      return requirePlaybooks(deps).cancelRun(tx, id);
    });
    return reply.send(successEnvelope(run, ctx.requestId));
  });
}

function queryRecord(request: { query: unknown }): Record<string, unknown> {
  return isPlainObject(request.query) ? request.query : {};
}
