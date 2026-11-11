// Import ports for M3. Owned by the orchestrator. Lanes must not edit this file;
// mail the orchestrator instead. Protocol: engineering/import-determinism-and-recovery.md.
// DB tables: migrations 0001, 0002 and 0004.
import type { ObjectType, TenantTx, Uuid } from './domain-ports.ts';

// ---------------------------------------------------------------- job states

export type ImportState =
  | 'CREATED' | 'UPLOADING' | 'UPLOADED' | 'SCANNING' | 'PROFILED' | 'MAPPING_PROPOSED'
  | 'REVIEW_REQUIRED' | 'VALIDATING' | 'VALIDATED' | 'AWAITING_APPROVAL' | 'APPROVED'
  | 'IMPORTING' | 'RECONCILING' | 'COMPLETE' | 'FAILED' | 'CANCEL_REQUESTED' | 'CANCELLED'
  | 'NEEDS_REVIEW';

/**
 * Allowed (from -> to) transitions. Anything else is INVALID_IMPORT_STATE (409).
 * Who moves what:
 *  api:    CREATED->UPLOADING (POST /imports), UPLOADING->UPLOADED (complete-upload, enqueues 'profile'),
 *          MAPPING_PROPOSED|REVIEW_REQUIRED|VALIDATED|AWAITING_APPROVAL -> REVIEW_REQUIRED (POST mapping, new revision),
 *          REVIEW_REQUIRED|VALIDATED|AWAITING_APPROVAL -> VALIDATING (POST validate, enqueues 'validate'),
 *          AWAITING_APPROVAL->APPROVED (POST approve), APPROVED->IMPORTING (POST execute, enqueues 'execute'),
 *          any non-terminal state except IMPORTING|RECONCILING -> CANCELLED (POST cancel),
 *          IMPORTING|RECONCILING -> CANCEL_REQUESTED (POST cancel; worker finishes at next checkpoint).
 *  worker: UPLOADED->SCANNING->PROFILED->MAPPING_PROPOSED, VALIDATING->VALIDATED->AWAITING_APPROVAL,
 *          IMPORTING->RECONCILING->COMPLETE|NEEDS_REVIEW, CANCEL_REQUESTED->CANCELLED,
 *          any worker-owned state -> FAILED on a fatal error.
 * VALIDATED->AWAITING_APPROVAL only when the validation status is VALID or WARNINGS.
 * A FAILED validation leaves the job in VALIDATED until a new mapping is posted.
 */
export const IMPORT_TRANSITIONS: Readonly<Record<ImportState, readonly ImportState[]>> = {
  CREATED: ['UPLOADING', 'CANCELLED', 'FAILED'],
  UPLOADING: ['UPLOADED', 'CANCELLED', 'FAILED'],
  UPLOADED: ['SCANNING', 'CANCELLED', 'FAILED'],
  SCANNING: ['PROFILED', 'CANCELLED', 'FAILED'],
  PROFILED: ['MAPPING_PROPOSED', 'CANCELLED', 'FAILED'],
  MAPPING_PROPOSED: ['REVIEW_REQUIRED', 'CANCELLED', 'FAILED'],
  REVIEW_REQUIRED: ['REVIEW_REQUIRED', 'VALIDATING', 'CANCELLED', 'FAILED'],
  VALIDATING: ['VALIDATED', 'CANCELLED', 'FAILED'],
  VALIDATED: ['AWAITING_APPROVAL', 'REVIEW_REQUIRED', 'VALIDATING', 'CANCELLED', 'FAILED'],
  AWAITING_APPROVAL: ['APPROVED', 'REVIEW_REQUIRED', 'VALIDATING', 'CANCELLED', 'FAILED'],
  APPROVED: ['IMPORTING', 'CANCELLED', 'FAILED'],
  IMPORTING: ['RECONCILING', 'CANCEL_REQUESTED', 'FAILED'],
  RECONCILING: ['COMPLETE', 'NEEDS_REVIEW', 'CANCEL_REQUESTED', 'FAILED'],
  CANCEL_REQUESTED: ['CANCELLED', 'FAILED'],
  COMPLETE: [],
  FAILED: [],
  CANCELLED: [],
  NEEDS_REVIEW: [],
};

