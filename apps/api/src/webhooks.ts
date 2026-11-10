import { randomBytes } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { DomainError, WEBHOOK_EVENT_TYPES, type TenantContext, type TenantTx, type WebhookEventType } from '@bc/contracts';
import { sealSecret } from '@bc/domain/secrets';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { requireCapability, tenantContext, type ApiDeps } from './routes.ts';
import type {
  ApiWebhookCreated,
  ApiWebhookDelivery,
  ApiWebhookEndpoint,
} from './types.ts';
import { isPlainObject, uuidParam, validationFailed } from './validate.ts';
import { isSafeWebhookUrl } from './webhook-url.ts';

// /v1/webhooks routes (contract v12 section 6). workspace:admin, sign-in
// tokens only. No Idempotency-Key: the OpenAPI contract does not list one.
// The signing secret is generated here, sealed with purpose webhook_secret
// and returned once; it is never stored or logged in plaintext.

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(WEBHOOK_EVENT_TYPES);
const URL_MIN = 8;
const URL_MAX = 2048;
const EVENT_TYPES_MAX = 20;
const DELIVERIES_DEFAULT_LIMIT = 20;
const DELIVERIES_MAX_LIMIT = 100;

export interface WebhookCreateInput {
  readonly url: string;
  readonly event_types: WebhookEventType[];
}

function parseEventTypes(value: unknown, errors: ErrorDetail[]): WebhookEventType[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > EVENT_TYPES_MAX) {
    errors.push({ path: 'event_types', reason: 'invalid' });
    return undefined;
  }
  if (new Set(value).size !== value.length) {
    errors.push({ path: 'event_types', reason: 'invalid' });
    return undefined;
  }
  const types: WebhookEventType[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !EVENT_TYPE_SET.has(item)) {
      errors.push({ path: 'event_types', reason: 'invalid' });
      return undefined;
    }
    types.push(item as WebhookEventType);
  }
  return types;
}

export function parseWebhookCreate(body: unknown): WebhookCreateInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'url' && key !== 'event_types') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const url = body.url;
  if (typeof url !== 'string' || url.length < URL_MIN || url.length > URL_MAX) {
    errors.push({ path: 'url', reason: url === undefined ? 'required' : 'invalid' });
  }
  const eventTypes = parseEventTypes(body.event_types, errors);
  if (errors.length > 0 || typeof url !== 'string' || eventTypes === undefined) {
    validationFailed(errors);
  }
  return { url, event_types: eventTypes };
}

export interface WebhookPatchInput {
  readonly active?: boolean;
  readonly event_types?: WebhookEventType[];
}

export function parseWebhookPatch(body: unknown): WebhookPatchInput {
  if (!isPlainObject(body)) {
    validationFailed([{ path: 'body', reason: 'must be a JSON object' }]);
  }
  const errors: ErrorDetail[] = [];
  for (const key of Object.keys(body)) {
    if (key !== 'active' && key !== 'event_types') {
      errors.push({ path: key, reason: 'unexpected_field' });
    }
  }
  const hasActive = 'active' in body;
  const hasEventTypes = 'event_types' in body;
  if (!hasActive && !hasEventTypes) {
    errors.push({ path: 'body', reason: 'at_least_one_field_required' });
  }
  let active: boolean | undefined;
  if (hasActive) {
    if (typeof body.active !== 'boolean') {
      errors.push({ path: 'active', reason: 'invalid' });
    } else {
      active = body.active;
    }
  }
  let eventTypes: WebhookEventType[] | undefined;
  if (hasEventTypes) {
    eventTypes = parseEventTypes(body.event_types, errors);
  }
  if (errors.length > 0) validationFailed(errors);
  return {
    ...(active !== undefined ? { active } : {}),
    ...(eventTypes !== undefined ? { event_types: eventTypes } : {}),
  };
}

function parseDeliveriesLimit(raw: unknown): number {
  if (raw === undefined) return DELIVERIES_DEFAULT_LIMIT;
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isInteger(value) || value < 1 || value > DELIVERIES_MAX_LIMIT) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid limit', [
      { path: 'limit', reason: 'must be an integer between 1 and 100' },
    ]);
  }
  return value;
}

