import type { FastifyInstance } from 'fastify';

import { DomainError } from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import {
  DEFAULT_RETENTION_POLICY,
  requireCapability,
  tenantContext,
  type ApiDeps,
} from './routes.ts';
import type { ApiWorkspaceDeleted } from './types.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';

// POST /v1/workspaces/{id}/delete (contract v13 section 4). workspace:owner
// only, no Idempotency-Key. The path id must equal X-Workspace-ID; the
// confirm_name check and the audit event live in lifecycle.softDelete. After
// the commit the tenant unit of work treats the workspace as absent, so a
// second call answers 404 like any request to a missing workspace.

const CONFIRM_NAME_MAX = 80;

export function parseWorkspaceDelete(body: unknown): { confirm_name: string } {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'confirm_name') errors.push({ path: key, reason: 'unexpected_field' });
  }
  const confirmName = body.confirm_name;
  if (
    typeof confirmName !== 'string' ||
    confirmName.length < 1 ||
    confirmName.length > CONFIRM_NAME_MAX
  ) {
    errors.push({
      path: 'confirm_name',
      reason: confirmName === undefined ? 'required' : 'invalid',
    });
  }
  if (errors.length > 0) validationFailed(errors);
  return { confirm_name: confirmName as string };
}

export function registerWorkspaceLifecycleRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.post('/workspaces/:id/delete', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (id !== ctx.tenantId) {
      throw new DomainError('NOT_FOUND', 'Workspace not found');
    }
    const input = parseWorkspaceDelete(request.body);
    const lifecycle = deps.lifecycle;
    if (lifecycle === undefined) {
      throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Workspace lifecycle is unavailable');
    }
    const purgeDays = deps.retentionPolicy?.purge_days ?? DEFAULT_RETENTION_POLICY.purge_days;
    const deleted = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:owner', 'workspace');
      return lifecycle.softDelete(tx, { confirm_name: input.confirm_name, purge_days: purgeDays });
    });
    const data: ApiWorkspaceDeleted = {
      id: deleted.id,
      deleted_at: deleted.deleted_at,
      purge_after: deleted.purge_after,
    };
    return reply.send(successEnvelope(data, ctx.requestId));
  });
}
