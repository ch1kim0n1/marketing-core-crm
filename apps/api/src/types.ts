import type { AuditEvent } from '@bc/contracts';

// Wire shapes mirroring packages/contracts/openapi.json. The generated types use
// Record<string, never> for free-form objects, so the API keeps precise local
// types and validates every request body at runtime.
export interface ApiObjectType {
  readonly id: string;
  readonly key: string;
  readonly version: number;
  readonly schema_json: Record<string, unknown>;
  readonly status: 'draft' | 'published' | 'retired';
}

export interface ApiObjectRecord {
  readonly id: string;
  readonly type_id: string;
  readonly data: Record<string, unknown>;
  readonly version: number;
  readonly source_ref: Record<string, unknown> | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ApiRelation {
  readonly id: string;
  readonly relation_type_id: string;
  readonly source_id: string;
  readonly target_id: string;
  readonly created_at: string;
}

export interface ApiAuditEvent {
  readonly id: string;
  readonly capability: string;
  readonly target_type: string;
  readonly target_id: string | null;
  readonly request_id: string;
  readonly outcome: string;
  readonly created_at: string;
}

export function toApiObjectType(type: {
  id: string;
  key: string;
  version: number;
  schema_json: Record<string, unknown>;
  status: 'draft' | 'published' | 'retired';
}): ApiObjectType {
  return {
    id: type.id,
    key: type.key,
    version: type.version,
    schema_json: type.schema_json,
    status: type.status,
  };
}

export function toApiObjectRecord(record: {
  id: string;
  type_id: string;
  data: Record<string, unknown>;
  version: number;
  source_ref: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
}): ApiObjectRecord {
  return {
    id: record.id,
    type_id: record.type_id,
    data: record.data,
    version: record.version,
    source_ref: record.source_ref,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

export function toApiRelation(relation: {
  id: string;
  relation_type_id: string;
  source_id: string;
  target_id: string;
  created_at: string;
}): ApiRelation {
  return {
    id: relation.id,
    relation_type_id: relation.relation_type_id,
    source_id: relation.source_id,
    target_id: relation.target_id,
    created_at: relation.created_at,
  };
}

export function toApiAuditEvent(event: AuditEvent): ApiAuditEvent {
  return {
    id: event.id,
    capability: event.capability,
    target_type: event.target_type,
    target_id: event.target_id,
    request_id: event.request_id,
    outcome: event.outcome,
    created_at: event.created_at,
  };
}

// Import wire shapes from packages/contracts/openapi.json (ImportStatus,
// MappingRevision, Validation, ImportApproval, ImportExecution, Reconciliation,
// RejectedRow, ImportCreated).
export interface ApiImportCreated {
  readonly import_id: string;
  readonly upload_url: string;
  readonly expires_at: string;
}

export interface ApiImportStatus {
  readonly id: string;
  readonly artifact_id: string;
  readonly state: string;
  readonly job_revision: number;
  readonly current_mapping_revision: number;
  readonly stage_progress: number;
  readonly counts: Record<string, number>;
  readonly errors?: readonly Record<string, unknown>[];
  readonly filename?: string;
  readonly warnings: readonly string[];
  readonly prior_import_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ApiMappingRevision {
  readonly id: string;
  readonly revision: number;
  readonly mapping_ir: Record<string, unknown>;
  readonly mapping_hash: string;
  readonly created_at: string;
}

export interface ApiImportApproval {
  readonly id: string;
  readonly expires_at: string;
  readonly approval_token: string;
}

export interface ApiImportExecution {
  readonly job_id: string;
  readonly state: string;
  readonly job_revision: number;
}

export interface ApiValidation {
  readonly id: string;
  readonly validation_hash: string;
  readonly status: string;
  readonly parsed: number;
  readonly valid: number;
  readonly quarantined: number;
  readonly skipped: number;
  readonly unresolved_relations: number;
  readonly warnings: readonly string[];
  readonly errors: readonly Record<string, unknown>[];
  readonly warning_counts?: Record<string, number>;
  readonly unmapped_columns?: readonly string[];
}

export interface ApiReconciliation {
  readonly import_id: string;
  readonly parsed: number;
  readonly imported: number;
  readonly quarantined: number;
  readonly explicitly_skipped: number;
  readonly relations_created: number;
  readonly unresolved_relations: number;
  readonly complete: boolean;
}

export interface ApiRejectedRow {
  readonly table_key: string;
  readonly row_number: number;
  readonly error_code: string;
  readonly remediation: string;
  readonly source_row_key: string;
}
