import { randomBytes, randomUUID } from 'node:crypto';

import type {
  TenantContext,
  TenantTx,
  UnitOfWork,
  Uuid,
  WebhookDelivery,
  WebhookDispatchStore,
} from '@bc/contracts';
import { parseSecretKey, sealSecret, verifyWebhookSignature } from '@bc/domain/secrets';
import { describe, expect, it } from 'vitest';

import { createWebhookDispatcher, type WebhookLogEvent } from '../src/webhooks.ts';

// Unit tests for the webhook dispatcher with a fake dispatch store, fake
// fetch, fake clock and fake DNS. No network or database is touched.

type FinishOutcome = Parameters<WebhookDispatchStore['finish']>[2];

interface QueueEntry {
  delivery_id: Uuid;
  tenant_id: Uuid;
  principal_id: Uuid;
}

interface StoredDelivery {
  delivery: WebhookDelivery;
  payload: Record<string, unknown>;
  url: string;
  signing_secret_sealed: string;
  active: boolean;
}

class FakeDispatchStore implements WebhookDispatchStore {
  // pending mirrors worker_private.webhook_queue rows that are due; locked
  // holds claimed rows until finish() resolves them, like the real lease.
  readonly pending: QueueEntry[] = [];
  private readonly locked = new Map<Uuid, QueueEntry>();
  readonly deliveries = new Map<Uuid, StoredDelivery>();
  readonly finishes: Array<{ delivery_id: Uuid; outcome: FinishOutcome }> = [];
  readonly claimCalls: Array<{ limit: number; lockSecs: number }> = [];

  seed(entry: QueueEntry, stored: Omit<StoredDelivery, 'active'> & { active?: boolean }): void {
    this.pending.push(entry);
    this.locked.delete(entry.delivery_id);
    this.deliveries.set(entry.delivery_id, { ...stored, active: stored.active ?? true });
  }

  async claim(limit: number, lockSecs: number): Promise<QueueEntry[]> {
    this.claimCalls.push({ limit, lockSecs });
    const taken = this.pending.splice(0, limit);
    for (const entry of taken) this.locked.set(entry.delivery_id, entry);
    return taken;
  }

  async load(_tx: TenantTx, deliveryId: Uuid) {
    const stored = this.deliveries.get(deliveryId);
    if (stored === undefined || stored.active !== true) return null;
    return {
      delivery: stored.delivery,
      payload: stored.payload,
      url: stored.url,
      signing_secret_sealed: stored.signing_secret_sealed,
    };
  }

  async finish(_tx: TenantTx, deliveryId: Uuid, outcome: FinishOutcome): Promise<void> {
    this.finishes.push({ delivery_id: deliveryId, outcome });
    const entry = this.locked.get(deliveryId);
    const stored = this.deliveries.get(deliveryId);
    if (stored !== undefined) {
      const delivery = stored.delivery;
      switch (outcome.kind) {
        case 'delivered':
          delivery.status = 'delivered';
          delivery.delivered_at = new Date().toISOString();
          delivery.last_http_status = outcome.http_status;
          break;
        case 'retry':
          delivery.attempts += 1;
          delivery.last_http_status = outcome.http_status;
          delivery.last_error = outcome.error;
          break;
        case 'failed':
          delivery.attempts += 1;
          delivery.status = 'failed';
          delivery.last_http_status = outcome.http_status;
          delivery.last_error = outcome.error;
          break;
        case 'drop':
          break;
      }
    }
    this.locked.delete(deliveryId);
    if (outcome.kind === 'retry' && entry !== undefined) {
      this.pending.push(entry);
    }
  }
}

class RecordingUow implements UnitOfWork {
  readonly contexts: TenantContext[] = [];

  async withTenant<T>(ctx: TenantContext, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    this.contexts.push(ctx);
    return fn({ tenantId: ctx.tenantId });
  }
}