function toApiWebhookEndpoint(endpoint: {
  id: string;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: string;
  last_delivery: ApiWebhookEndpoint['last_delivery'];
}): ApiWebhookEndpoint {
  return {
    id: endpoint.id,
    url: endpoint.url,
    event_types: [...endpoint.event_types],
    active: endpoint.active,
    created_at: endpoint.created_at,
    last_delivery: endpoint.last_delivery,
  };
}

function toApiWebhookDelivery(delivery: {
  id: string;
  endpoint_id: string;
  event_type: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_http_status: number | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}): ApiWebhookDelivery {
  return { ...delivery };
}

function generateSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

export function registerWebhookRoutes(app: FastifyInstance, deps: ApiDeps): void {
  const store = deps.webhooks;
  const unavailable = (): never => {
    throw new ApiHttpError(503, 'SERVICE_UNAVAILABLE', 'Webhooks are unavailable');
  };

  const withAdmin = <T>(
    ctx: TenantContext,
    fn: (tx: TenantTx) => Promise<T>,
  ): Promise<T> =>
    deps.uow.withTenant(ctx, async (tx) => {
      requireCapability(deps, tx, ctx, 'workspace:admin', 'webhook');
      return fn(tx);
    });

  app.get('/webhooks', async (request, reply) => {
    const ctx = tenantContext(request);
    if (store === undefined) return unavailable();
    const endpoints = await withAdmin(ctx, (tx) => store.list(tx));
    return reply.send(
      successEnvelope(endpoints.map(toApiWebhookEndpoint), ctx.requestId),
    );
  });

  app.post('/webhooks', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseWebhookCreate(request.body);
    if (store === undefined) return unavailable();
    const allowInsecure = deps.webhookAllowInsecure === true;
    const urlCheck = isSafeWebhookUrl(input.url, allowInsecure);
    if (!urlCheck.ok) {
      throw new DomainError('VALIDATION_ERROR', 'Webhook URL is not allowed', [
        { path: 'url', reason: urlCheck.reason ?? 'invalid' },
      ]);
    }
    // Capability is checked inside withAdmin before the secret store is
    // touched, so members without workspace:admin get 403 even when secret
    // storage is not configured.
    const { endpoint, signingSecret } = await withAdmin(ctx, async (tx) => {
      const secretKey = deps.secretKey;
      if (secretKey === undefined || secretKey === null) {
        throw new DomainError(
          'NOT_CONFIGURED',
          'Secret storage is not set up on this server.',
        );
      }
      const secret = generateSigningSecret();
      const sealed = sealSecret(secretKey, ctx.tenantId, 'webhook_secret', secret);
      const created = await store.create(tx, {
        url: input.url,
        event_types: [...input.event_types],
        signing_secret_sealed: sealed,
      });
      return { endpoint: created, signingSecret: secret };
    });
    const created: ApiWebhookCreated = {
      ...toApiWebhookEndpoint(endpoint),
      signing_secret: signingSecret,
    };
    return reply.status(201).send(successEnvelope(created, ctx.requestId));
  });

  app.patch('/webhooks/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseWebhookPatch(request.body);
    if (store === undefined) return unavailable();
    const endpoint = await withAdmin(ctx, (tx) =>
      store.update(tx, id, {
        ...(input.active !== undefined ? { active: input.active } : {}),
        ...(input.event_types !== undefined ? { event_types: [...input.event_types] } : {}),
      }),
    );
    return reply.send(successEnvelope(toApiWebhookEndpoint(endpoint), ctx.requestId));
  });

  app.delete('/webhooks/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (store === undefined) return unavailable();
    await withAdmin(ctx, (tx) => store.delete(tx, id));
    return reply.send(successEnvelope({ id, deleted: true }, ctx.requestId));
  });

  app.get('/webhooks/:id/deliveries', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (store === undefined) return unavailable();
    const limit = parseDeliveriesLimit(
      (request.query as Record<string, unknown> | undefined)?.limit,
    );
    const deliveries = await withAdmin(ctx, (tx) => store.listDeliveries(tx, id, limit));
    return reply.send(
      successEnvelope(deliveries.map(toApiWebhookDelivery), ctx.requestId),
    );
  });

  app.post('/webhooks/:id/test', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    if (store === undefined) return unavailable();
    const delivery = await withAdmin(ctx, (tx) => store.enqueueTest(tx, id));
    return reply.status(202).send(successEnvelope(toApiWebhookDelivery(delivery), ctx.requestId));
  });
}
