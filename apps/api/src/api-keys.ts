import { createHash, randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { requireCapability, tenantContext, type ApiDeps } from './routes.ts';
import type { ApiApiKey, ApiApiKeyCreated } from './types.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';

// GET and POST /v1/api-keys and DELETE /v1/api-keys/{id} (contract v12
// section 5). workspace:admin only, sign-in tokens only: API keys can never
// manage keys. No Idempotency-Key on these routes and the creation response
// carrying the secret is never stored or logged.

function toApiApiKey(record: {
  id: string;
  name: string;
  prefix: string;
  scope: 'read' | 'write';
  created_by: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}): ApiApiKey {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    scope: record.scope,
    created_by: record.created_by,
    created_at: record.created_at,
    last_used_at: record.last_used_at,
    revoked_at: record.revoked_at,
  };
}

export interface ApiKeyCreateInput {
  readonly name: string;
  readonly scope: 'read' | 'write';
}

export function parseApiKeyCreate(body: unknown): ApiKeyCreateInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'name' && key !== 'scope') errors.push({ path: key, reason: 'unexpected_field' });
  }
  const name = body.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > 80) {
    errors.push({ path: 'name', reason: name === undefined ? 'required' : 'invalid' });
  }
  const scope = body.scope;
  if (scope !== 'read' && scope !== 'write') {
    errors.push({ path: 'scope', reason: scope === undefined ? 'required' : 'invalid' });
  }
  if (errors.length > 0) validationFailed(errors);
  return { name: name as string, scope: scope as 'read' | 'write' };
}

function generateApiKeySecret(): { keyId: string; secret: string; secretSha256: string; token: string } {
  const keyId = randomBytes(8).toString('hex');
  const secret = randomBytes(32).toString('base64url');
  return {
    keyId,
    secret,
    secretSha256: createHash('sha256').update(secret, 'utf8').digest('hex'),
    token: `bck_${keyId}_${secret}`,
  };
}

export function registerApiKeyRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.apiKeys;
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'API keys are unavailable');
  };

  app.get('/api-keys', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) return unavailable();
    const records = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'api_key');
      return store.list(tx);
    });
    return reply.send(successEnvelope(records.map(toApiApiKey), ctx.requestId));
  });

  app.post('/api-keys', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseApiKeyCreate(request.body);
    if (store === undefined) return unavailable();
    const generated = generateApiKeySecret();
    const record = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'api_key');
      return store.create(tx, {
        name: input.name,
        scope: input.scope,
        key_id: generated.keyId,
        secret_sha256: generated.secretSha256,
      });
    });
    const created: ApiApiKeyCreated = {
      ...toApiApiKey(record),
      secret: generated.token,
    };
    return reply.status(201).send(successEnvelope(created, ctx.requestId));
  });

  app.delete('/api-keys/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (store === undefined) return unavailable();
    const record = await deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'api_key');
      return store.revoke(tx, id);
    });
    return reply.send(successEnvelope(toApiApiKey(record), ctx.requestId));
  });
}