// ---------------------------------------------------------------- records

export interface SourceArtifact {
  id: Uuid;
  sha256: string;
  /** Always `tenant/<tenant-id>/imports/<artifact-id>/raw`. Never derived from the filename. */
  storage_key: string;
  uploaded_by: Uuid;
  /** source_artifacts.metadata: { filename, size_bytes } */
  metadata: { filename: string; size_bytes: number };
  created_at: string;
}

/** import_jobs.metadata (0004). Every key optional; repository merges patches shallowly. */
export interface ImportJobMetadata {
  correlation_id?: string;
  /** ImportProfile JSON as returned by GET /profile (components.schemas.ImportProfile). */
  profile?: Record<string, unknown>;
  /** Warning codes the user acknowledged on POST validate, e.g. ['ENCODING_NOT_UTF8']. */
  acknowledged_warnings?: string[];
  /** Set when an earlier import in this tenant had the same artifact sha256 (DUPLICATE_ARTIFACT). */
  prior_import_id?: Uuid;
  /** Fatal error that moved the job to FAILED: canonical code + plain message. */
  error?: { code: string; message: string };
  /** 0..1, written by the worker during VALIDATING and IMPORTING. */
  stage_progress?: number;
}

export interface ImportJob {
  id: Uuid;
  artifact_id: Uuid;
  state: ImportState;
  job_revision: number;
  current_mapping_revision: number;
  created_by: Uuid;
  metadata: ImportJobMetadata;
  created_at: string;
  updated_at: string;
}

export interface MappingRevisionRecord {
  id: Uuid;
  import_id: Uuid;
  revision: number;
  ir_json: MappingIr;
  /** sha256 hex of stableStringify(ir_json) (@bc/domain). */
  ir_sha256: string;
  created_by: Uuid;
  created_at: string;
}

export interface CompiledPlanRecord {
  id: Uuid;
  import_id: Uuid;
  mapping_revision_id: Uuid;
  compiler_version: string;
  compiled_sha256: string;
  artifact_sha256: string;
  target_type_id: Uuid;
  compiled_json: CompiledPlan;
  created_at: string;
}

export type ValidationStatus = 'VALID' | 'FAILED' | 'WARNINGS';

export interface ValidationSummary {
  parsed: number;
  valid: number;
  /** REJECTED + QUARANTINED rows. */
  quarantined: number;
  skipped: number;
  unresolved_relations: number;
  /** Unique warning codes, sorted. */
  warnings: string[];
  /** Per-code warning counts, e.g. { FORMULA_LIKE_VALUE: 4 }. */
  warning_counts: Record<string, number>;
  /** First 20 row errors in (table_key,row_number) order, plus job-level errors. */
  errors: RowError[];
  /** Unmapped source columns of the mapped table (field coverage, F06/F11). */
  unmapped_columns: string[];
}

export interface ValidationRunRecord {
  id: Uuid;
  import_id: Uuid;
  compiled_plan_id: Uuid;
  /** sha256 of stableStringify({ compiled_sha256, summary }). */
  validation_sha256: string;
  status: ValidationStatus;
  summary: ValidationSummary;
  created_at: string;
}

export interface ApprovalRecord {
  id: Uuid;
  import_id: Uuid;
  compiled_plan_id: Uuid;
  validation_run_id: Uuid;
  approved_by: Uuid;
  mapping_sha256: string;
  validation_sha256: string;
  expires_at: string;
  consumed_at: string | null;
}

export type StagingStatus = 'PENDING' | 'VALID' | 'IMPORTED' | 'REJECTED' | 'SKIPPED' | 'QUARANTINED';

export interface RowError {
  table_key: string;
  row_number: number;
  /** Canonical row code: INVALID_DECIMAL, INVALID_DATE, INVALID_CURRENCY, DUPLICATE_KEY, SCHEMA_VIOLATION, ... */
  error_code: string;
  /** Target field or source column, when known. */
  field?: string;
  /** Plain-language fix for a nontechnical user. */
  remediation: string;
}

