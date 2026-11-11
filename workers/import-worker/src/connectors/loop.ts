import type { ConnectorSyncQueue } from '@bc/contracts';

import {
  runConnectorSync,
  type ConnectorSyncClaim,
  type ConnectorSyncDeps,
  type ConnectorSyncOutcome,
} from './sync.ts';

// Connector sync poll loop (CONTRACTS m11c section 3). Claims due rows from
// worker_private.connector_queue, runs each claimed sync and schedules the
// next poll. Claim bookkeeping (done/retry/attempt counting) lives inside
// runConnectorSync. Errors are logged as fixed sentences only: never tokens,
// provider bodies or row values.

export const CONNECTOR_CLAIM_LIMIT = 3;
export const CONNECTOR_LOCK_SECS = 900;

export interface ConnectorLoopDeps {
  connectorQueue: ConnectorSyncQueue;
  sync: (claim: ConnectorSyncClaim) => Promise<ConnectorSyncOutcome>;
  pollMs?: number;
  claimLimit?: number;
  lockSecs?: number;
  logger?: (event: Record<string, unknown>) => void;
}

export interface ConnectorLoop {
  /** Claims and processes one batch. Returns the number of claimed runs. */
  runOnce(): Promise<number>;
  start(): void;
  stop(): Promise<void>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createConnectorLoop(deps: ConnectorLoopDeps): ConnectorLoop {
  const pollMs = deps.pollMs ?? 3_000;
  const claimLimit = deps.claimLimit ?? CONNECTOR_CLAIM_LIMIT;
  const lockSecs = deps.lockSecs ?? CONNECTOR_LOCK_SECS;
  const log = deps.logger ?? (() => undefined);
  const emit = (event: Record<string, unknown>): void => {
    try {
      log(event);
    } catch {
      // Logging must never break the loop.
    }
  };

  async function runOnce(): Promise<number> {
    const claimed = await deps.connectorQueue.claim(claimLimit, lockSecs);
    for (const item of claimed) {
      try {
        const outcome = await deps.sync(item);
        if (outcome !== 'done' && outcome !== 'skipped') {
          emit({
            level: 'warn',
            msg: 'connector sync deferred',
            run_id: item.run_id,
            tenant_id: item.tenant_id,
            outcome,
          });
        }
      } catch {
        // The queue row stays locked until its lease expires, then another
        // claim picks it up. Never log the error object: it can embed URLs.
        emit({
          level: 'warn',
          msg: 'connector sync errored',
          run_id: item.run_id,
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
          emit({ level: 'warn', msg: 'connector claim failed' });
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

// Convenience for main.ts and tests: build the default sync runner bound to
// the worker dependencies.
export function connectorSyncRunner(deps: ConnectorSyncDeps) {
  return (claim: ConnectorSyncClaim): Promise<ConnectorSyncOutcome> => runConnectorSync(deps, claim);
}