const TENANT_ID = randomUUID();
const PRINCIPAL_ID = randomUUID();
const DELIVERY_ID = randomUUID();
const ENDPOINT_ID = randomUUID();
const NOW_MS = 1_800_000_000_000;
const NOW_SECS = Math.floor(NOW_MS / 1000);
const PLAINTEXT_SECRET = 'whsec_fake_secret_for_unit_tests_only';
const SECRET_KEY_B64 = randomBytes(32).toString('base64');
const SECRET_KEY = parseSecretKey(SECRET_KEY_B64)!;
const PUBLIC_IP = { address: '93.184.216.34', family: 4 };

const ENTRY: QueueEntry = {
  delivery_id: DELIVERY_ID,
  tenant_id: TENANT_ID,
  principal_id: PRINCIPAL_ID,
};

function deliveryFixture(overrides: Partial<WebhookDelivery> = {}): WebhookDelivery {
  return {
    id: DELIVERY_ID,
    endpoint_id: ENDPOINT_ID,
    event_type: 'object.created',
    status: 'pending',
    attempts: 0,
    last_http_status: null,
    last_error: null,
    created_at: '2026-01-02T03:04:05.000Z',
    delivered_at: null,
    ...overrides,
  };
}

const PAYLOAD: Record<string, unknown> = {
  event_id: randomUUID(),
  occurred_at: '2026-01-02T03:04:05.000Z',
  data: { object_id: randomUUID(), object_version: 3 },
};

