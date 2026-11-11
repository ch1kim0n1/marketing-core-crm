import { createHash, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import {
  DomainError,
  type ImportJob,
  type MappingIr,
  type ReconciliationCounts,
  type SourceArtifact,
  type StagingRow,
  type TenantTx,
  type ValidationRunRecord,
} from '@bc/contracts';

import {
  approveImport,
  cancelImport,
  saveMappingRevision,
  startExecution,
  startValidation,
} from './import-actions.ts';
import { errorEnvelope, successEnvelope } from './envelope.ts';
import { runRead, runWrite, tenantContext, type ApiDeps } from './routes.ts';
import {
  parseApproveImport,
  parseChecksumRequest,
  parseCursorQuery,
  parseExecuteImport,
  parseImportCreate,
  parseMappingRevisionCreate,
  parseRevisionPrecondition,
  parseValidateImport,
  uuidParam,
} from './validate.ts';
import type { ApiImportStatus, ApiReconciliation, ApiRejectedRow, ApiValidation } from './types.ts';

// Shape of validateMappingIr from @bc/migration-core (mapping-api contract).
// Injected through ApiDeps so tests can run without the package; main.ts wires
// the real implementation once mig lands it.
export interface MappingValidator {
  validateMappingIr(
    ir: unknown,
  ): { ok: true; ir: MappingIr } | { ok: false; errors: Array<{ path: string; reason: string }> };
}

const UPLOAD_URL_TTL_SEC = 900;

function artifactKey(tenantId: string, artifactId: string): string {
  return `tenant/${tenantId}/imports/${artifactId}/raw`;
}

async function requireJob(deps: ApiDeps, tx: TenantTx, id: string): Promise<ImportJob> {
  const job = await deps.imports.getJob(tx, id);
  if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
  return job;
}

async function loadArtifact(deps: ApiDeps, tx: TenantTx, job: ImportJob): Promise<SourceArtifact> {
  const artifact = await deps.imports.getArtifact(tx, job.artifact_id);
  if (artifact === null) throw new DomainError('NOT_FOUND', 'Import artifact not found');
  return artifact;
}

function toApiValidation(run: ValidationRunRecord): ApiValidation {
  return {
    id: run.id,
    validation_hash: run.validation_sha256,
    status: run.status,
    parsed: run.summary.parsed,
    valid: run.summary.valid,
    quarantined: run.summary.quarantined,
    skipped: run.summary.skipped,
    unresolved_relations: run.summary.unresolved_relations,
    warnings: run.summary.warnings,
    errors: run.summary.errors as unknown as Record<string, unknown>[],
    warning_counts: run.summary.warning_counts,
    unmapped_columns: run.summary.unmapped_columns,
  };
}

function toApiReconciliation(importId: string, counts: ReconciliationCounts): ApiReconciliation {
  return {
    import_id: importId,
    parsed: counts.parsed,
    imported: counts.imported,
    quarantined: counts.quarantined,
    explicitly_skipped: counts.explicitly_skipped,
    relations_created: counts.relations_created,
    unresolved_relations: counts.unresolved_relations,
    complete:
      counts.undisposed === 0 &&
      counts.parsed === counts.imported + counts.quarantined + counts.explicitly_skipped,
  };
}

function toApiRejectedRow(row: StagingRow): ApiRejectedRow {
  const first = row.errors[0];
  return {
    table_key: row.table_key,
    row_number: row.row_number,
    error_code: first?.error_code ?? 'UNKNOWN',
    remediation: first?.remediation ?? 'Review the row and fix the source data',
    source_row_key: row.source_row_key,
  };
}

function importWarnings(job: ImportJob, latestRun: ValidationRunRecord | null): string[] {
  if (latestRun !== null) return latestRun.summary.warnings;
  const profileWarnings = job.metadata.profile?.warnings;
  return Array.isArray(profileWarnings)
    ? profileWarnings.filter((item): item is string => typeof item === 'string')
    : [];
}

async function importStatus(deps: ApiDeps, tx: TenantTx, job: ImportJob): Promise<ApiImportStatus> {
  const artifact = await deps.imports.getArtifact(tx, job.artifact_id);
  const counts = await deps.imports.reconcile(tx, job.id);
  const latestRun = await deps.imports.getLatestValidationRun(tx, job.id);
  return {
    id: job.id,
    artifact_id: job.artifact_id,
    state: job.state,
    job_revision: job.job_revision,
    current_mapping_revision: job.current_mapping_revision,
    stage_progress: job.metadata.stage_progress ?? 0,
    counts: {
      parsed: counts.parsed,
      imported: counts.imported,
      quarantined: counts.quarantined,
      explicitly_skipped: counts.explicitly_skipped,
      relations_created: counts.relations_created,
      unresolved_relations: counts.unresolved_relations,
      undisposed: counts.undisposed,
    },
    ...(latestRun !== null && latestRun.summary.errors.length > 0
      ? { errors: latestRun.summary.errors as unknown as Record<string, unknown>[] }
      : {}),
    ...(artifact !== null ? { filename: artifact.metadata.filename } : {}),
    warnings: importWarnings(job, latestRun),
    prior_import_id: job.metadata.prior_import_id ?? null,
    created_at: job.created_at,
    updated_at: job.updated_at,
  };
}

export function registerImportRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.post('/imports', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseImportCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createImport',
      'import:create',
      'import',
      async (tx, writeCtx) => {
        if (input.size_bytes > deps.importMaxBytes) {
          return {
            status: 413,
            body: errorEnvelope(
              'UPLOAD_TOO_LARGE',
              'File is larger than the maximum upload size',
              writeCtx.requestId,
            ),
          };
        }
        const artifactId = randomUUID();
        await deps.imports.createArtifact(tx, {
          id: artifactId,
          sha256: input.sha256,
          uploaded_by: writeCtx.principalId,
          filename: input.filename,
          size_bytes: input.size_bytes,
        });
        const job = await deps.imports.createJob(tx, {
          artifact_id: artifactId,
          created_by: writeCtx.principalId,
          metadata: { correlation_id: writeCtx.requestId },
        });
        await deps.imports.transition(tx, job.id, {
          from: 'CREATED',
          to: 'UPLOADING',
          expectedRevision: job.job_revision,
          actor: writeCtx.principalId,
        });
        const key = artifactKey(writeCtx.tenantId, artifactId);
        const upload = await deps.artifacts.createUploadUrl(key, UPLOAD_URL_TTL_SEC);
        return {
          status: 200,
          body: successEnvelope(
            {
              import_id: job.id,
              upload_url: upload.url,
              expires_at: upload.expires_at,
            },
            writeCtx.requestId,
          ),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/imports/:id', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const status = await runRead(deps, ctx, 'object:read', 'import', async (tx) => {
      const job = await requireJob(deps, tx, id);
      return importStatus(deps, tx, job);
    });
    return reply.send(successEnvelope(status, ctx.requestId));
  });

  app.post('/imports/:id/complete-upload', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseChecksumRequest(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'completeUpload',
      'import:create',
      'import',
      async (tx, writeCtx) => {
        const job = await requireJob(deps, tx, id);
        if (job.state !== 'UPLOADING') {
          throw new DomainError(
            'INVALID_IMPORT_STATE',
            `Import cannot run this step in state ${job.state}`,
            [{ path: 'state', reason: 'expected one of UPLOADING' }],
          );
        }
        const artifact = await loadArtifact(deps, tx, job);
        const head = await deps.artifacts.head(artifact.storage_key);
        if (head === null) {
          throw new DomainError('VALIDATION_ERROR', 'Uploaded file was not found', [
            { path: 'sha256', reason: 'missing_object' },
          ]);
        }
        if (head.size !== artifact.metadata.size_bytes) {
          throw new DomainError('VALIDATION_ERROR', 'Uploaded file size does not match', [
            { path: 'size_bytes', reason: 'mismatch' },
          ]);
        }
        const hash = createHash('sha256');
        for await (const chunk of deps.artifacts.read(artifact.storage_key)) {
          hash.update(chunk);
        }
        const computed = hash.digest('hex');
        if (computed !== artifact.sha256 || computed !== input.sha256) {
          throw new DomainError('VALIDATION_ERROR', 'Uploaded file checksum does not match', [
            { path: 'sha256', reason: 'mismatch' },
          ]);
        }
        const updated = await deps.imports.transition(tx, id, {
          from: 'UPLOADING',
          to: 'UPLOADED',
          expectedRevision: job.job_revision,
          actor: writeCtx.principalId,
        });
        await deps.importQueue.enqueue(tx, {
          import_id: id,
          task: 'profile',
          principal_id: writeCtx.principalId,
          correlation_id: job.metadata.correlation_id ?? writeCtx.requestId,
        });
        return {
          status: 200,
          body: successEnvelope(
            { job_id: updated.id, state: updated.state, job_revision: updated.job_revision },
            writeCtx.requestId,
          ),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/imports/:id/profile', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const profile = await runRead(deps, ctx, 'object:read', 'import', async (tx) => {
      const job = await requireJob(deps, tx, id);
      const stored = job.metadata.profile;
      if (stored === undefined) {
        throw new DomainError('NOT_FOUND', 'Import profile is not available yet');
      }
      return stored;
    });
    return reply.send(successEnvelope(profile, ctx.requestId));
  });

  app.post('/imports/:id/mapping', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseMappingRevisionCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createMappingRevision',
      'import:create',
      'import',
      async (tx, writeCtx) => {
        const revision = await saveMappingRevision(deps, tx, writeCtx, id, {
          mapping_ir: input.mapping_ir,
          expected_revision: input.expected_revision,
        });
        return {
          status: 200,
          body: successEnvelope(revision, writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/imports/:id/validate', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseValidateImport(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'validateImport',
      'import:create',
      'import',
      async (tx, writeCtx) => {
        const body = await startValidation(deps, tx, writeCtx, id, {
          expected_revision: input.expected_revision,
          ...(input.acknowledge_warnings !== undefined
            ? { acknowledge_warnings: input.acknowledge_warnings }
            : {}),
        });
        return {
          status: 200,
          body: successEnvelope(body, writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/imports/:id/validation', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const run = await runRead(deps, ctx, 'object:read', 'import', async (tx) => {
      await requireJob(deps, tx, id);
      const latest = await deps.imports.getLatestValidationRun(tx, id);
      if (latest === null)
        throw new DomainError('NOT_FOUND', 'Import validation is not available yet');
      return latest;
    });
    return reply.send(successEnvelope(toApiValidation(run), ctx.requestId));
  });

  app.post('/imports/:id/approve', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseApproveImport(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'approveImport',
      'import:approve',
      'import',
      async (tx, writeCtx) => {
        const approval = await approveImport(deps, tx, writeCtx, id, {
          mapping_hash: input.mapping_hash,
          validation_hash: input.validation_hash,
        });
        return {
          status: 200,
          body: successEnvelope(approval, writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/imports/:id/execute', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseExecuteImport(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'executeImport',
      'import:execute',
      'import',
      async (tx, writeCtx) => {
        const body = await startExecution(deps, tx, writeCtx, id, {
          approval_token: input.approval_token,
        });
        return {
          status: 200,
          body: successEnvelope(body, writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/imports/:id/cancel', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseRevisionPrecondition(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'cancelImport',
      'import:create',
      'import',
      async (tx, writeCtx) => {
        const body = await cancelImport(deps, tx, writeCtx, id, {
          expected_revision: input.expected_revision,
        });
        return {
          status: 200,
          body: successEnvelope(body, writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/imports/:id/reconciliation', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const reconciliation = await runRead(deps, ctx, 'object:read', 'import', async (tx) => {
      await requireJob(deps, tx, id);
      const counts = await deps.imports.reconcile(tx, id);
      return toApiReconciliation(id, counts);
    });
    return reply.send(successEnvelope(reconciliation, ctx.requestId));
  });

  app.get('/imports/:id/rejected-rows', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const query = typeof request.query === 'object' && request.query !== null ? request.query : {};
    const cursor = parseCursorQuery((query as Record<string, unknown>).cursor);
    const page = await runRead(deps, ctx, 'object:read', 'import', async (tx) => {
      await requireJob(deps, tx, id);
      return deps.imports.listRejectedRows(tx, id, { cursor });
    });
    return reply.send(
      successEnvelope(page.items.map(toApiRejectedRow), ctx.requestId, page.nextCursor),
    );
  });
}
