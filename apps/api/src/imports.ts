import { createHash, randomBytes, randomUUID } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import {
  DomainError,
  type ImportJob,
  type ImportState,
  type MappingIr,
  type ReconciliationCounts,
  type SourceArtifact,
  type StagingRow,
  type TenantTx,
  type ValidationRunRecord,
} from '@bc/contracts';

import { errorEnvelope, successEnvelope } from './envelope.ts';
import { stableStringify } from './idempotency.ts';
import {
  runRead,
  runWrite,
  tenantContext,
  type ApiDeps,
} from './routes.ts';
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
import type {
  ApiImportApproval,
  ApiImportExecution,
  ApiImportStatus,
  ApiMappingRevision,
  ApiReconciliation,
  ApiRejectedRow,
  ApiValidation,
} from './types.ts';

// Shape of validateMappingIr from @bc/migration-core (mapping-api contract).
// Injected through ApiDeps so tests can run without the package; main.ts wires
// the real implementation once mig lands it.
export interface MappingValidator {
  validateMappingIr(
    ir: unknown,
  ): { ok: true; ir: MappingIr } | { ok: false; errors: Array<{ path: string; reason: string }> };
}

const UPLOAD_URL_TTL_SEC = 900;
const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const MAPPING_SOURCE_STATES: readonly ImportState[] = [
  'MAPPING_PROPOSED',
  'REVIEW_REQUIRED',
  'VALIDATED',
  'AWAITING_APPROVAL',
];
const VALIDATE_SOURCE_STATES: readonly ImportState[] = [
  'REVIEW_REQUIRED',
  'VALIDATED',
  'AWAITING_APPROVAL',
];

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function irSha256(ir: MappingIr): string {
  return sha256Hex(stableStringify(ir));
}

function artifactKey(tenantId: string, artifactId: string): string {
  return `tenant/${tenantId}/imports/${artifactId}/raw`;
}

async function requireJob(
  deps: ApiDeps,
  tx: TenantTx,
  id: string,
): Promise<ImportJob> {
  const job = await deps.imports.getJob(tx, id);
  if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
  return job;
}

function requireState(job: ImportJob, allowed: readonly ImportState[]): void {
  if (!allowed.includes(job.state)) {
    throw new DomainError('INVALID_IMPORT_STATE', `Import cannot run this step in state ${job.state}`, [
      { path: 'state', reason: `expected one of ${allowed.join(', ')}` },
    ]);
  }
}

function requireRevision(job: ImportJob, expectedRevision: number): void {
  if (job.job_revision !== expectedRevision) {
    throw new DomainError('VERSION_CONFLICT', 'Import job revision does not match', [
      { path: 'expected_revision', reason: 'stale' },
    ]);
  }
}

async function loadArtifact(
  deps: ApiDeps,
  tx: TenantTx,
  job: ImportJob,
): Promise<SourceArtifact> {
  const artifact = await deps.imports.getArtifact(tx, job.artifact_id);
  if (artifact === null) throw new DomainError('NOT_FOUND', 'Import artifact not found');
  return artifact;
}

function executionBody(job: ImportJob): ApiImportExecution {
  return { job_id: job.id, state: job.state, job_revision: job.job_revision };
}

