import type { FastifyInstance } from 'fastify';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import {
  requireCapability,
  retentionPolicyOf,
  runRead,
  tenantContext,
  type ApiDeps,
} from './routes.ts';
import type { ApiAiSettings, ApiRetentionPolicy } from './types.ts';
import { isPlainObject, validationFailed } from './validate.ts';

// M11a AI settings and retention read (contract v13 sections 5 and 6):
// GET /v1/workspace/ai-settings (object:read), PATCH (workspace:admin),
// GET /v1/workspace/retention (object:read). When ai_enabled is false the
// assistant answers AI_DISABLED before any retrieval or model call.

export function parseAiSettingsPatch(body: unknown): { ai_enabled: boolean } {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'ai_enabled') errors.push({ path: key, reason: 'unexpected_field' });
  }
  if (typeof body.ai_enabled !== 'boolean') {
    errors.push({
      path: 'ai_enabled',
      reason: body.ai_enabled === undefined ? 'required' : 'invalid',
    });
  }
  if (errors.length > 0) validationFailed(errors);
  return { ai_enabled: body.ai_enabled as boolean };
}

function unavailable(what: string): never {
  throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', `${what} are unavailable`);
}

function toApiAiSettings(settings: {
  ai_enabled: boolean;
  terms_accepted_at: string | null;
}): ApiAiSettings {
  return {
    ai_enabled: settings.ai_enabled,
    terms_accepted_at: settings.terms_accepted_at,
  };
}

export function registerAiSettingsRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const ai = deps.aiSettings;

  app.get('/workspace/ai-settings', async (request, reply) => {
    const ctx = tenantContext(request);
    if (ai === undefined) unavailable('AI settings');
    const settings = await runRead(deps, ctx, 'object:read', 'workspace_settings', (tx) =>
      ai.getAi(tx),
    );
    return reply.send(successEnvelope(toApiAiSettings(settings), ctx.requestId));
  });

  app.patch('/workspace/ai-settings', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseAiSettingsPatch(request.body);
    if (ai === undefined) unavailable('AI settings');
    const settings = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'workspace_settings');
      return ai.setAiEnabled(tx, input.ai_enabled);
    });
    return reply.send(successEnvelope(toApiAiSettings(settings), ctx.requestId));
  });

  app.get('/workspace/retention', async (request, reply) => {
    const ctx = tenantContext(request);
    const retention = deps.retention;
    if (retention === undefined) unavailable('Retention policy');
    const policy = retentionPolicyOf(deps);
    const status = await runRead(deps, ctx, 'object:read', 'workspace_settings', (tx) =>
      retention.status(tx, policy),
    );
    const data: ApiRetentionPolicy = {
      upload_days: policy.upload_days,
      audit_days: policy.audit_days,
      purge_days: policy.purge_days,
      uploads_pending_removal: status.uploads_pending_removal,
      oldest_upload_at: status.oldest_upload_at,
    };
    return reply.send(successEnvelope(data, ctx.requestId));
  });
}
