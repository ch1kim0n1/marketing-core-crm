import type { Pool, PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import { WEBHOOK_EVENT_TYPES } from '@bc/contracts';
import type {
  WebhookDelivery,
  WebhookDispatchStore,
  WebhookEndpoint,
  WebhookRepository,
} from '@bc/contracts';

import { asScopedTx } from '../tx.ts';

// Outgoing webhooks (M10 contract section 6). The 0007 trigger fans each
// subscribed outbox event out to webhook_deliveries plus a worker_private
// queue row; WebhookDispatchStore lets the worker claim, load and finish them.

const MAX_ENDPOINTS = 5;
const MAX_DELIVERY_PAGE = 100;
const MAX_EVENT_TYPES = 20;
const LAST_ERROR_MAX = 64;

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(WEBHOOK_EVENT_TYPES);

interface EndpointRow {
  id: string;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: Date | string;
  last_delivery: { status: string; http_status: number | null; at: string } | null;
}

interface DeliveryRow {
  id: string;
  endpoint_id: string;
  event_type: string;
  status: WebhookDelivery['status'];
  attempts: number;
  last_http_status: number | null;
  last_error: string | null;
  created_at: Date | string;
  delivered_at: Date | string | null;
}

const DELIVERY_COLUMNS =
  'id, endpoint_id, event_type, status, attempts, last_http_status, last_error, created_at, delivered_at';

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toDelivery(row: DeliveryRow): WebhookDelivery {
  return {
    id: row.id,
    endpoint_id: row.endpoint_id,
    event_type: row.event_type,
    status: row.status,
    attempts: row.attempts,
    last_http_status: row.last_http_status,
    last_error: row.last_error,
    created_at: iso(row.created_at),
    delivered_at: row.delivered_at === null ? null : iso(row.delivered_at),
  };
}

function toEndpoint(row: EndpointRow): WebhookEndpoint {
  const last = row.last_delivery;
  return {
    id: row.id,
    url: row.url,
    event_types: row.event_types,
    active: row.active,
    created_at: iso(row.created_at),
    last_delivery:
      last === null
        ? null
        : {
            status: last.status as WebhookDelivery['status'],
            http_status: last.http_status,
            at: last.at,
          },
  };
}

const ENDPOINT_SELECT = `
  SELECT e.id, e.url, e.event_types, e.active, e.created_at,
         (SELECT jsonb_build_object(
            'status', d.status,
            'http_status', d.last_http_status,
            'at', COALESCE(d.delivered_at, d.created_at))
          FROM public.webhook_deliveries d
          WHERE d.tenant_id = e.tenant_id AND d.endpoint_id = e.id
          ORDER BY d.created_at DESC, d.id DESC
          LIMIT 1) AS last_delivery
  FROM public.webhook_endpoints e`;

async function loadEndpoint(client: PoolClient, id: string): Promise<WebhookEndpoint | null> {
  const { rows } = await client.query<EndpointRow>(
    `${ENDPOINT_SELECT} WHERE e.id = $1`,
    [id],
  );
  const row = rows[0];
  return row === undefined ? null : toEndpoint(row);
}

async function requireEndpoint(client: PoolClient, id: string): Promise<void> {
  const { rows } = await client.query('SELECT 1 FROM public.webhook_endpoints WHERE id = $1', [id]);
  if (rows.length === 0) {
    throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
  }
}

function validateEventTypes(eventTypes: string[]): void {
  const valid =
    Array.isArray(eventTypes) &&
    eventTypes.length >= 1 &&
    eventTypes.length <= MAX_EVENT_TYPES &&
    new Set(eventTypes).size === eventTypes.length &&
    eventTypes.every((type) => EVENT_TYPE_SET.has(type));
  if (!valid) {
    throw new DomainError(
      'VALIDATION_ERROR',
      `Webhook event types must be 1 to ${MAX_EVENT_TYPES} unique values from the supported list`,
    );
  }
}

export function createWebhookRepository(): WebhookRepository {
  return {
    async list(tx): Promise<WebhookEndpoint[]> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<EndpointRow>(
        `${ENDPOINT_SELECT} ORDER BY e.created_at DESC, e.id DESC`,
      );
      return rows.map(toEndpoint);
    },

    async create(tx, input): Promise<WebhookEndpoint> {
      const scoped = asScopedTx(tx);
      validateEventTypes(input.event_types);
      const { rows: countRows } = await scoped.client.query<{ n: string }>(
        'SELECT count(*)::text AS n FROM public.webhook_endpoints',
      );
      if (Number(countRows[0]?.n ?? 0) >= MAX_ENDPOINTS) {
        throw new DomainError('VALIDATION_ERROR', 'At most 5 webhook endpoints can exist');
      }
      const { rows } = await scoped.client.query<{ id: string }>(
        `INSERT INTO public.webhook_endpoints
           (tenant_id, url, event_types, signing_secret_sealed, created_by)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [
          scoped.tenantId,
          input.url,
          input.event_types,
          input.signing_secret_sealed,
          scoped.principalId,
        ],
      );
      const id = rows[0]?.id;
      if (id === undefined) throw new Error('Webhook endpoint insert returned no row');
      const endpoint = await loadEndpoint(scoped.client, id);
      if (endpoint === null) throw new Error('Webhook endpoint missing after insert');
      return endpoint;
    },

    async update(tx, id, patch): Promise<WebhookEndpoint> {
      const scoped = asScopedTx(tx);
      if (patch.event_types !== undefined) {
        validateEventTypes(patch.event_types);
      }
      const { rows } = await scoped.client.query<{ id: string }>(
        `UPDATE public.webhook_endpoints
         SET active = COALESCE($2::boolean, active),
             event_types = COALESCE($3::text[], event_types),
             updated_at = now()
         WHERE id = $1
         RETURNING id`,
        [id, patch.active ?? null, patch.event_types ?? null],
      );
      if (rows.length === 0) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
      const endpoint = await loadEndpoint(scoped.client, id);
      if (endpoint === null) throw new Error('Webhook endpoint missing after update');
      return endpoint;
    },

    async delete(tx, id): Promise<void> {
      const scoped = asScopedTx(tx);
      const { rowCount } = await scoped.client.query(
        'DELETE FROM public.webhook_endpoints WHERE id = $1',
        [id],
      );
      if (rowCount === 0) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
    },

    async listDeliveries(tx, endpointId, limit): Promise<WebhookDelivery[]> {
      const scoped = asScopedTx(tx);
      await requireEndpoint(scoped.client, endpointId);
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DELIVERY_PAGE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_DELIVERY_PAGE}`,
        );
      }
      const { rows } = await scoped.client.query<DeliveryRow>(
        `SELECT ${DELIVERY_COLUMNS} FROM public.webhook_deliveries
         WHERE endpoint_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT $2`,
        [endpointId, limit],
      );
      return rows.map(toDelivery);
    },

    async enqueueTest(tx, endpointId): Promise<WebhookDelivery> {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ id: string; created_by: string }>(
        'SELECT id, created_by FROM public.webhook_endpoints WHERE id = $1',
        [endpointId],
      );
      const endpoint = rows[0];
      if (endpoint === undefined) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
      const payload = {
        event_id: null,
        occurred_at: new Date().toISOString(),
        data: { test: true },
      };
      const { rows: inserted } = await scoped.client.query<DeliveryRow>(
        `INSERT INTO public.webhook_deliveries
           (tenant_id, endpoint_id, event_type, payload)
         VALUES ($1, $2, 'webhook.test', $3::jsonb)
         RETURNING ${DELIVERY_COLUMNS}`,
        [scoped.tenantId, endpointId, JSON.stringify(payload)],
      );
      const row = inserted[0];
      if (row === undefined) throw new Error('Webhook test delivery insert returned no row');
      await scoped.client.query(
        `INSERT INTO worker_private.webhook_queue (delivery_id, tenant_id, principal_id)
         VALUES ($1, $2, $3)`,
        [row.id, scoped.tenantId, endpoint.created_by],
      );
      return toDelivery(row);
    },
  };
}

