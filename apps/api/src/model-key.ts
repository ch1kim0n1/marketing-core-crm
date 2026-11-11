import type { FastifyInstance } from 'fastify';
import { DomainError, type TenantContext, type TenantTx } from '@bc/contracts';
import { sealSecret } from '@bc/domain/secrets';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { requireCapability, tenantContext, type ApiDeps } from './routes.ts';
import type { ApiModelKeyStatus } from './types.ts';
import { isPlainObject, validationFailed } from './validate.ts';

// GET, PUT and DELETE /v1/workspace/model-key (contract v12 section 7).
// workspace:admin only and no Idempotency-Key. The OpenAI key is sealed with
// purpose model_key under the tenant id; only its last four characters are
// ever stored or returned.

const API_KEY_MIN = 20;
const API_KEY_MAX = 300;
const MODEL_MAX = 100;
const MODEL_PATTERN = /^[A-Za-z0-9._:-]+$/;
const DEFAULT_MODEL_NAME = 'gpt-4.1-mini';

export interface ModelKeySetInput {
  readonly provider: 'openai';
  readonly api_key: string;
  readonly model: string | null;
  readonly accept_terms: true;
}

export function parseModelKeySet(body: unknown): ModelKeySetInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'provider' && key !== 'api_key' && key !== 'model' && key !== 'accept_terms') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  // M11a: the person must confirm their own provider's terms apply; the
  // consent timestamp is stored with the key (contract v13 section 6).
  if (body.accept_terms !== true) {
    errors.push({
      path: 'accept_terms',
      reason: body.accept_terms === undefined ? 'required' : 'invalid',
    });
  }
  if (body.provider !== 'openai') {
    errors.push({ path: 'provider', reason: body.provider === undefined ? 'required' : 'invalid' });
  }
  const apiKey = body.api_key;
  if (
    typeof apiKey !== 'string' ||
    apiKey.length < API_KEY_MIN ||
    apiKey.length > API_KEY_MAX ||
    /\s/.test(apiKey)
  ) {
    errors.push({ path: 'api_key', reason: apiKey === undefined ? 'required' : 'invalid' });
  }
  let model: string | null = null;
  if ('model' in body && body.model !== undefined) {
    if (body.model === null) {
      model = null;
    } else if (
      typeof body.model === 'string' &&
      body.model.length >= 1 &&
      body.model.length <= MODEL_MAX &&
      MODEL_PATTERN.test(body.model)
    ) {
      model = body.model;
    } else {
      errors.push({ path: 'model', reason: 'invalid' });
    }
  }
  if (errors.length > 0) validationFailed(errors);
  return { provider: 'openai', api_key: apiKey as string, model, accept_terms: true };
}

function noneStatus(): ApiModelKeyStatus {
  return {
    source: 'none',
    provider: null,
    model: null,
    last4: null,
    updated_at: null,
    terms_accepted_at: null,
  };
}

// Source rules (contract v12 section 7): a workspace key wins, then a
// configured server provider, else none. Only a workspace key exposes
// provider, last4 and updated_at; a server source still shows the model name.
async function modelKeyStatus(deps: ApiDeps, tx: TenantTx): Promise<ApiModelKeyStatus> {
  const store = deps.workspaceSettings;
  if (store === undefined) return noneStatus();
  const settings = await store.getModel(tx);
  if (settings !== null) {
    return {
      source: 'workspace',
      provider: 'openai',
      model: settings.model,
      last4: settings.last4,
      updated_at: settings.updated_at,
      terms_accepted_at: settings.terms_accepted_at,
    };
  }
  if (deps.assistant?.model !== undefined && deps.assistant.model !== null) {
    return {
      source: 'server',
      provider: 'openai',
      model: deps.assistant.modelName ?? DEFAULT_MODEL_NAME,
      last4: null,
      updated_at: null,
      terms_accepted_at: null,
    };
  }
  return noneStatus();
}

export function registerModelKeyRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.workspaceSettings;
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Workspace settings are unavailable');
  };

  const withAdmin = <T>(ctx: TenantContext, fn: (tx: TenantTx) => Promise<T>): Promise<T> =>
    deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'workspace_settings');
      return fn(tx);
    });

  app.get('/workspace/model-key', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) return unavailable();
    const status = await withAdmin(ctx, (tx) => modelKeyStatus(deps, tx));
    return reply.send(successEnvelope(status, ctx.requestId));
  });

  app.put('/workspace/model-key', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseModelKeySet(request.body);
    if (store === undefined) return unavailable();
    // Capability is checked inside withAdmin before the secret store is
    // touched, so members without workspace:admin get 403 even when secret
    // storage is not configured.
    await withAdmin(ctx, async (tx) => {
      const secretKey = deps.secretKey;
      if (secretKey === undefined || secretKey === null) {
        throw new DomainError(
          'NOT_CONFIGURED',
          'Secret storage is not set up on this server.',
        );
      }
      const sealed = sealSecret(secretKey, ctx.tenantId, 'model_key', input.api_key);
      await store.setModel(tx, {
        provider: 'openai',
        model: input.model,
        key_sealed: sealed,
        last4: input.api_key.slice(-4),
      });
    });
    const status = await withAdmin(ctx, (tx) => modelKeyStatus(deps, tx));
    return reply.send(successEnvelope(status, ctx.requestId));
  });

  app.delete('/workspace/model-key', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) return unavailable();
    await withAdmin(ctx, (tx) => store.clearModel(tx));
    const status = await withAdmin(ctx, (tx) => modelKeyStatus(deps, tx));
    return reply.send(successEnvelope(status, ctx.requestId));
  });
}
