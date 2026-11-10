import type { PoolClient } from 'pg';

import { DomainError } from '@bc/contracts';
import type {
  ApprovalRecord,
  CompiledPlan,
  CompiledPlanRecord,
  ImportJob,
  ImportJobMetadata,
  ImportRepository,
  ImportState,
  MappingIr,
  MappingRevisionRecord,
  ReconciliationCounts,
  RelationIntent,
  RowError,
  SourceArtifact,
  StagingRow,
  ValidationRunRecord,
  ValidationSummary,
} from '@bc/contracts';
import { IMPORT_TRANSITIONS } from '@bc/contracts';

import { appendAudit, asScopedTx } from '../tx.ts';

// ---------------------------------------------------------------- row mapping

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNumber(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

interface ArtifactRow {
  id: string;
  sha256: string;
  storage_key: string;
  uploaded_by: string;
  metadata: { filename?: string; size_bytes?: number } | null;
  created_at: Date | string;
}

function toArtifact(row: ArtifactRow): SourceArtifact {
  return {
    id: row.id,
    sha256: row.sha256,
    storage_key: row.storage_key,
    uploaded_by: row.uploaded_by,
    metadata: {
      filename: row.metadata?.filename ?? '',
      size_bytes: row.metadata?.size_bytes ?? 0,
    },
    created_at: toIso(row.created_at),
  };
}

interface JobRow {
  id: string;
  artifact_id: string;
  state: ImportState;
  job_revision: number;
  current_mapping_revision: number;
  created_by: string;
  metadata: ImportJobMetadata | null;
  created_at: Date | string;
  updated_at: Date | string;
}

const JOB_COLUMNS =
  'id, artifact_id, state, job_revision, current_mapping_revision, created_by, metadata, created_at, updated_at';

function toJob(row: JobRow): ImportJob {
  return {
    id: row.id,
    artifact_id: row.artifact_id,
    state: row.state,
    job_revision: row.job_revision,
    current_mapping_revision: row.current_mapping_revision,
    created_by: row.created_by,
    metadata: row.metadata ?? {},
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
  };
}

interface MappingRow {
  id: string;
  import_id: string;
  revision: number;
  ir_json: MappingIr;
  ir_sha256: string;
  created_by: string;
  created_at: Date | string;
}

function toMapping(row: MappingRow): MappingRevisionRecord {
  return {
    id: row.id,
    import_id: row.import_id,
    revision: row.revision,
    ir_json: row.ir_json,
    ir_sha256: row.ir_sha256,
    created_by: row.created_by,
    created_at: toIso(row.created_at),
  };
}

interface CompiledPlanRow {
  id: string;
  import_id: string;
  mapping_revision_id: string;
  compiler_version: string;
  compiled_sha256: string;
  artifact_sha256: string;
  target_type_id: string;
  compiled_json: CompiledPlan;
  created_at: Date | string;
}

function toCompiledPlan(row: CompiledPlanRow): CompiledPlanRecord {
  return {
    id: row.id,
    import_id: row.import_id,
    mapping_revision_id: row.mapping_revision_id,
    compiler_version: row.compiler_version,
    compiled_sha256: row.compiled_sha256,
    artifact_sha256: row.artifact_sha256,
    target_type_id: row.target_type_id,
    compiled_json: row.compiled_json,
    created_at: toIso(row.created_at),
  };
}

interface ValidationRunRow {
  id: string;
  import_id: string;
  compiled_plan_id: string;
  validation_sha256: string;
  status: ValidationRunRecord['status'];
  summary: ValidationSummary;
  created_at: Date | string;
}

function toValidationRun(row: ValidationRunRow): ValidationRunRecord {
  return {
    id: row.id,
    import_id: row.import_id,
    compiled_plan_id: row.compiled_plan_id,
    validation_sha256: row.validation_sha256,
    status: row.status,
    summary: row.summary,
    created_at: toIso(row.created_at),
  };
}

interface ApprovalRow {
  id: string;
  import_id: string;
  compiled_plan_id: string;
  validation_run_id: string;
  approved_by: string;
  mapping_sha256: string;
  validation_sha256: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
}

function toApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    import_id: row.import_id,
    compiled_plan_id: row.compiled_plan_id,
    validation_run_id: row.validation_run_id,
    approved_by: row.approved_by,
    mapping_sha256: row.mapping_sha256,
    validation_sha256: row.validation_sha256,
    expires_at: toIso(row.expires_at),
    consumed_at: row.consumed_at === null ? null : toIso(row.consumed_at),
  };
}