interface QueueClaimRow {
  delivery_id: string;
  tenant_id: string;
  principal_id: string;
}

interface LoadRow extends DeliveryRow {
  payload: Record<string, unknown>;
  url: string;
  signing_secret_sealed: string;
  active: boolean;
}

// Cross-tenant dispatcher store. claim() runs on a pool connection without a
// tenant because worker_private.webhook_queue is shared work state; load() and
// finish() run inside the delivery's tenant transaction.
export function createWebhookDispatchStore(pool: Pool): WebhookDispatchStore {
  return {
    async claim(limit: number, lockSecs: number) {
      const { rows } = await pool.query<QueueClaimRow>(
        `UPDATE worker_private.webhook_queue
         SET locked_until = now() + ($2 * interval '1 second')
         WHERE delivery_id IN (
           SELECT delivery_id FROM worker_private.webhook_queue
           WHERE available_at <= now()
             AND (locked_until IS NULL OR locked_until < now())
           ORDER BY available_at, delivery_id
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING delivery_id, tenant_id, principal_id`,
        [limit, lockSecs],
      );
      return rows.map((row) => ({
        delivery_id: row.delivery_id,
        tenant_id: row.tenant_id,
        principal_id: row.principal_id,
      }));
    },

    async load(tx, deliveryId) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<LoadRow>(
        `SELECT d.id, d.endpoint_id, d.event_type, d.status, d.attempts,
                d.last_http_status, d.last_error, d.created_at, d.delivered_at,
                d.payload, e.url, e.signing_secret_sealed, e.active
         FROM public.webhook_deliveries d
         JOIN public.webhook_endpoints e
           ON e.tenant_id = d.tenant_id AND e.id = d.endpoint_id
         WHERE d.id = $1`,
        [deliveryId],
      );
      const row = rows[0];
      if (row === undefined || row.active !== true) return null;
      return {
        delivery: toDelivery(row),
        payload: row.payload,
        url: row.url,
        signing_secret_sealed: row.signing_secret_sealed,
      };
    },

    async finish(tx, deliveryId, outcome): Promise<void> {
      const scoped = asScopedTx(tx);
      const error =
        outcome.kind === 'retry' || outcome.kind === 'failed'
          ? outcome.error.slice(0, LAST_ERROR_MAX)
          : null;
      switch (outcome.kind) {
        case 'delivered':
          await scoped.client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'delivered', attempts = attempts + 1, last_http_status = $2, delivered_at = now()
             WHERE id = $1`,
            [deliveryId, outcome.http_status],
          );
          break;
        case 'retry':
          await scoped.client.query(
            `UPDATE public.webhook_deliveries
             SET attempts = attempts + 1, last_http_status = $2, last_error = $3
             WHERE id = $1`,
            [deliveryId, outcome.http_status, error],
          );
          await scoped.client.query(
            `UPDATE worker_private.webhook_queue
             SET available_at = now() + ($3 * interval '1 second'), locked_until = NULL
             WHERE delivery_id = $1 AND tenant_id = $2`,
            [deliveryId, scoped.tenantId, outcome.retryAfterSecs],
          );
          return;
        case 'failed':
          await scoped.client.query(
            `UPDATE public.webhook_deliveries
             SET status = 'failed', attempts = attempts + 1, last_http_status = $2, last_error = $3
             WHERE id = $1`,
            [deliveryId, outcome.http_status, error],
          );
          break;
        case 'drop':
          break;
      }
      await scoped.client.query(
        'DELETE FROM worker_private.webhook_queue WHERE delivery_id = $1 AND tenant_id = $2',
        [deliveryId, scoped.tenantId],
      );
    },
  };
}