function toApiMappingRevision(record: {
  id: string;
  revision: number;
  ir_json: MappingIr;
  ir_sha256: string;
  created_at: string;
}): ApiMappingRevision {
  return {
    id: record.id,
    revision: record.revision,
    mapping_ir: record.ir_json as unknown as Record<string, unknown>,
    mapping_hash: record.ir_sha256,
    created_at: record.created_at,
  };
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
    complete: counts.undisposed === 0 && counts.parsed === counts.imported + counts.quarantined + counts.explicitly_skipped,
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

function importWarnings(
  job: ImportJob,
  latestRun: ValidationRunRecord | null,
): string[] {
  if (latestRun !== null) return latestRun.summary.warnings;
  const profileWarnings = job.metadata.profile?.warnings;
  return Array.isArray(profileWarnings)
    ? profileWarnings.filter((item): item is string => typeof item === 'string')
    : [];
}

async function importStatus(
  deps: ApiDeps,
  tx: TenantTx,
  job: ImportJob,
): Promise<ApiImportStatus> {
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
        requireState(job, ['UPLOADING']);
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
          body: successEnvelope(executionBody(updated), writeCtx.requestId),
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
        const job = await requireJob(deps, tx, id);
        requireRevision(job, input.expected_revision);
        requireState(job, MAPPING_SOURCE_STATES);
        const validated = deps.mapping.validateMappingIr(input.mapping_ir);
        if (!validated.ok) {
          throw new DomainError('VALIDATION_ERROR', 'Mapping IR is invalid', validated.errors);
        }
        if (validated.ir.source.artifact_id !== job.artifact_id) {
          throw new DomainError('VALIDATION_ERROR', 'Mapping IR does not match the import artifact', [
            { path: 'mapping_ir.source.artifact_id', reason: 'mismatch' },
          ]);
        }
        const record = await deps.imports.addMappingRevision(tx, id, {
          ir: validated.ir,
          ir_sha256: irSha256(validated.ir),
          created_by: writeCtx.principalId,
        });
        await deps.imports.transition(tx, id, {
          from: job.state,
          to: 'REVIEW_REQUIRED',
          expectedRevision: input.expected_revision,
          actor: writeCtx.principalId,
        });
        return {
          status: 200,
          body: successEnvelope(toApiMappingRevision(record), writeCtx.requestId),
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
        const job = await requireJob(deps, tx, id);
        requireRevision(job, input.expected_revision);
        requireState(job, VALIDATE_SOURCE_STATES);
        const updated = await deps.imports.transition(tx, id, {
          from: job.state,
          to: 'VALIDATING',
          expectedRevision: input.expected_revision,
          actor: writeCtx.principalId,
          ...(input.acknowledge_warnings !== undefined
            ? { metadataPatch: { acknowledged_warnings: input.acknowledge_warnings } }
            : {}),
        });
        await deps.importQueue.enqueue(tx, {
          import_id: id,
          task: 'validate',
          principal_id: writeCtx.principalId,
          correlation_id: job.metadata.correlation_id ?? writeCtx.requestId,
        });
        return {
          status: 200,
          body: successEnvelope(executionBody(updated), writeCtx.requestId),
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
      if (latest === null) throw new DomainError('NOT_FOUND', 'Import validation is not available yet');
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
        const job = await requireJob(deps, tx, id);
        requireState(job, ['AWAITING_APPROVAL']);
        const mapping = await deps.imports.getCurrentMapping(tx, id);
        if (mapping === null || mapping.ir_sha256 !== input.mapping_hash) {
          throw new DomainError('VERSION_CONFLICT', 'Mapping hash does not match the current mapping', [
            { path: 'mapping_hash', reason: 'stale' },
          ]);
        }
        const latestRun = await deps.imports.getLatestValidationRun(tx, id);
        if (latestRun === null || latestRun.validation_sha256 !== input.validation_hash) {
          throw new DomainError('VERSION_CONFLICT', 'Validation hash does not match the latest validation', [
            { path: 'validation_hash', reason: 'stale' },
          ]);
        }
        if (latestRun.status === 'FAILED') {
          throw new DomainError('INVALID_IMPORT_STATE', 'Import validation failed and cannot be approved');
        }
        const token = randomBytes(32).toString('base64url');
        const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
        const approval = await deps.imports.createApproval(tx, {
          import_id: id,
          compiled_plan_id: latestRun.compiled_plan_id,
          validation_run_id: latestRun.id,
          approved_by: writeCtx.principalId,
          mapping_sha256: input.mapping_hash,
          validation_sha256: input.validation_hash,
          expires_at: expiresAt,
          token_sha256: sha256Hex(token),
        });
        await deps.imports.transition(tx, id, {
          from: 'AWAITING_APPROVAL',
          to: 'APPROVED',
          expectedRevision: job.job_revision,
          actor: writeCtx.principalId,
        });
        const body: ApiImportApproval = {
          id: approval.id,
          expires_at: approval.expires_at,
          approval_token: token,
        };
        return {
          status: 200,
          body: successEnvelope(body, writeCtx.requestId),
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
        const job = await requireJob(deps, tx, id);
        requireState(job, ['APPROVED']);
        const tokenHash = sha256Hex(input.approval_token);
        const approval = await deps.imports.findUsableApproval(tx, id, tokenHash);
        if (approval === null) {
          throw new DomainError('VERSION_CONFLICT', 'Approval token is unknown, expired or already used', [
            { path: 'approval_token', reason: 'unusable' },
          ]);
        }
        const mapping = await deps.imports.getCurrentMapping(tx, id);
        const latestRun = await deps.imports.getLatestValidationRun(tx, id);
        if (
          mapping === null ||
          latestRun === null ||
          approval.mapping_sha256 !== mapping.ir_sha256 ||
          approval.validation_sha256 !== latestRun.validation_sha256
        ) {
          throw new DomainError('VERSION_CONFLICT', 'Approval no longer matches the current mapping or validation', [
            { path: 'approval_token', reason: 'stale' },
          ]);
        }
        const updated = await deps.imports.transition(tx, id, {
          from: 'APPROVED',
          to: 'IMPORTING',
          expectedRevision: job.job_revision,
          actor: writeCtx.principalId,
        });
        await deps.imports.consumeApproval(tx, approval.id);
        await deps.importQueue.enqueue(tx, {
          import_id: id,
          task: 'execute',
          principal_id: writeCtx.principalId,
          correlation_id: job.metadata.correlation_id ?? writeCtx.requestId,
        });
        return {
          status: 200,
          body: successEnvelope(executionBody(updated), writeCtx.requestId),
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
        const job = await requireJob(deps, tx, id);
        requireRevision(job, input.expected_revision);
        const target: ImportState =
          job.state === 'IMPORTING' || job.state === 'RECONCILING' ? 'CANCEL_REQUESTED' : 'CANCELLED';
        const updated = await deps.imports.transition(tx, id, {
          from: job.state,
          to: target,
          expectedRevision: input.expected_revision,
          actor: writeCtx.principalId,
        });
        if (target === 'CANCEL_REQUESTED') {
          await deps.importQueue.enqueue(tx, {
            import_id: id,
            task: 'cancel',
            principal_id: writeCtx.principalId,
            correlation_id: job.metadata.correlation_id ?? writeCtx.requestId,
          });
        }
        return {
          status: 200,
          body: successEnvelope(executionBody(updated), writeCtx.requestId),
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
