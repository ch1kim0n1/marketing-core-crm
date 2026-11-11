import { createHash, randomBytes } from 'node:crypto';

import {
  DomainError,
  type ImportJob,
  type ImportState,
  type MappingIr,
  type TenantTx,
} from '@bc/contracts';

import { stableStringify } from './idempotency.ts';
import type { ApiDeps } from './routes.ts';
import type { ApiImportApproval, ApiImportExecution, ApiMappingRevision } from './types.ts';

// M11d refactor (contract v16 section 3): the bodies of the import step routes
// live here as plain functions so the setup orchestrator drives the exact same
// pipeline a person uses. Route handlers in imports.ts and recovery.ts wrap
// these in runWrite for capability checks and idempotency; the orchestrator
// calls them inside its own tenant transaction. Behavior is unchanged.

const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAPPING_SOURCE_STATES: readonly ImportState[] = [
  'MAPPING_PROPOSED',
  'REVIEW_REQUIRED',
  'VALIDATED',
  'AWAITING_APPROVAL',
];
export const VALIDATE_SOURCE_STATES: readonly ImportState[] = [
  'REVIEW_REQUIRED',
  'VALIDATED',
  'AWAITING_APPROVAL',
];

/** Who is driving the import: a signed-in person, an API key creator, or the setup queue principal. */
export interface ImportActor {
  readonly principalId: string;
  readonly requestId: string;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function irSha256(ir: MappingIr): string {
  return sha256Hex(stableStringify(ir));
}

async function requireJob(deps: ApiDeps, tx: TenantTx, id: string): Promise<ImportJob> {
  const job = await deps.imports.getJob(tx, id);
  if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
  return job;
}

function requireState(job: ImportJob, allowed: readonly ImportState[]): void {
  if (!allowed.includes(job.state)) {
    throw new DomainError(
      'INVALID_IMPORT_STATE',
      `Import cannot run this step in state ${job.state}`,
      [{ path: 'state', reason: `expected one of ${allowed.join(', ')}` }],
    );
  }
}

function requireRevision(job: ImportJob, expectedRevision: number): void {
  if (job.job_revision !== expectedRevision) {
    throw new DomainError('VERSION_CONFLICT', 'Import job revision does not match', [
      { path: 'expected_revision', reason: 'stale' },
    ]);
  }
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

// POST /imports/:id/mapping body.
export async function saveMappingRevision(
  deps: ApiDeps,
  tx: TenantTx,
  actor: ImportActor,
  importId: string,
  input: { mapping_ir: unknown; expected_revision: number },
): Promise<ApiMappingRevision> {
  const job = await requireJob(deps, tx, importId);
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
  const record = await deps.imports.addMappingRevision(tx, importId, {
    ir: validated.ir,
    ir_sha256: irSha256(validated.ir),
    created_by: actor.principalId,
  });
  await deps.imports.transition(tx, importId, {
    from: job.state,
    to: 'REVIEW_REQUIRED',
    expectedRevision: input.expected_revision,
    actor: actor.principalId,
  });
  return toApiMappingRevision(record);
}

// POST /imports/:id/validate body.
export async function startValidation(
  deps: ApiDeps,
  tx: TenantTx,
  actor: ImportActor,
  importId: string,
  input: { expected_revision: number; acknowledge_warnings?: string[] },
): Promise<ApiImportExecution> {
  const job = await requireJob(deps, tx, importId);
  requireRevision(job, input.expected_revision);
  requireState(job, VALIDATE_SOURCE_STATES);
  const updated = await deps.imports.transition(tx, importId, {
    from: job.state,
    to: 'VALIDATING',
    expectedRevision: input.expected_revision,
    actor: actor.principalId,
    ...(input.acknowledge_warnings !== undefined
      ? { metadataPatch: { acknowledged_warnings: input.acknowledge_warnings } }
      : {}),
  });
  await deps.importQueue.enqueue(tx, {
    import_id: importId,
    task: 'validate',
    principal_id: actor.principalId,
    correlation_id: job.metadata.correlation_id ?? actor.requestId,
  });
  return executionBody(updated);
}

// POST /imports/:id/approve body. Returns the one-time approval token.
export async function approveImport(
  deps: ApiDeps,
  tx: TenantTx,
  actor: ImportActor,
  importId: string,
  input: { mapping_hash: string; validation_hash: string },
): Promise<ApiImportApproval> {
  const job = await requireJob(deps, tx, importId);
  requireState(job, ['AWAITING_APPROVAL']);
  const mapping = await deps.imports.getCurrentMapping(tx, importId);
  if (mapping === null || mapping.ir_sha256 !== input.mapping_hash) {
    throw new DomainError('VERSION_CONFLICT', 'Mapping hash does not match the current mapping', [
      { path: 'mapping_hash', reason: 'stale' },
    ]);
  }
  const latestRun = await deps.imports.getLatestValidationRun(tx, importId);
  if (latestRun === null || latestRun.validation_sha256 !== input.validation_hash) {
    throw new DomainError(
      'VERSION_CONFLICT',
      'Validation hash does not match the latest validation',
      [{ path: 'validation_hash', reason: 'stale' }],
    );
  }
  if (latestRun.status === 'FAILED') {
    throw new DomainError(
      'INVALID_IMPORT_STATE',
      'Import validation failed and cannot be approved',
    );
  }
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS).toISOString();
  const approval = await deps.imports.createApproval(tx, {
    import_id: importId,
    compiled_plan_id: latestRun.compiled_plan_id,
    validation_run_id: latestRun.id,
    approved_by: actor.principalId,
    mapping_sha256: input.mapping_hash,
    validation_sha256: input.validation_hash,
    expires_at: expiresAt,
    token_sha256: sha256Hex(token),
  });
  await deps.imports.transition(tx, importId, {
    from: 'AWAITING_APPROVAL',
    to: 'APPROVED',
    expectedRevision: job.job_revision,
    actor: actor.principalId,
  });
  return {
    id: approval.id,
    expires_at: approval.expires_at,
    approval_token: token,
  };
}

// POST /imports/:id/execute body.
export async function startExecution(
  deps: ApiDeps,
  tx: TenantTx,
  actor: ImportActor,
  importId: string,
  input: { approval_token: string },
): Promise<ApiImportExecution> {
  const job = await requireJob(deps, tx, importId);
  requireState(job, ['APPROVED']);
  const tokenHash = sha256Hex(input.approval_token);
  const approval = await deps.imports.findUsableApproval(tx, importId, tokenHash);
  if (approval === null) {
    throw new DomainError(
      'VERSION_CONFLICT',
      'Approval token is unknown, expired or already used',
      [{ path: 'approval_token', reason: 'unusable' }],
    );
  }
  const mapping = await deps.imports.getCurrentMapping(tx, importId);
  const latestRun = await deps.imports.getLatestValidationRun(tx, importId);
  if (
    mapping === null ||
    latestRun === null ||
    approval.mapping_sha256 !== mapping.ir_sha256 ||
    approval.validation_sha256 !== latestRun.validation_sha256
  ) {
    throw new DomainError(
      'VERSION_CONFLICT',
      'Approval no longer matches the current mapping or validation',
      [{ path: 'approval_token', reason: 'stale' }],
    );
  }
  const updated = await deps.imports.transition(tx, importId, {
    from: 'APPROVED',
    to: 'IMPORTING',
    expectedRevision: job.job_revision,
    actor: actor.principalId,
  });
  await deps.imports.consumeApproval(tx, approval.id);
  await deps.importQueue.enqueue(tx, {
    import_id: importId,
    task: 'execute',
    principal_id: actor.principalId,
    correlation_id: job.metadata.correlation_id ?? actor.requestId,
  });
  return executionBody(updated);
}

// POST /imports/:id/cancel body. Used by the cancel route and setup undo.
export async function cancelImport(
  deps: ApiDeps,
  tx: TenantTx,
  actor: ImportActor,
  importId: string,
  input: { expected_revision: number },
): Promise<ApiImportExecution> {
  const job = await requireJob(deps, tx, importId);
  requireRevision(job, input.expected_revision);
  const target: ImportState =
    job.state === 'IMPORTING' || job.state === 'RECONCILING' ? 'CANCEL_REQUESTED' : 'CANCELLED';
  const updated = await deps.imports.transition(tx, importId, {
    from: job.state,
    to: target,
    expectedRevision: input.expected_revision,
    actor: actor.principalId,
  });
  if (target === 'CANCEL_REQUESTED') {
    await deps.importQueue.enqueue(tx, {
      import_id: importId,
      task: 'cancel',
      principal_id: actor.principalId,
      correlation_id: job.metadata.correlation_id ?? actor.requestId,
    });
  }
  return executionBody(updated);
}

// POST /imports/:id/rollback. The recovery repository owns the reversal; the
// route layer decides who may call it.
export async function rollbackImport(
  deps: ApiDeps,
  tx: TenantTx,
  actor: ImportActor,
  importId: string,
): Promise<unknown> {
  void actor;
  if (deps.recovery === undefined) {
    throw new DomainError('NOT_CONFIGURED', 'Recovery is unavailable');
  }
  return deps.recovery.rollbackImport(tx, importId);
}