export interface StagingRowInput {
  table_key: string;
  /** 1-based data row number from the parser. */
  row_number: number;
  /** sha256 hex of `${artifact_sha256}:${table_key}:${row_number}`. */
  source_row_key: string;
  /** Mapped target data (after transforms) for VALID rows; raw source values otherwise. */
  payload: Record<string, unknown>;
  status: StagingStatus;
  errors: RowError[];
}

export interface StagingRow extends StagingRowInput {
  id: Uuid;
}

export type RelationIntentStatus = 'PENDING' | 'RESOLVED' | 'QUARANTINED' | 'REJECTED';

export interface RelationIntentInput {
  staging_row_id: Uuid;
  relation_type_key: string;
  target_type_key: string;
  lookup_field: string;
  lookup_value: string;
  on_missing: 'quarantine' | 'reject';
}

export interface RelationIntent extends RelationIntentInput {
  id: Uuid;
  status: RelationIntentStatus;
  relation_id: Uuid | null;
  error_code: string | null;
}

export interface ReconciliationCounts {
  parsed: number;
  imported: number;
  quarantined: number;
  explicitly_skipped: number;
  relations_created: number;
  unresolved_relations: number;
  /** Staging rows still PENDING or VALID. Must be 0 for COMPLETE. */
  undisposed: number;
}

// ---------------------------------------------------------------- repository (db lane implements)

/** Every method runs inside UnitOfWork.withTenant; tenant comes from the tx, never from input. */
export interface ImportRepository {
  createArtifact(tx: TenantTx, input: { id: Uuid; sha256: string; uploaded_by: Uuid; filename: string; size_bytes: number }): Promise<SourceArtifact>;
  getArtifact(tx: TenantTx, id: Uuid): Promise<SourceArtifact | null>;
  /** Most recent earlier import in this tenant whose artifact has this sha256 (excludes `excludeImportId`). */
  findPriorImportBySha(tx: TenantTx, sha256: string, excludeImportId: Uuid): Promise<ImportJob | null>;

  createJob(tx: TenantTx, input: { artifact_id: Uuid; created_by: Uuid; metadata: ImportJobMetadata }): Promise<ImportJob>;
  getJob(tx: TenantTx, id: Uuid): Promise<ImportJob | null>;
  /**
   * Compare-and-set state change. Checks IMPORT_TRANSITIONS and expectedRevision,
   * bumps job_revision, merges metadataPatch, writes an audit event
   * (action 'import.transition', from, to, actor) in the same tx.
   * Errors: NOT_FOUND, VERSION_CONFLICT (stale revision), INVALID_IMPORT_STATE (not allowed).
   */
  transition(tx: TenantTx, id: Uuid, input: { from: ImportState; to: ImportState; expectedRevision: number; actor: Uuid; metadataPatch?: ImportJobMetadata }): Promise<ImportJob>;
  /** Merge metadata without a state change (progress). Does not bump job_revision. */
  patchMetadata(tx: TenantTx, id: Uuid, patch: ImportJobMetadata): Promise<void>;

  /** Inserts revision = current_mapping_revision + 1 and updates the job pointer. */
  addMappingRevision(tx: TenantTx, importId: Uuid, input: { ir: MappingIr; ir_sha256: string; created_by: Uuid }): Promise<MappingRevisionRecord>;
  getCurrentMapping(tx: TenantTx, importId: Uuid): Promise<MappingRevisionRecord | null>;

  saveCompiledPlan(tx: TenantTx, input: Omit<CompiledPlanRecord, 'id' | 'created_at'>): Promise<CompiledPlanRecord>;
  getCompiledPlan(tx: TenantTx, id: Uuid): Promise<CompiledPlanRecord | null>;
  saveValidationRun(tx: TenantTx, input: Omit<ValidationRunRecord, 'id' | 'created_at'>): Promise<ValidationRunRecord>;
  getLatestValidationRun(tx: TenantTx, importId: Uuid): Promise<ValidationRunRecord | null>;