const APPROVAL_COLUMNS =
  'id, import_id, compiled_plan_id, validation_run_id, approved_by, mapping_sha256, validation_sha256, expires_at, consumed_at';

interface StagingRowRow {
  id: string;
  table_key: string;
  row_number: string | number;
  source_row_key: string;
  payload: Record<string, unknown>;
  validation_status: StagingRow['status'];
  errors: RowError[];
}

function toStagingRow(row: StagingRowRow): StagingRow {
  return {
    id: row.id,
    table_key: row.table_key,
    row_number: toNumber(row.row_number),
    source_row_key: row.source_row_key,
    payload: row.payload,
    status: row.validation_status,
    errors: row.errors,
  };
}

const STAGING_COLUMNS =
  'id, table_key, row_number, source_row_key, payload, validation_status, errors';

interface IntentRow {
  id: string;
  staging_row_id: string;
  relation_type_key: string;
  target_type_key: string;
  lookup_field: string;
  lookup_value: string;
  on_missing: 'quarantine' | 'reject';
  status: RelationIntent['status'];
  relation_id: string | null;
  error_code: string | null;
}

function toIntent(row: IntentRow): RelationIntent {
  return {
    id: row.id,
    staging_row_id: row.staging_row_id,
    relation_type_key: row.relation_type_key,
    target_type_key: row.target_type_key,
    lookup_field: row.lookup_field,
    lookup_value: row.lookup_value,
    on_missing: row.on_missing,
    status: row.status,
    relation_id: row.relation_id,
    error_code: row.error_code,
  };
}

// ---------------------------------------------------------------- helpers

const DEFAULT_REJECTED_PAGE = 100;
const MAX_REJECTED_PAGE = 500;

interface RowCursor {
  tableKey: string;
  rowNumber: number;
}

function encodeRowCursor(position: RowCursor): string {
  return Buffer.from(JSON.stringify({ t: position.tableKey, n: position.rowNumber }), 'utf8').toString(
    'base64url',
  );
}

function decodeRowCursor(cursor: string): RowCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'Invalid pagination cursor');
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new DomainError('VALIDATION_ERROR', 'Invalid pagination cursor');
  }
  const candidate = parsed as { t?: unknown; n?: unknown };
  if (
    typeof candidate.t !== 'string' ||
    typeof candidate.n !== 'number' ||
    !Number.isInteger(candidate.n) ||
    candidate.n < 0
  ) {
    throw new DomainError('VALIDATION_ERROR', 'Invalid pagination cursor');
  }
  return { tableKey: candidate.t, rowNumber: candidate.n };
}

