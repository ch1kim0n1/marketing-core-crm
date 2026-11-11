import type { ArtifactStore, RetentionJobStore } from '@bc/contracts';

// Retention job (M11a contract section 5). One run, in order: cancel stale
// imports, delete and mark due artifacts in batches of 100, prune old audit
// events, purge deleted workspaces past their purge date. An error in one
// step is logged and does not stop the others. Counts only are ever logged.

export interface RetentionDeps {
  jobs: RetentionJobStore;
  store: ArtifactStore;
  uploadDays: number;
  auditDays: number;
  logger?: (event: Record<string, unknown>) => void;
}

export interface RetentionRunDeps extends RetentionDeps {
  intervalMs: number;
}

export interface RetentionSummary {
  imports_cancelled: number;
  artifacts_purged: number;
  artifacts_failed: number;
  audit_pruned: number;
  workspaces_purged: number;
  step_errors: string[];
}

const ARTIFACT_BATCH = 100;

function defaultLogger(event: Record<string, unknown>): void {
  process.stdout.write(
    `${JSON.stringify({ level: 'info', ts: new Date().toISOString(), ...event })}\n`,
  );
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

export async function runRetentionOnce(deps: RetentionDeps): Promise<RetentionSummary> {
  const log = deps.logger ?? defaultLogger;
  const summary: RetentionSummary = {
    imports_cancelled: 0,
    artifacts_purged: 0,
    artifacts_failed: 0,
    audit_pruned: 0,
    workspaces_purged: 0,
    step_errors: [],
  };
  const uploadCutoff = daysAgo(deps.uploadDays);
  const auditCutoff = daysAgo(deps.auditDays);

  const step = async (name: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (error) {
      summary.step_errors.push(name);
      log({
        level: 'warn',
        msg: 'retention step failed',
        step: name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  await step('cancel_stale_imports', async () => {
    summary.imports_cancelled = await deps.jobs.cancelStaleImports(uploadCutoff);
  });

  await step('purge_artifacts', async () => {
    // dueArtifacts returns the oldest unpurged rows first, so a row that
    // fails stays at the head of the next batch. Stop when a whole batch was
    // already attempted to avoid looping on permanent failures.
    const attempted = new Set<string>();
    for (;;) {
      const batch = await deps.jobs.dueArtifacts(uploadCutoff, ARTIFACT_BATCH);
      if (batch.length === 0) break;
      if (batch.every((row) => attempted.has(row.artifact_id))) break;
      for (const row of batch) {
        if (attempted.has(row.artifact_id)) continue;
        attempted.add(row.artifact_id);
        try {
          await deps.store.delete?.(row.storage_key);
          await deps.jobs.markArtifactPurged(row.tenant_id, row.artifact_id);
          summary.artifacts_purged += 1;
        } catch {
          summary.artifacts_failed += 1;
        }
      }
      if (batch.length < ARTIFACT_BATCH) break;
    }
  });

  await step('prune_audit', async () => {
    summary.audit_pruned = await deps.jobs.pruneAudit(auditCutoff);
  });

  await step('purge_workspaces', async () => {
    summary.workspaces_purged = await deps.jobs.purgeDeletedWorkspaces();
  });

  log({ msg: 'retention run complete', ...summary });
  return summary;
}

// The first run waits one full interval so it never races worker startup.
export function startRetention(deps: RetentionRunDeps): { stop(): void } {
  const timer = setInterval(() => {
    void runRetentionOnce(deps).catch((error: unknown) => {
      (deps.logger ?? defaultLogger)({
        level: 'error',
        msg: 'retention run crashed',
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }, deps.intervalMs);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
