import { lookup } from 'node:dns/promises';

import type {
  Capability,
  TenantContext,
  Uuid,
  UnitOfWork,
  WebhookDelivery,
  WebhookDispatchStore,
} from '@bc/contracts';
import { openSecret, parseSecretKey, webhookSignature } from '@bc/domain/secrets';

import { isBlockedIp, isSafeWebhookUrl } from './webhook-url.ts';

// Outgoing webhook dispatcher (contract v12.2 section 6). Claims due rows from
// worker_private.webhook_queue, loads each delivery inside its tenant
// transaction, POSTs the signed payload and records the outcome. Response
// bodies, secrets, URLs and record values are never logged or stored.

export const WEBHOOK_CLAIM_LIMIT = 20;
export const WEBHOOK_LOCK_SECS = 60;
export const WEBHOOK_TIMEOUT_MS = 5_000;
export const WEBHOOK_RETRY_DELAYS_SECS = [30, 120, 600, 3600, 21600] as const;
const MAX_ATTEMPTS = WEBHOOK_RETRY_DELAYS_SECS.length + 1;

export interface WebhookDispatchItem {
  delivery_id: Uuid;
  tenant_id: Uuid;
  principal_id: Uuid;
}

export interface WebhookLogEvent {
  level: 'info' | 'warn' | 'error';
  msg: string;
  delivery_id?: Uuid;
  tenant_id?: Uuid;
  event_type?: string;
  outcome?: string;
  http_status?: number | null;
  error?: string;
}

export interface WebhookDispatcherDeps {
  store: WebhookDispatchStore;
  uow: UnitOfWork;
  /** Raw BC_SECRET_KEY value (32 bytes, base64). Missing or malformed secrets fail deliveries as bad_secret. */
  secretKey?: string;
  /** Allows http:// and private/loopback targets; tests and local development only. */
  allowInsecure?: boolean;
  fetch?: typeof fetch;
  /** Milliseconds since epoch; injectable for tests. */
  now?: () => number;
  /** DNS resolver returning every address for a host; injectable for tests. */
  resolveHost?: (host: string) => Promise<Array<{ address: string; family: number }>>;
  timeoutMs?: number;
  pollMs?: number;
  logger?: (event: WebhookLogEvent) => void;
}

export interface WebhookDispatcher {
  /** Claims and processes one batch. Returns the number of claimed deliveries. */
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

type FinishOutcome = Parameters<WebhookDispatchStore['finish']>[2];

interface LoadedDelivery {
  delivery: WebhookDelivery;
  payload: Record<string, unknown>;
  url: string;
  signing_secret_sealed: string;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tenantContext(item: WebhookDispatchItem): TenantContext {
  return {
    tenantId: item.tenant_id,
    principalId: item.principal_id,
    requestId: `webhook-${item.delivery_id}`,
    capabilities: new Set<Capability>(),
  };
}

export function createWebhookDispatcher(deps: WebhookDispatcherDeps): WebhookDispatcher {
  const fetchImpl = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const resolveHost =
    deps.resolveHost ??
    (async (host: string) => lookup(host, { all: true }));
  const allowInsecure = deps.allowInsecure === true;
  const timeoutMs = deps.timeoutMs ?? WEBHOOK_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? 2_000;
  const log = deps.logger ?? (() => undefined);
  const secretKey = deps.secretKey === undefined ? null : parseSecretKey(deps.secretKey);

  const emit = (event: WebhookLogEvent): void => {
    try {
      log(event);
    } catch {
      // Logging must never break delivery.
    }
  };

  function retryOrFail(
    delivery: WebhookDelivery,
    httpStatus: number | null,
    error: string,
  ): FinishOutcome {
    if (delivery.attempts + 1 >= MAX_ATTEMPTS) {
      return { kind: 'failed', http_status: httpStatus, error };
    }
    return {
      kind: 'retry',
      http_status: httpStatus,
      error,
      retryAfterSecs: WEBHOOK_RETRY_DELAYS_SECS[delivery.attempts] ?? WEBHOOK_RETRY_DELAYS_SECS[WEBHOOK_RETRY_DELAYS_SECS.length - 1]!,
    };
  }

  // Static URL gate plus DNS resolution. Returns a terminal failure outcome,
  // a retryable 'network' outcome encoded as an error string, or null when
  // the destination may be fetched. Never returns or logs the URL itself.
  async function gateUrl(rawUrl: string): Promise<FinishOutcome | 'network' | null> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { kind: 'failed', http_status: null, error: 'bad_url' };
    }
    if (parsed.username !== '' || parsed.password !== '') {
      return { kind: 'failed', http_status: null, error: 'bad_url' };
    }
    if (parsed.protocol !== 'https:' && !(allowInsecure && parsed.protocol === 'http:')) {
      return { kind: 'failed', http_status: null, error: 'bad_url' };
    }
    if (allowInsecure) return null;