  /** Stores sha256(token) only; the raw token is returned to the caller once and never persisted. */
  createApproval(tx: TenantTx, input: Omit<ApprovalRecord, 'id' | 'consumed_at'> & { token_sha256: string }): Promise<ApprovalRecord>;
  /** Looks up by token hash. Returns null if missing, expired or already consumed. */
  findUsableApproval(tx: TenantTx, importId: Uuid, tokenSha256: string): Promise<ApprovalRecord | null>;
  consumeApproval(tx: TenantTx, approvalId: Uuid): Promise<void>;

  /** Deletes staging rows and relation intents of an import (allowed only before IMPORTING). */
  clearStaging(tx: TenantTx, importId: Uuid): Promise<void>;
  /** Insert; ON CONFLICT (tenant, import, source_row_key) DO NOTHING. Returns rows in input order with ids. */
  insertStagingRows(tx: TenantTx, importId: Uuid, rows: StagingRowInput[]): Promise<StagingRow[]>;
  /** VALID rows not yet imported, ordered by (table_key, row_number), limited. */
  listValidRows(tx: TenantTx, importId: Uuid, limit: number): Promise<StagingRow[]>;
  markRowImported(tx: TenantTx, stagingRowId: Uuid): Promise<void>;
  /** REJECTED + QUARANTINED rows, ordered by (table_key,row_number), keyset cursor on row_number. */
  listRejectedRows(tx: TenantTx, importId: Uuid, query: { cursor?: string; limit?: number }): Promise<{ items: StagingRow[]; nextCursor: string | null }>;

  insertRelationIntents(tx: TenantTx, importId: Uuid, intents: RelationIntentInput[]): Promise<void>;
  listPendingRelationIntents(tx: TenantTx, importId: Uuid, limit: number): Promise<RelationIntent[]>;
  resolveRelationIntent(tx: TenantTx, id: Uuid, result: { status: 'RESOLVED'; relation_id: Uuid } | { status: 'QUARANTINED' | 'REJECTED'; error_code: string }): Promise<void>;

  /** Upserts import_batches(import, batch_number) to the given state. */
  setBatchState(tx: TenantTx, importId: Uuid, batchNumber: number, state: 'PENDING' | 'COMMITTED' | 'FAILED', rowCount: number): Promise<void>;
  /** Writes source_row_lineage. UNIQUE(tenant, staging_row_id) makes a retry fail instead of duplicating. */
  insertLineage(tx: TenantTx, input: { import_id: Uuid; staging_row_id: Uuid; object_id: Uuid; mapping_revision_id: Uuid; field_sources: Record<string, string> }): Promise<void>;
  /** Object created for this staging row, if any (crash-after-commit check). */
  findLineageObject(tx: TenantTx, stagingRowId: Uuid): Promise<Uuid | null>;

  reconcile(tx: TenantTx, importId: Uuid): Promise<ReconciliationCounts>;

  /** relation_types row by key in this tenant. */
  getRelationTypeByKey(tx: TenantTx, key: string): Promise<{ id: Uuid; key: string } | null>;
}

/** Cross-tenant work queue (worker_private.import_queue, 0004). IDs only. */
export interface ImportQueue {
  /** Upsert by import_id, inside the caller's tenant tx so enqueue commits with the transition. */
  enqueue(tx: TenantTx, item: { import_id: Uuid; task: ImportTask; principal_id: Uuid; correlation_id: string }): Promise<void>;
  /** FOR UPDATE SKIP LOCKED on available_at <= now() and (locked_until null or past); sets locked_until = now()+leaseSec, attempts+1. */
  claim(leaseSec: number): Promise<QueueItem | null>;
  /** Removes the item if it still has this task (a newer enqueue replaced it otherwise). */
  complete(importId: Uuid, task: ImportTask): Promise<void>;
  /** Clears the lock and sets available_at = now() + delaySec, stores last_error. */
  retryLater(importId: Uuid, delaySec: number, error: string): Promise<void>;
}
export type ImportTask = 'profile' | 'validate' | 'execute' | 'cancel';
export interface QueueItem {
  import_id: Uuid;
  tenant_id: Uuid;
  task: ImportTask;
  principal_id: Uuid;
  correlation_id: string;
  attempts: number;
}

// ---------------------------------------------------------------- artifact store (api lane implements)