function seedDelivery(
  store: FakeDispatchStore,
  options: { url?: string; attempts?: number; sealed?: string; active?: boolean } = {},
): void {
  store.seed(ENTRY, {
    delivery: deliveryFixture({ attempts: options.attempts ?? 0 }),
    payload: PAYLOAD,
    url: options.url ?? 'https://hooks.example.com/endpoint?token=QUERY_CANARY',
    signing_secret_sealed:
      options.sealed ?? sealSecret(SECRET_KEY, TENANT_ID, 'webhook_secret', PLAINTEXT_SECRET),
    active: options.active,
  });
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

function recorder(handler: (call: FetchCall) => Promise<Response> | Response) {
  const calls: FetchCall[] = [];
  const fn = (async (url: unknown, init: unknown) => {
    const call = { url: String(url), init: init as RequestInit };
    calls.push(call);
    return handler(call);
  }) as typeof fetch;
  return { fn, calls };
}

function okFetch() {
  return recorder(() => new Response('ok', { status: 200 }));
}

function dispatcherFor(parts: {
  store: FakeDispatchStore;
  uow: RecordingUow;
  fetch: typeof fetch;
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  allowInsecure?: boolean;
  timeoutMs?: number;
  logger?: (event: WebhookLogEvent) => void;
}) {
  return createWebhookDispatcher({
    store: parts.store,
    uow: parts.uow,
    secretKey: SECRET_KEY_B64,
    allowInsecure: parts.allowInsecure,
    fetch: parts.fetch,
    now: () => NOW_MS,
    resolveHost: parts.resolveHost ?? (async () => [PUBLIC_IP]),
    timeoutMs: parts.timeoutMs,
    logger: parts.logger,
  });
}

function headersOf(call: FetchCall): Record<string, string> {
  return call.init.headers as Record<string, string>;
}

describe('createWebhookDispatcher', () => {
  it('claims 20 with a 60 second lock and delivers on 200 with a verifiable signature', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    const claimed = await dispatcher.runOnce();

    expect(claimed).toBe(1);
    expect(store.claimCalls).toEqual([{ limit: 20, lockSecs: 60 }]);
    expect(store.finishes).toHaveLength(1);
    expect(store.finishes[0]!.outcome).toEqual({ kind: 'delivered', http_status: 200 });
    expect(store.deliveries.get(DELIVERY_ID)!.delivery.status).toBe('delivered');

    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe('https://hooks.example.com/endpoint?token=QUERY_CANARY');
    expect(call.init.method).toBe('POST');
    expect(call.init.redirect).toBe('manual');

    const headers = headersOf(call);
    expect(headers['content-type']).toBe('application/json');
    expect(headers['user-agent']).toBe('BusinessCore-Webhooks/1');
    expect(headers['BC-Webhook-Id']).toBe(DELIVERY_ID);
    expect(headers['BC-Webhook-Timestamp']).toBe(String(NOW_SECS));

    const body = call.init.body as string;
    expect(JSON.parse(body)).toEqual({
      id: DELIVERY_ID,
      type: 'object.created',
      workspace_id: TENANT_ID,
      created_at: '2026-01-02T03:04:05.000Z',
      data: PAYLOAD,
    });
    expect(verifyWebhookSignature(
      PLAINTEXT_SECRET,
      Number(headers['BC-Webhook-Timestamp']),
      body,
      headers['BC-Webhook-Signature']!,
      NOW_SECS,
    )).toBe(true);

    // Every store call ran inside the delivery tenant as the endpoint creator.
    expect(uow.contexts.length).toBeGreaterThan(0);
    for (const ctx of uow.contexts) {
      expect(ctx.tenantId).toBe(TENANT_ID);
      expect(ctx.principalId).toBe(PRINCIPAL_ID);
    }
  });

  it('retries on http 500 with the contract delays, then fails on the sixth', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn } = recorder(() => new Response('err', { status: 500 }));
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    for (let attempt = 0; attempt < 6; attempt += 1) {
      await dispatcher.runOnce();
    }

    const outcomes = store.finishes.map((f) => f.outcome);
    expect(outcomes.slice(0, 5)).toEqual([
      { kind: 'retry', http_status: 500, error: 'http_500', retryAfterSecs: 30 },
      { kind: 'retry', http_status: 500, error: 'http_500', retryAfterSecs: 120 },
      { kind: 'retry', http_status: 500, error: 'http_500', retryAfterSecs: 600 },
      { kind: 'retry', http_status: 500, error: 'http_500', retryAfterSecs: 3600 },
      { kind: 'retry', http_status: 500, error: 'http_500', retryAfterSecs: 21600 },
    ]);
    expect(outcomes[5]).toEqual({ kind: 'failed', http_status: 500, error: 'http_500' });
    expect(store.deliveries.get(DELIVERY_ID)!.delivery.status).toBe('failed');
    expect(store.deliveries.get(DELIVERY_ID)!.delivery.attempts).toBe(6);
  });

  it('retries a single failure with the first delay', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn } = recorder(() => new Response('err', { status: 503 }));
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'retry',
      http_status: 503,
      error: 'http_503',
      retryAfterSecs: 30,
    });
  });

  it('retries with error timeout when the request exceeds the deadline', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    // The fetch must reject when the signal aborts, like undici does.
    const abortAware = (async (url: unknown, init: unknown) => {
      const call = { url: String(url), init: init as RequestInit };
      return new Promise<Response>((_resolve, reject) => {
        call.init.signal?.addEventListener('abort', () =>
          reject(new DOMException('The operation was aborted', 'AbortError')),
        );
      });
    }) as typeof fetch;
    const dispatcher = dispatcherFor({ store, uow, fetch: abortAware, timeoutMs: 20 });

    await dispatcher.runOnce();

    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'retry',
      http_status: null,
      error: 'timeout',
      retryAfterSecs: 30,
    });
  });

  it('counts a 302 redirect as a failure', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn, calls } = recorder(() => new Response(null, { status: 302 }));
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(calls[0]!.init.redirect).toBe('manual');
    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'retry',
      http_status: 302,
      error: 'http_302',
      retryAfterSecs: 30,
    });
  });

  it('retries as network when fetch throws a non-timeout error', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn } = recorder(() => {
      throw new TypeError('fetch failed');
    });
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'retry',
      http_status: null,
      error: 'network',
      retryAfterSecs: 30,
    });
  });

  it('fails blocked_address without calling fetch when DNS returns a private address', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({
      store,
      uow,
      fetch: fn,
      resolveHost: async () => [{ address: '10.1.2.3', family: 4 }],
    });

    await dispatcher.runOnce();

    expect(calls).toHaveLength(0);
    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'failed',
      http_status: null,
      error: 'blocked_address',
    });
  });

  it('blocks localhost names without calling fetch or resolving DNS', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store, { url: 'https://localhost:8443/hook' });
    const { fn, calls } = okFetch();
    let resolved = false;
    const dispatcher = dispatcherFor({
      store,
      uow,
      fetch: fn,
      resolveHost: async () => {
        resolved = true;
        return [PUBLIC_IP];
      },
    });

    await dispatcher.runOnce();

    expect(resolved).toBe(false);
    expect(calls).toHaveLength(0);
    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'failed',
      http_status: null,
      error: 'blocked_address',
    });
  });

  it('lets http://127.0.0.1 through when allowInsecure is set', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store, { url: 'http://127.0.0.1:8123/hook' });
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({
      store,
      uow,
      fetch: fn,
      allowInsecure: true,
      resolveHost: async () => {
        throw new Error('resolveHost must not be called with allowInsecure');
      },
    });

    await dispatcher.runOnce();

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:8123/hook');
    expect(store.finishes[0]!.outcome).toEqual({ kind: 'delivered', http_status: 200 });
  });

  it('fails bad_secret when the sealed secret cannot be opened', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    const otherTenant = randomUUID();
    seedDelivery(store, {
      sealed: sealSecret(SECRET_KEY, otherTenant, 'webhook_secret', PLAINTEXT_SECRET),
    });
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(calls).toHaveLength(0);
    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'failed',
      http_status: null,
      error: 'bad_secret',
    });
  });

  it('fails bad_url for an unparseable endpoint URL', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store, { url: 'not a url' });
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(calls).toHaveLength(0);
    expect(store.finishes[0]!.outcome).toEqual({
      kind: 'failed',
      http_status: null,
      error: 'bad_url',
    });
  });

  it('drops the queue row when the delivery or endpoint is gone', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    store.pending.push(ENTRY);
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(calls).toHaveLength(0);
    expect(store.finishes[0]!.outcome).toEqual({ kind: 'drop' });
  });

  it('drops the queue row when the endpoint is inactive', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store, { active: false });
    const { fn, calls } = okFetch();
    const dispatcher = dispatcherFor({ store, uow, fetch: fn });

    await dispatcher.runOnce();

    expect(calls).toHaveLength(0);
    expect(store.finishes[0]!.outcome).toEqual({ kind: 'drop' });
  });

  it('never logs the secret, the URL or its query string', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    seedDelivery(store);
    const { fn } = recorder(() => new Response('err', { status: 500 }));
    const events: WebhookLogEvent[] = [];
    const dispatcher = dispatcherFor({
      store,
      uow,
      fetch: fn,
      logger: (event) => events.push(event),
    });

    await dispatcher.runOnce();

    const logged = JSON.stringify(events);
    expect(events.length).toBeGreaterThan(0);
    expect(logged).not.toContain(PLAINTEXT_SECRET);
    expect(logged).not.toContain('QUERY_CANARY');
    expect(logged).not.toContain('hooks.example.com');
    expect(logged).not.toContain(SECRET_KEY_B64);
  });

  it('start and stop run the poll loop until stopped', async () => {
    const store = new FakeDispatchStore();
    const uow = new RecordingUow();
    const { fn } = okFetch();
    const dispatcher = createWebhookDispatcher({
      store,
      uow,
      secretKey: SECRET_KEY_B64,
      fetch: fn,
      now: () => NOW_MS,
      resolveHost: async () => [PUBLIC_IP],
      pollMs: 5,
    });

    dispatcher.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await dispatcher.stop();

    expect(store.claimCalls.length).toBeGreaterThanOrEqual(1);
    expect(store.claimCalls[0]).toEqual({ limit: 20, lockSecs: 60 });
  });
});
