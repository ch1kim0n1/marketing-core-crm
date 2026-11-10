import type { Pool } from 'pg';

import type { ImportQueue, ImportTask, QueueItem, TenantTx } from '@bc/contracts';

import { asScopedTx } from './tx.ts';

interface QueueRow {
  import_id: string;
  tenant_id: string;
  task: ImportTask;
  principal_id: string;
  correlation_id: string;
  attempts: number;
}

function toQueueItem(row: QueueRow): QueueItem {
  return {
    import_id: row.import_id,
    tenant_id: row.tenant_id,
    task: row.task,
    principal_id: row.principal_id,
    correlation_id: row.correlation_id,
    attempts: row.attempts,
  };
}

// Cross-tenant work queue on worker_private.import_queue (migration 0004). The
// table holds IDs only and has no RLS by design; every effect still runs inside
// a tenant transaction opened by the worker. enqueue() takes the caller's
// TenantTx so the queue write commits atomically with the state transition.
export function createImportQueue(pool: Pool): ImportQueue {
  return {
    async enqueue(tx: TenantTx, item) {
      const scoped = asScopedTx(tx);
      await scoped.client.query(
        `INSERT INTO worker_private.import_queue
           (import_id, tenant_id, task, principal_id, correlation_id)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (import_id) DO UPDATE
         SET tenant_id = EXCLUDED.tenant_id,
             task = EXCLUDED.task,
             principal_id = EXCLUDED.principal_id,
             correlation_id = EXCLUDED.correlation_id,
             available_at = now(),
             locked_until = NULL,
             last_error = NULL,
             attempts = 0`,
        [
          item.import_id,
          scoped.tenantId,
          item.task,
          item.principal_id,
          item.correlation_id,
        ],
      );
    },

    // Single-statement claim: the subquery takes the row lock with
    // FOR UPDATE SKIP LOCKED so concurrent workers never get the same item,
    // and the outer UPDATE sets the lease and bumps attempts atomically.
    async claim(leaseSec: number): Promise<QueueItem | null> {
      const { rows } = await pool.query<QueueRow>(
        `UPDATE worker_private.import_queue
         SET locked_until = now() + ($1 * interval '1 second'),
             attempts = attempts + 1
         WHERE import_id = (
           SELECT import_id FROM worker_private.import_queue
           WHERE available_at <= now()
             AND (locked_until IS NULL OR locked_until <= now())
           ORDER BY available_at ASC, import_id ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING import_id, tenant_id, task, principal_id, correlation_id, attempts`,
        [leaseSec],
      );
      const row = rows[0];
      return row === undefined ? null : toQueueItem(row);
    },

    async complete(importId: string, task: ImportTask): Promise<void> {
      await pool.query(
        'DELETE FROM worker_private.import_queue WHERE import_id = $1 AND task = $2',
        [importId, task],
      );
    },

    async retryLater(importId: string, delaySec: number, error: string): Promise<void> {
      await pool.query(
        `UPDATE worker_private.import_queue
         SET locked_until = NULL,
             available_at = now() + ($2 * interval '1 second'),
             last_error = $3
         WHERE import_id = $1`,
        [importId, delaySec, error],
      );
    },
  };
}