export interface ArtifactStore {
  /** Presigned PUT URL for the exact key, valid expiresSec seconds. */
  createUploadUrl(key: string, expiresSec: number): Promise<{ url: string; expires_at: string }>;
  /** Presigned GET URL for the exact key, valid expiresSec seconds (v9). */
  createDownloadUrl(key: string, expiresSec: number): Promise<{ url: string; expires_at: string }>;
  /** Size in bytes, or null if no object. */
  head(key: string): Promise<{ size: number } | null>;
  read(key: string): AsyncIterable<Uint8Array>;
  /** Test and seed helper; production uploads go through the presigned URL. */
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** M11: removes the object; no error when it is absent. Used by the retention job. */
  delete?(key: string): Promise<void>;
  /** M11: idempotently sets a CORS rule allowing PUT and GET from the given web origins (browser direct upload). */
  ensureCors?(origins: readonly string[]): Promise<void>;
}

// ---------------------------------------------------------------- mapping (mig lane implements in @bc/migration-core)

/** Exactly packages/contracts/schemas/mapping-ir.v1.schema.json. */
export interface MappingIr {
  version: '1';
  source: { artifact_id: Uuid; table: string };
  target_type: string;
  target_type_version: number;
  key: string[];
  fields: MappingField[];
  relationships: MappingRelationship[];
  on_duplicate: 'review' | 'skip' | 'reject';
  unmatched_relation: 'quarantine' | 'reject';
}
export type TransformName =
  | 'identity' | 'trim' | 'trim_lower' | 'parse_iso_date' | 'parse_decimal_minor_units'
  | 'map_enum' | 'concat' | 'constant';
/**
 * Transform args (anything else is rejected by the compiler):
 *  identity, trim, trim_lower, parse_iso_date: no args.
 *  parse_decimal_minor_units: { currency_field: string } source column holding an ISO-4217 code.
 *  map_enum: { values: Record<string,string>, default?: string }; unmatched without default -> SCHEMA_VIOLATION.
 *  concat: { sources: string[] (2..10 source columns), separator?: string (max 10 chars) }; `source` is the first column.
 *  constant: { value: string | number | boolean } (strings max 1000 chars); `source` is ignored but must be a non-empty string.
 * Empty or null source value -> field omitted (not an error) for every transform except constant.
 */
export interface MappingField {
  source: string;
  target: string;
  transform: TransformName;
  args?: Record<string, unknown>;
}
export interface MappingRelationship {
  /** Source column holding the lookup value. Empty value = no intent (optional relation). */
  source_field: string;
  target_type: string;
  /** Field in the target object's data matched with exact string equality. */
  lookup_field: string;
  /** relation_types.key */
  relation_type: string;
  on_missing: 'quarantine' | 'reject';
}

export interface CompiledPlan {
  compiler_version: string;
  ir_sha256: string;
  artifact_sha256: string;
  table: string;
  target_type_id: Uuid;
  target_type_key: string;
  target_type_version: number;
  key: string[];
  fields: MappingField[];
  relationships: MappingRelationship[];
  on_duplicate: MappingIr['on_duplicate'];
  unmatched_relation: MappingIr['unmatched_relation'];
  /** Source columns of the table not used by any field, relationship or arg. */
  unmapped_columns: string[];
}

/** Result of applying a compiled plan to one source row. Pure and deterministic. */
export interface AppliedRow {
  /** Mapped data when errors is empty. */
  data: Record<string, unknown>;
  /** Business key values in plan.key order (after transforms), or null if any key part is empty. */
  key: string[] | null;
  relations: Array<{ relation_type: string; target_type: string; lookup_field: string; lookup_value: string; on_missing: 'quarantine' | 'reject' }>;
  /** All row errors (a row has one disposition with every error listed, F12). */
  errors: Array<{ error_code: string; field: string; remediation: string }>;
  /** Warning codes for this row, one entry per cell (FORMULA_LIKE_VALUE counts cells). */
  warnings: string[];
}

export type ImportTargetType = Pick<ObjectType, 'id' | 'key' | 'version' | 'schema_json' | 'status'>;