async function loadJob(client: PoolClient, id: string): Promise<ImportJob> {
  const { rows } = await client.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM public.import_jobs WHERE id = $1`,
    [id],
  );
  const row = rows[0];
  if (row === undefined) {
    throw new DomainError('NOT_FOUND', 'Import job not found');
  }
  return toJob(row);
}

// States where staging data is being or has been consumed by execute. Clearing
// is only meaningful while the job is still in mapping/validation.
const STAGING_FROZEN_STATES: ReadonlySet<ImportState> = new Set([
  'IMPORTING',
  'RECONCILING',
  'COMPLETE',
  'NEEDS_REVIEW',
  'CANCEL_REQUESTED',
  'CANCELLED',
  'FAILED',
]);

// ---------------------------------------------------------------- repository

export function createImportRepository(): ImportRepository {
  return {
    // ---- artifacts ----

    async createArtifact(tx, input) {
      const scoped = asScopedTx(tx);
      const storageKey = `tenant/${scoped.tenantId}/imports/${input.id}/raw`;
      const { rows } = await scoped.client.query<ArtifactRow>(
        `INSERT INTO public.source_artifacts
           (tenant_id, id, sha256, storage_key, uploaded_by, metadata)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING id, sha256, storage_key, uploaded_by, metadata, created_at`,
        [
          scoped.tenantId,
          input.id,
          input.sha256,
          storageKey,
          input.uploaded_by,
          JSON.stringify({ filename: input.filename, size_bytes: input.size_bytes }),
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Artifact insert returned no row');
      return toArtifact(row);
    },

    async getArtifact(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ArtifactRow>(
        `SELECT id, sha256, storage_key, uploaded_by, metadata, created_at
         FROM public.source_artifacts WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : toArtifact(row);
    },

    async findPriorImportBySha(tx, sha256, excludeImportId) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<JobRow>(
        `SELECT ${JOB_COLUMNS}
         FROM public.import_jobs
         WHERE id <> $2
           AND artifact_id IN (SELECT a.id FROM public.source_artifacts a WHERE a.sha256 = $1)
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [sha256, excludeImportId],
      );
      const row = rows[0];
      return row === undefined ? null : toJob(row);
    },

    // ---- jobs ----

    async createJob(tx, input) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<JobRow>(
        `INSERT INTO public.import_jobs (tenant_id, artifact_id, created_by, metadata)
         VALUES ($1, $2, $3, $4::jsonb)
         RETURNING ${JOB_COLUMNS}`,
        [
          scoped.tenantId,
          input.artifact_id,
          input.created_by,
          JSON.stringify(input.metadata),
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Import job insert returned no row');
      return toJob(row);
    },

    async getJob(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<JobRow>(
        `SELECT ${JOB_COLUMNS} FROM public.import_jobs WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : toJob(row);
    },

    async transition(tx, id, input) {
      const scoped = asScopedTx(tx);
      const allowed = IMPORT_TRANSITIONS[input.from];
      if (allowed === undefined || !allowed.includes(input.to)) {
        throw new DomainError(
          'INVALID_IMPORT_STATE',
          `Import cannot move from ${input.from} to ${input.to}`,
        );
      }

      const params: unknown[] = [
        id,
        input.from,
        input.to,
        input.expectedRevision,
      ];
      let metadataSql = "metadata";
      if (input.metadataPatch !== undefined) {
        params.push(JSON.stringify(input.metadataPatch));
        metadataSql = `metadata || COALESCE($${params.length}::jsonb, '{}'::jsonb)`;
      }
      params.push(scoped.tenantId);

      const { rows } = await scoped.client.query<JobRow>(
        `UPDATE public.import_jobs
         SET state = $3,
             job_revision = job_revision + 1,
             metadata = ${metadataSql},
             updated_at = now()
         WHERE id = $1 AND tenant_id = $${params.length} AND state = $2 AND job_revision = $4
         RETURNING ${JOB_COLUMNS}`,
        params,
      );
      const row = rows[0];
      if (row === undefined) {
        // RLS hides other tenants' rows, so a missing row is NOT_FOUND before
        // any state or revision detail can leak.
        const existing = await scoped.client.query<{ state: string; job_revision: number }>(
          'SELECT state, job_revision FROM public.import_jobs WHERE id = $1',
          [id],
        );
        const current = existing.rows[0];
        if (current === undefined) {
          throw new DomainError('NOT_FOUND', 'Import job not found');
        }
        if (current.job_revision !== input.expectedRevision) {
          throw new DomainError(
            'VERSION_CONFLICT',
            `Expected job revision ${input.expectedRevision} but found ${current.job_revision}`,
          );
        }
        throw new DomainError(
          'INVALID_IMPORT_STATE',
          `Import is in state ${current.state}, not ${input.from}`,
        );
      }

      const job = toJob(row);
      await appendAudit(scoped, {
        capability: 'import.transition',
        targetType: 'import_jobs',
        targetId: job.id,
        before: { state: input.from, job_revision: input.expectedRevision },
        after: { state: job.state, job_revision: job.job_revision },
      });
      return job;
    },

    async patchMetadata(tx, id, patch) {
      const scoped = asScopedTx(tx);
      const { rowCount } = await scoped.client.query(
        `UPDATE public.import_jobs
         SET metadata = metadata || $2::jsonb, updated_at = now()
         WHERE id = $1`,
        [id, JSON.stringify(patch)],
      );
      if (rowCount === 0) {
        throw new DomainError('NOT_FOUND', 'Import job not found');
      }
    },

    // ---- mapping revisions ----

    async addMappingRevision(tx, importId, input) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<MappingRow>(
        `WITH bumped AS (
           UPDATE public.import_jobs
           SET current_mapping_revision = current_mapping_revision + 1, updated_at = now()
           WHERE id = $1
           RETURNING current_mapping_revision
         )
         INSERT INTO public.mapping_revisions
           (tenant_id, import_id, revision, ir_json, ir_sha256, created_by)
         SELECT $2, $1, bumped.current_mapping_revision, $3::jsonb, $4, $5
         FROM bumped
         RETURNING id, import_id, revision, ir_json, ir_sha256, created_by, created_at`,
        [
          importId,
          scoped.tenantId,
          JSON.stringify(input.ir),
          input.ir_sha256,
          input.created_by,
        ],
      );
      const row = rows[0];
      if (row === undefined) {
        throw new DomainError('NOT_FOUND', 'Import job not found');
      }
      return toMapping(row);
    },

    async getCurrentMapping(tx, importId) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<MappingRow>(
        `SELECT mr.id, mr.import_id, mr.revision, mr.ir_json, mr.ir_sha256, mr.created_by, mr.created_at
         FROM public.mapping_revisions mr
         JOIN public.import_jobs j
           ON j.tenant_id = mr.tenant_id AND j.id = mr.import_id
         WHERE mr.import_id = $1 AND mr.revision = j.current_mapping_revision`,
        [importId],
      );
      const row = rows[0];
      return row === undefined ? null : toMapping(row);
    },

    // ---- compiled plans and validation ----

    async saveCompiledPlan(tx, input) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<CompiledPlanRow>(
        `INSERT INTO public.compiled_import_plans
           (tenant_id, import_id, mapping_revision_id, compiler_version,
            compiled_sha256, artifact_sha256, target_type_id, compiled_json)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         RETURNING id, import_id, mapping_revision_id, compiler_version,
                   compiled_sha256, artifact_sha256, target_type_id, compiled_json, created_at`,
        [
          scoped.tenantId,
          input.import_id,
          input.mapping_revision_id,
          input.compiler_version,
          input.compiled_sha256,
          input.artifact_sha256,
          input.target_type_id,
          JSON.stringify(input.compiled_json),
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Compiled plan insert returned no row');
      return toCompiledPlan(row);
    },

    async getCompiledPlan(tx, id) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<CompiledPlanRow>(
        `SELECT id, import_id, mapping_revision_id, compiler_version,
                compiled_sha256, artifact_sha256, target_type_id, compiled_json, created_at
         FROM public.compiled_import_plans WHERE id = $1`,
        [id],
      );
      const row = rows[0];
      return row === undefined ? null : toCompiledPlan(row);
    },

    async saveValidationRun(tx, input) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ValidationRunRow>(
        `INSERT INTO public.import_validation_runs
           (tenant_id, import_id, compiled_plan_id, validation_sha256, status, summary)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)
         RETURNING id, import_id, compiled_plan_id, validation_sha256, status, summary, created_at`,
        [
          scoped.tenantId,
          input.import_id,
          input.compiled_plan_id,
          input.validation_sha256,
          input.status,
          JSON.stringify(input.summary),
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Validation run insert returned no row');
      return toValidationRun(row);
    },

    async getLatestValidationRun(tx, importId) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ValidationRunRow>(
        `SELECT id, import_id, compiled_plan_id, validation_sha256, status, summary, created_at
         FROM public.import_validation_runs
         WHERE import_id = $1
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [importId],
      );
      const row = rows[0];
      return row === undefined ? null : toValidationRun(row);
    },

    // ---- approvals ----

    async createApproval(tx, input) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ApprovalRow>(
        `INSERT INTO public.import_approvals
           (tenant_id, import_id, compiled_plan_id, validation_run_id, approved_by,
            approval_token_sha256, mapping_sha256, validation_sha256, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING ${APPROVAL_COLUMNS}`,
        [
          scoped.tenantId,
          input.import_id,
          input.compiled_plan_id,
          input.validation_run_id,
          input.approved_by,
          input.token_sha256,
          input.mapping_sha256,
          input.validation_sha256,
          input.expires_at,
        ],
      );
      const row = rows[0];
      if (row === undefined) throw new Error('Approval insert returned no row');
      return toApproval(row);
    },

    async findUsableApproval(tx, importId, tokenSha256) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<ApprovalRow>(
        `SELECT ${APPROVAL_COLUMNS} FROM public.import_approvals
         WHERE import_id = $1 AND approval_token_sha256 = $2
           AND consumed_at IS NULL AND expires_at > now()`,
        [importId, tokenSha256],
      );
      const row = rows[0];
      return row === undefined ? null : toApproval(row);
    },

    async consumeApproval(tx, approvalId) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ id: string }>(
        `UPDATE public.import_approvals
         SET consumed_at = now()
         WHERE id = $1 AND consumed_at IS NULL
         RETURNING id`,
        [approvalId],
      );
      if (rows[0] === undefined) {
        throw new DomainError('NOT_FOUND', 'Usable approval not found');
      }
    },

    // ---- staging ----

    async clearStaging(tx, importId) {
      const scoped = asScopedTx(tx);
      const job = await loadJob(scoped.client, importId);
      if (STAGING_FROZEN_STATES.has(job.state)) {
        throw new DomainError(
          'INVALID_IMPORT_STATE',
          `Cannot clear staging while import is ${job.state}`,
        );
      }
      await scoped.client.query(
        'DELETE FROM public.staging_relation_intents WHERE import_id = $1',
        [importId],
      );
      await scoped.client.query('DELETE FROM public.staging_rows WHERE import_id = $1', [importId]);
    },

    async insertStagingRows(tx, importId, rows) {
      const scoped = asScopedTx(tx);
      if (rows.length === 0) return [];
      await scoped.client.query(
        `INSERT INTO public.staging_rows
           (tenant_id, import_id, table_key, row_number, source_row_key, payload, validation_status, errors)
         SELECT $1, $2, t.table_key, t.row_number, t.source_row_key, t.payload::jsonb, t.status, t.errors::jsonb
         FROM unnest($3::text[], $4::bigint[], $5::text[], $6::text[], $7::text[], $8::text[])
           AS t(table_key, row_number, source_row_key, payload, status, errors)
         ON CONFLICT (tenant_id, import_id, source_row_key) DO NOTHING`,
        [
          scoped.tenantId,
          importId,
          rows.map((row) => row.table_key),
          rows.map((row) => row.row_number),
          rows.map((row) => row.source_row_key),
          rows.map((row) => JSON.stringify(row.payload)),
          rows.map((row) => row.status),
          rows.map((row) => JSON.stringify(row.errors)),
        ],
      );
      // Return every input row with its id, including pre-existing rows that
      // conflicted, so retries get a stable result in input order.
      const keys = rows.map((row) => row.source_row_key);
      const { rows: stored } = await scoped.client.query<StagingRowRow>(
        `SELECT ${STAGING_COLUMNS} FROM public.staging_rows
         WHERE import_id = $1 AND source_row_key = ANY($2::text[])`,
        [importId, keys],
      );
      const byKey = new Map(stored.map((row) => [row.source_row_key, toStagingRow(row)]));
      return rows.map((input) => {
        const found = byKey.get(input.source_row_key);
        if (found === undefined) {
          throw new Error(`Staging row missing after insert: ${input.source_row_key}`);
        }
        return found;
      });
    },

    async listValidRows(tx, importId, limit) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<StagingRowRow>(
        `SELECT ${STAGING_COLUMNS} FROM public.staging_rows
         WHERE import_id = $1 AND validation_status = 'VALID'
         ORDER BY table_key ASC, row_number ASC
         LIMIT $2`,
        [importId, limit],
      );
      return rows.map(toStagingRow);
    },

    async markRowImported(tx, stagingRowId) {
      const scoped = asScopedTx(tx);
      await scoped.client.query(
        `UPDATE public.staging_rows SET validation_status = 'IMPORTED' WHERE id = $1`,
        [stagingRowId],
      );
    },

    async listRejectedRows(tx, importId, query) {
      const scoped = asScopedTx(tx);
      const limit = query.limit ?? DEFAULT_REJECTED_PAGE;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_REJECTED_PAGE) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `limit must be an integer between 1 and ${MAX_REJECTED_PAGE}`,
        );
      }
      const params: unknown[] = [importId];
      let where = `import_id = $1 AND validation_status IN ('REJECTED', 'QUARANTINED')`;
      if (query.cursor !== undefined) {
        const position = decodeRowCursor(query.cursor);
        params.push(position.tableKey, position.rowNumber);
        where += ` AND (table_key, row_number) > ($${params.length - 1}, $${params.length}::bigint)`;
      }
      params.push(limit + 1);
      const { rows } = await scoped.client.query<StagingRowRow>(
        `SELECT ${STAGING_COLUMNS} FROM public.staging_rows
         WHERE ${where}
         ORDER BY table_key ASC, row_number ASC
         LIMIT $${params.length}`,
        params,
      );
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      const items = pageRows.map(toStagingRow);
      const last = items[items.length - 1];
      return {
        items,
        nextCursor:
          hasMore && last !== undefined
            ? encodeRowCursor({ tableKey: last.table_key, rowNumber: last.row_number })
            : null,
      };
    },

    // ---- relation intents ----

    async insertRelationIntents(tx, importId, intents) {
      const scoped = asScopedTx(tx);
      if (intents.length === 0) return;
      await scoped.client.query(
        `INSERT INTO public.staging_relation_intents
           (tenant_id, import_id, staging_row_id, relation_type_key, target_type_key,
            lookup_field, lookup_value, on_missing)
         SELECT $1, $2, t.staging_row_id, t.relation_type_key, t.target_type_key,
                t.lookup_field, t.lookup_value, t.on_missing
         FROM unnest($3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
           AS t(staging_row_id, relation_type_key, target_type_key, lookup_field, lookup_value, on_missing)
         ON CONFLICT (tenant_id, staging_row_id, relation_type_key) DO NOTHING`,
        [
          scoped.tenantId,
          importId,
          intents.map((intent) => intent.staging_row_id),
          intents.map((intent) => intent.relation_type_key),
          intents.map((intent) => intent.target_type_key),
          intents.map((intent) => intent.lookup_field),
          intents.map((intent) => intent.lookup_value),
          intents.map((intent) => intent.on_missing),
        ],
      );
    },

    async listPendingRelationIntents(tx, importId, limit) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<IntentRow>(
        `SELECT id, staging_row_id, relation_type_key, target_type_key, lookup_field,
                lookup_value, on_missing, status, relation_id, error_code
         FROM public.staging_relation_intents
         WHERE import_id = $1 AND status = 'PENDING'
         ORDER BY created_at ASC, id ASC
         LIMIT $2`,
        [importId, limit],
      );
      return rows.map(toIntent);
    },

    async resolveRelationIntent(tx, id, result) {
      const scoped = asScopedTx(tx);
      if (result.status === 'RESOLVED') {
        await scoped.client.query(
          `UPDATE public.staging_relation_intents
           SET status = 'RESOLVED', relation_id = $2, error_code = NULL, updated_at = now()
           WHERE id = $1`,
          [id, result.relation_id],
        );
        return;
      }
      await scoped.client.query(
        `UPDATE public.staging_relation_intents
         SET status = $2, relation_id = NULL, error_code = $3, updated_at = now()
         WHERE id = $1`,
        [id, result.status, result.error_code],
      );
    },

    // ---- batches, lineage, reconciliation ----

    async setBatchState(tx, importId, batchNumber, state, rowCount) {
      const scoped = asScopedTx(tx);
      await scoped.client.query(
        `INSERT INTO public.import_batches (tenant_id, import_id, batch_number, state, row_count, committed_at)
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $4 = 'COMMITTED' THEN now() ELSE NULL END)
         ON CONFLICT (tenant_id, import_id, batch_number) DO UPDATE
         SET state = EXCLUDED.state,
             row_count = EXCLUDED.row_count,
             committed_at = CASE WHEN EXCLUDED.state = 'COMMITTED' THEN now() ELSE import_batches.committed_at END`,
        [scoped.tenantId, importId, batchNumber, state, rowCount],
      );
    },

    async insertLineage(tx, input) {
      const scoped = asScopedTx(tx);
      await scoped.client.query(
        `INSERT INTO public.source_row_lineage
           (tenant_id, import_id, staging_row_id, object_id, mapping_revision_id, field_sources)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [
          scoped.tenantId,
          input.import_id,
          input.staging_row_id,
          input.object_id,
          input.mapping_revision_id,
          JSON.stringify(input.field_sources),
        ],
      );
    },

    async findLineageObject(tx, stagingRowId) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ object_id: string }>(
        `SELECT object_id FROM public.source_row_lineage WHERE staging_row_id = $1 LIMIT 1`,
        [stagingRowId],
      );
      return rows[0]?.object_id ?? null;
    },

    async reconcile(tx, importId): Promise<ReconciliationCounts> {
      const scoped = asScopedTx(tx);
      const staging = await scoped.client.query<{
        parsed: string | number;
        imported: string | number;
        quarantined: string | number;
        explicitly_skipped: string | number;
        undisposed: string | number;
      }>(
        `SELECT count(*)::bigint AS parsed,
                count(*) FILTER (WHERE validation_status = 'IMPORTED')::bigint AS imported,
                count(*) FILTER (WHERE validation_status IN ('REJECTED', 'QUARANTINED'))::bigint AS quarantined,
                count(*) FILTER (WHERE validation_status = 'SKIPPED')::bigint AS explicitly_skipped,
                count(*) FILTER (WHERE validation_status IN ('PENDING', 'VALID'))::bigint AS undisposed
         FROM public.staging_rows WHERE import_id = $1`,
        [importId],
      );
      const intents = await scoped.client.query<{
        relations_created: string | number;
        unresolved_relations: string | number;
      }>(
        `SELECT count(*) FILTER (WHERE status = 'RESOLVED')::bigint AS relations_created,
                count(*) FILTER (WHERE status <> 'RESOLVED')::bigint AS unresolved_relations
         FROM public.staging_relation_intents WHERE import_id = $1`,
        [importId],
      );
      const s = staging.rows[0];
      const i = intents.rows[0];
      if (s === undefined || i === undefined) {
        throw new Error('Reconcile aggregate returned no row');
      }
      return {
        parsed: toNumber(s.parsed),
        imported: toNumber(s.imported),
        quarantined: toNumber(s.quarantined),
        explicitly_skipped: toNumber(s.explicitly_skipped),
        relations_created: toNumber(i.relations_created),
        unresolved_relations: toNumber(i.unresolved_relations),
        undisposed: toNumber(s.undisposed),
      };
    },

    async getRelationTypeByKey(tx, key) {
      const scoped = asScopedTx(tx);
      const { rows } = await scoped.client.query<{ id: string; key: string }>(
        'SELECT id, key FROM public.relation_types WHERE key = $1 LIMIT 1',
        [key],
      );
      const row = rows[0];
      return row === undefined ? null : { id: row.id, key: row.key };
    },
  };
}