    const staticCheck = isSafeWebhookUrl(rawUrl, false);
    if (!staticCheck.ok) {
      const blocked =
        staticCheck.reason === 'localhost_not_allowed' ||
        staticCheck.reason === 'metadata_host_not_allowed' ||
        staticCheck.reason === 'address_not_allowed';
      return {
        kind: 'failed',
        http_status: null,
        error: blocked ? 'blocked_address' : 'bad_url',
      };
    }

    const host = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await resolveHost(host);
    } catch {
      return 'network';
    }
    if (addresses.length === 0) return 'network';
    if (addresses.some((entry) => isBlockedIp(entry.address))) {
      return { kind: 'failed', http_status: null, error: 'blocked_address' };
    }
    return null;
  }

  async function attempt(item: WebhookDispatchItem, loaded: LoadedDelivery): Promise<FinishOutcome> {
    const { delivery, payload } = loaded;

    let secret: string;
    if (secretKey === null) {
      return { kind: 'failed', http_status: null, error: 'bad_secret' };
    }
    try {
      secret = openSecret(secretKey, item.tenant_id, 'webhook_secret', loaded.signing_secret_sealed);
    } catch {
      return { kind: 'failed', http_status: null, error: 'bad_secret' };
    }

    const gate = await gateUrl(loaded.url);
    if (gate !== null) {
      if (gate === 'network') {
        return retryOrFail(delivery, null, 'network');
      }
      return gate;
    }

    const timestamp = Math.floor(now() / 1000);
    const body = JSON.stringify({
      id: delivery.id,
      type: delivery.event_type,
      workspace_id: item.tenant_id,
      created_at: delivery.created_at,
      data: payload,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'user-agent': 'BusinessCore-Webhooks/1',
      'BC-Webhook-Id': delivery.id,
      'BC-Webhook-Timestamp': String(timestamp),
      'BC-Webhook-Signature': webhookSignature(secret, timestamp, body),
    };

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    let status: number;
    try {
      const response = await fetchImpl(loaded.url, {
        method: 'POST',
        headers,
        body,
        redirect: 'manual',
        signal: controller.signal,
      });
      status = response.status;
    } catch {
      return retryOrFail(delivery, null, timedOut ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }

    if (status >= 200 && status < 300) {
      return { kind: 'delivered', http_status: status };
    }
    return retryOrFail(delivery, status, `http_${status}`);
  }

  async function deliverOne(item: WebhookDispatchItem): Promise<void> {
    const ctx = tenantContext(item);
    const loaded = await deps.uow.withTenant(ctx, (tx) => deps.store.load(tx, item.delivery_id));
    if (loaded === null) {
      await deps.uow.withTenant(ctx, async (tx) => {
        await deps.store.finish(tx, item.delivery_id, { kind: 'drop' });
      });
      emit({
        level: 'info',
        msg: 'webhook delivery dropped',
        delivery_id: item.delivery_id,
        tenant_id: item.tenant_id,
        outcome: 'drop',
      });
      return;
    }

    const outcome = await attempt(item, loaded);
    await deps.uow.withTenant(ctx, async (tx) => {
      await deps.store.finish(tx, item.delivery_id, outcome);
    });
    const base = {
      delivery_id: item.delivery_id,
      tenant_id: item.tenant_id,
      event_type: loaded.delivery.event_type,
      http_status: 'http_status' in outcome ? outcome.http_status : null,
    };
    if (outcome.kind === 'delivered') {
      emit({ level: 'info', msg: 'webhook delivery sent', ...base, outcome: 'delivered' });
    } else if (outcome.kind === 'retry') {
      emit({ level: 'warn', msg: 'webhook delivery will retry', ...base, outcome: 'retry', error: outcome.error });
    } else if (outcome.kind === 'failed') {
      emit({ level: 'error', msg: 'webhook delivery failed', ...base, outcome: 'failed', error: outcome.error });
    }
  }

  async function runOnce(): Promise<number> {
    const claimed = await deps.store.claim(WEBHOOK_CLAIM_LIMIT, WEBHOOK_LOCK_SECS);
    for (const item of claimed) {
      try {
        await deliverOne(item);
      } catch {
        // The queue row stays locked until its lease expires, then another
        // claim picks it up. Never log the error object: it can embed URLs.
        emit({
          level: 'warn',
          msg: 'webhook delivery errored',
          delivery_id: item.delivery_id,
          tenant_id: item.tenant_id,
        });
      }
    }
    return claimed.length;
  }

  let running = false;
  let loopPromise: Promise<void> | null = null;

  function start(): void {
    if (running) return;
    running = true;
    loopPromise = (async () => {
      while (running) {
        try {
          const claimed = await runOnce();
          if (claimed === 0) await sleep(pollMs);
        } catch {
          emit({ level: 'warn', msg: 'webhook claim failed' });
          await sleep(pollMs);
        }
      }
    })();
  }

  async function stop(): Promise<void> {
    running = false;
    await loopPromise;
  }

  return { runOnce, start, stop };
}
