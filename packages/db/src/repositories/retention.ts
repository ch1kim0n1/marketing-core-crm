import type { Pool, PoolClient } from 'pg';

import { IMPORT_TRANSITIONS } from '@bc/contracts';
import type {
  RetentionJobStore,
  RetentionPolicyConfig,
  RetentionReader,
  Uuid,
} from '@bc/contracts';

import { asScopedTx, hashJson } from '../tx.ts';

// Retention (M11a contract section 5). The reader runs inside the tenant
// transaction like every repository. The job store runs on the migrator pool:
// FORCE ROW LEVEL SECURITY applies to the table owner too, so every statement
// that touches a tenant table runs in a transaction that first sets
// app.tenant_id for that tenant.

// States with no outgoing transition in IMPORT_TRANSITIONS are final; stale
// imports in any other state are cancelled by the retention job.
const TERMINAL_IMPORT_STATES: readonly string[] = Object.entries(IMPORT_TRANSITIONS)
  .filter(([, targets]) => targets.length === 0)
  .map(([state]) => state);

const RETENTION_AUDIT_REQUEST_ID = 'retention';

async function withTenantGuc<T>(
  pool: Pool,
  tenantId: string,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Tenants that still hold data. Deleted workspaces are included: their rows
// are purged only after purge_after, and retention applies until then.
async function listRetentionTenants(pool: Pool): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM public.tenants
     WHERE status IN ('active', 'deleted')
     ORDER BY created_at, id`,
  );
  return rows.map((row) => row.id);
}

export function createRetentionReader(): RetentionReader {
  return {
    async status(tx, policy: RetentionPolicyConfig) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{
        pending: string;
        oldest: Date | string | null;
      }>(
        `SELECT count(*)::text AS pending, min(created_at) AS oldest
         FROM public.source_artifacts
         WHERE purged_at IS NULL
           AND created_at < now() - make_interval(days => $1)`,
        [policy.upload_days],
      );
      const oldest = rows[0]?.oldest ?? null;
      return {
        uploads_pending_removal: Number(rows[0]?.pending ?? 0),
        oldest_upload_at:
          oldest === null
            ? null
            : oldest instanceof Date
              ? oldest.toISOString()
              : new Date(oldest).toISOString(),
      };
    },
  };
}

export interface RetentionJobStoreOptions {
  /** Counts-only log sink; defaults to a JSON line on stderr. */
  logger?: (event: Record<string, unknown>) => void;
}

function defaultLogger(event: Record<string, unknown>): void {
  process.stderr.write(
    `${JSON.stringify({ level: 'warn', ts: new Date().toISOString(), ...event })}\n`,
  );
}

/** Pool must connect as the migrator role (owner of the tables; sets app.tenant_id per tenant itself). */
export function createRetentionJobStore(
  pool: Pool,
  options?: RetentionJobStoreOptions,
): RetentionJobStore {
  const log = options?.logger ?? defaultLogger;

  return {
    async dueArtifacts(cutoff: Date, limit: number) {
      interface DueRow {
        tenant_id: Uuid;
        artifact_id: Uuid;
        storage_key: string;
        created_at: Date | string;
      }
      const due: DueRow[] = [];
      for (const tenantId of await listRetentionTenants(pool)) {
        // Each tenant contributes its oldest `limit` rows; the merge below
        // keeps the combined answer globally oldest-first.
        const { rows } = await withTenantGuc(pool, tenantId, (client) =>
          client.query<{ id: string; storage_key: string; created_at: Date | string }>(
            `SELECT id, storage_key, created_at FROM public.source_artifacts
             WHERE purged_at IS NULL AND created_at < $1
             ORDER BY created_at ASC, id ASC
             LIMIT $2`,
            [cutoff, limit],
          ),
        );
        for (const row of rows) {
          due.push({
            tenant_id: tenantId,
            artifact_id: row.id,
            storage_key: row.storage_key,
            created_at: row.created_at,
          });
        }
      }
      due.sort((a, b) => {
        const left = new Date(a.created_at).getTime();
        const right = new Date(b.created_at).getTime();
        if (left !== right) return left - right;
        if (a.artifact_id !== b.artifact_id) return a.artifact_id < b.artifact_id ? -1 : 1;
        return a.tenant_id < b.tenant_id ? -1 : a.tenant_id > b.tenant_id ? 1 : 0;
      });
      return due.slice(0, limit).map((row) => ({
        tenant_id: row.tenant_id,
        artifact_id: row.artifact_id,
        storage_key: row.storage_key,
      }));
    },

    async markArtifactPurged(tenantId: Uuid, artifactId: Uuid) {
      await withTenantGuc(pool, tenantId, (client) =>
        client.query(
          `UPDATE public.source_artifacts
           SET purged_at = now()
           WHERE id = $1 AND purged_at IS NULL`,
          [artifactId],
        ),
      );
    },

    async cancelStaleImports(cutoff: Date) {
      let cancelled = 0;
      for (const tenantId of await listRetentionTenants(pool)) {
        cancelled += await withTenantGuc(pool, tenantId, async (client) => {
          const { rows } = await client.query<{ id: string; state: string }>(
            `SELECT id, state FROM public.import_jobs
             WHERE updated_at < $1 AND state <> ALL($2::text[])
             ORDER BY updated_at ASC, id ASC`,
            [cutoff, TERMINAL_IMPORT_STATES],
          );
          let count = 0;
          for (const row of rows) {
            // The state guard keeps a concurrent transition from being
            // overwritten; a lost race simply skips the audit event.
            const { rowCount } = await client.query(
              `UPDATE public.import_jobs
               SET state = 'CANCELLED', job_revision = job_revision + 1, updated_at = now()
               WHERE id = $1 AND state = $2`,
              [row.id, row.state],
            );
            if (rowCount === 0) continue;
            await client.query(
              `INSERT INTO public.audit_events
                 (tenant_id, actor_id, capability, target_type, target_id,
                  request_id, before_hash, after_hash, outcome)
               VALUES ($1, NULL, 'import.transition', 'import_jobs', $2, $3, $4, $5, 'success')`,
              [
                tenantId,
                row.id,
                RETENTION_AUDIT_REQUEST_ID,
                hashJson({ state: row.state }),
                hashJson({ state: 'CANCELLED' }),
              ],
            );
            count += 1;
          }
          return count;
        });
      }
      return cancelled;
    },

    async pruneAudit(cutoff: Date) {
      let pruned = 0;
      for (const tenantId of await listRetentionTenants(pool)) {
        const { rowCount } = await withTenantGuc(pool, tenantId, async (client) => {
          // audit_events stays append-only; migration 0008 lets the owner role
          // delete only inside a transaction that opts in with this flag.
          await client.query(`SELECT set_config('app.audit_retention', 'on', true)`);
          return client.query('DELETE FROM public.audit_events WHERE created_at < $1', [cutoff]);
        });
        pruned += rowCount ?? 0;
      }
      return pruned;
    },

    async purgeDeletedWorkspaces() {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM public.tenants
         WHERE status = 'deleted' AND purge_after <= now()
         ORDER BY purge_after ASC, id ASC`,
      );
      let purged = 0;
      for (const row of rows) {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          // purge_tenant sets the same GUC itself; setting it here keeps every
          // tenant-table statement inside a tenant-scoped transaction.
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [row.id]);
          await client.query('SELECT public.purge_tenant($1)', [row.id]);
          await client.query('COMMIT');
          purged += 1;
        } catch (error) {
          await client.query('ROLLBACK').catch(() => {});
          // Counts and error codes only: never log tenant ids, row values or
          // record data.
          const code =
            error !== null && typeof error === 'object' && 'code' in error
              ? String((error as { code: unknown }).code)
              : error instanceof Error
                ? error.name
                : 'unknown';
          log({ msg: 'retention purge_tenant failed', error_code: code });
        } finally {
          client.release();
        }
      }
      return purged;
    },
  };
}
