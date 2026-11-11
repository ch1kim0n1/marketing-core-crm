import type {
  AuditEvent,
  CustomFieldKind,
  WorkspaceMember,
} from '@bc/contracts';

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
  readonly actor_id: string | null;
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
    actor_id: event.actor_id,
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

// CRM wire shapes from packages/contracts/openapi.json (Pipeline, Segment,
// CrmView, Metric). The CRM objects are generic object records; these shapes
// project only the fields each schema allows.
export interface ApiPipelineStage {
  readonly key: string;
  readonly name: string;
  readonly position: number;
}

export interface ApiPipeline {
  readonly id: string;
  readonly name: string;
  readonly stages: readonly ApiPipelineStage[];
}

export interface ApiSegment {
  readonly id: string;
  readonly name: string;
  readonly filter_ast: Record<string, unknown>;
  readonly member_count: number;
}

export interface ApiCrmView {
  readonly id: string;
  readonly type: string;
  readonly filter_ast: Record<string, unknown>;
  readonly sort: readonly Record<string, unknown>[];
  readonly columns: readonly string[];
}

export interface ApiMetric {
  readonly key: string;
  readonly value: number | null;
  readonly unit: 'count' | 'minor_currency';
  readonly window: string;
  readonly timezone: string;
  readonly freshness_at: string;
  readonly definition: string;
  readonly source_coverage: number;
}

export function toApiPipeline(record: {
  id: string;
  data: Record<string, unknown>;
}): ApiPipeline {
  const stages = Array.isArray(record.data.stages) ? record.data.stages : [];
  return {
    id: record.id,
    name: typeof record.data.name === 'string' ? record.data.name : '',
    stages: stages
      .filter(isPlainRecord)
      .map((stage) => ({
        key: typeof stage.key === 'string' ? stage.key : '',
        name: typeof stage.name === 'string' ? stage.name : '',
        position: typeof stage.position === 'number' ? stage.position : 0,
      }))
      .sort((a, b) => a.position - b.position),
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function toApiSegment(
  record: { id: string; data: Record<string, unknown> },
  memberCount: number,
): ApiSegment {
  return {
    id: record.id,
    name: typeof record.data.name === 'string' ? record.data.name : '',
    filter_ast: isPlainRecord(record.data.filter_ast) ? record.data.filter_ast : {},
    member_count: memberCount,
  };
}

export function toApiCrmView(record: {
  id: string;
  data: Record<string, unknown>;
}): ApiCrmView {
  const sort = Array.isArray(record.data.sort) ? record.data.sort : [];
  const columns = Array.isArray(record.data.columns) ? record.data.columns : [];
  return {
    id: record.id,
    type: typeof record.data.type === 'string' ? record.data.type : '',
    filter_ast: isPlainRecord(record.data.filter_ast) ? record.data.filter_ast : {},
    sort: sort.filter(isPlainRecord),
    columns: columns.filter((column): column is string => typeof column === 'string'),
  };
}

// M6 wire shapes from packages/contracts/openapi.json (AssistantAnswer,
// ExportJob, WorkspaceMember).
export interface ApiAssistantCitation {
  readonly object_id: string;
  readonly object_type: string;
  readonly fields: readonly string[];
  readonly snippet?: string;
}

export interface ApiAssistantAnswer {
  readonly answer: string;
  readonly abstained: boolean;
  readonly abstain_reason?: 'no_evidence' | 'contradictory' | 'model_unavailable' | 'rate_limited' | 'blocked';
  readonly citations: readonly ApiAssistantCitation[];
  readonly queried_at: string;
}

export interface ApiExportJob {
  readonly id: string;
  readonly state: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';
  readonly download_url: string | null;
  readonly checksum_sha256: string | null;
  readonly expires_at: string | null;
}

export interface ApiWorkspaceMember {
  readonly principal_id: string;
  readonly role: string;
  readonly role_id: string;
  readonly email: string | null;
  readonly capabilities: readonly string[];
  readonly created_at: string;
}

export function toApiWorkspaceMember(member: WorkspaceMember): ApiWorkspaceMember {
  return {
    principal_id: member.principal_id,
    role: member.role,
    role_id: member.role_id,
    email: member.email,
    capabilities: [...new Set(member.capabilities)].sort(),
    created_at: member.created_at,
  };
}

// M10 wire shapes from packages/contracts/openapi.json (ObjectHistory,
// ObjectLineage, ObjectGraph, CustomField, ApiKey, Webhook, ModelKeyStatus).
export interface ApiFieldChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ApiObjectHistoryEntry {
  readonly version: number;
  readonly change: 'created' | 'updated' | 'archived' | 'restored' | 'snapshot';
  readonly actor_id: string | null;
  readonly created_at: string;
  readonly changes: readonly ApiFieldChange[];
}

export interface ApiObjectHistory {
  readonly object_id: string;
  readonly entries: readonly ApiObjectHistoryEntry[];
  readonly complete: boolean;
}

export interface ApiLineageSource {
  readonly import_id: string;
  readonly filename: string;
  readonly artifact_sha256: string;
  readonly table_key: string;
  readonly row_number: number;
  readonly mapping_revision: number;
  readonly imported_at: string;
}

export interface ApiLineageField {
  readonly field: string;
  readonly source_column: string | null;
  readonly source_value: unknown;
  readonly imported_value: unknown;
  readonly current_value: unknown;
  readonly changed_since_import: boolean;
  readonly last_changed_at: string | null;
  readonly last_changed_by: string | null;
}

export interface ApiObjectLineage {
  readonly object_id: string;
  readonly source: ApiLineageSource | null;
  readonly fields: readonly ApiLineageField[];
}

export interface ApiGraphNode {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly depth: number;
}

export interface ApiGraphEdge {
  readonly id: string;
  readonly relation_type: string;
  readonly source_id: string;
  readonly target_id: string;
}

export interface ApiObjectGraph {
  readonly root_id: string;
  readonly nodes: readonly ApiGraphNode[];
  readonly edges: readonly ApiGraphEdge[];
  readonly truncated: boolean;
}

export interface ApiCustomField {
  readonly property: string;
  readonly label: string;
  readonly kind: CustomFieldKind;
  readonly options?: readonly string[];
  readonly archived: boolean;
}

export interface ApiCustomFieldCreated {
  readonly field: ApiCustomField;
  readonly type_id: string;
  readonly type_version: number;
}

export interface ApiApiKey {
  readonly id: string;
  readonly name: string;
  readonly prefix: string;
  readonly scope: 'read' | 'write';
  readonly created_by: string;
  readonly created_at: string;
  readonly last_used_at: string | null;
  readonly revoked_at: string | null;
}

export interface ApiApiKeyCreated extends ApiApiKey {
  readonly secret: string;
}

export interface ApiWebhookDelivery {
  readonly id: string;
  readonly endpoint_id: string;
  readonly event_type: string;
  readonly status: 'pending' | 'delivered' | 'failed';
  readonly attempts: number;
  readonly last_http_status: number | null;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly delivered_at: string | null;
}

export interface ApiWebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly event_types: readonly string[];
  readonly active: boolean;
  readonly created_at: string;
  readonly last_delivery: {
    readonly status: 'pending' | 'delivered' | 'failed';
    readonly http_status: number | null;
    readonly at: string;
  } | null;
}

export interface ApiWebhookCreated extends ApiWebhookEndpoint {
  readonly signing_secret: string;
}

export interface ApiModelKeyStatus {
  readonly source: 'workspace' | 'server' | 'none';
  readonly provider: 'openai' | null;
  readonly model: string | null;
  readonly last4: string | null;
  readonly updated_at: string | null;
  readonly terms_accepted_at: string | null;
}

// M11a wire shapes from packages/contracts/openapi.json (contract v13):
// roles, member changes, invitations, workspace delete, AI settings,
// retention policy.
export interface ApiRole {
  readonly id: string;
  readonly name: 'owner' | 'admin' | 'member' | 'viewer';
  readonly capabilities: readonly string[];
}

export interface ApiWorkspaceInvitation {
  readonly id: string;
  readonly email: string;
  readonly role_id: string;
  readonly role: string;
  readonly status: 'pending' | 'expired';
  readonly created_by: string;
  readonly created_at: string;
  readonly expires_at: string;
}

export interface ApiInvitation {
  readonly id: string;
  readonly expires_at: string;
  readonly role_id: string;
  readonly accept_url: string;
}

export interface ApiInvitationAccepted {
  readonly workspace_id: string;
  readonly role: string;
}

export interface ApiInvitationRevoked {
  readonly id: string;
  readonly revoked: boolean;
}

export interface ApiMemberRemoved {
  readonly principal_id: string;
  readonly removed: boolean;
  readonly api_keys_revoked: number;
  readonly webhooks_deactivated: number;
}

export interface ApiWorkspaceDeleted {
  readonly id: string;
  readonly deleted_at: string;
  readonly purge_after: string;
}

export interface ApiAiSettings {
  readonly ai_enabled: boolean;
  readonly terms_accepted_at: string | null;
}

export interface ApiRetentionPolicy {
  readonly upload_days: number;
  readonly audit_days: number;
  readonly purge_days: number;
  readonly uploads_pending_removal: number;
  readonly oldest_upload_at: string | null;
}

// M11b wire shapes from packages/contracts/openapi.json (contract v14):
// governed agent plans, step views, action log, delegation authority and the
// management summary.
export interface ApiAgentStepChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

export interface ApiAgentStepPreview {
  readonly summary: string;
  readonly changes: readonly ApiAgentStepChange[];
}

export interface ApiAgentStepOutcome {
  readonly state: 'done' | 'failed' | 'undone' | 'skipped';
  readonly result: Record<string, unknown>;
}

export interface ApiAgentStepView {
  readonly step: number;
  readonly type: string;
  readonly input: Record<string, unknown>;
  readonly preview: ApiAgentStepPreview;
  readonly outcome: ApiAgentStepOutcome | null;
}

export interface ApiAgentPlan {
  readonly id: string;
  readonly title: string;
  readonly source: 'api' | 'assistant';
  readonly state: string;
  readonly principal_id: string;
  readonly steps: readonly ApiAgentStepView[];
  readonly plan_hash: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly reject_reason: string | null;
  readonly auto: boolean;
  readonly execution_error: string | null;
  readonly undone_at: string | null;
}

export interface ApiActionLogEntry {
  readonly id: string;
  readonly at: string;
  readonly event: 'proposed' | 'executed' | 'failed' | 'rejected' | 'undone';
  readonly plan_id: string;
  readonly title: string;
  readonly source: 'api' | 'assistant';
  readonly actor_id: string | null;
  readonly actor_role: string | null;
  readonly actor_email: string | null;
  readonly step_count: number;
  readonly objects: readonly { id: string; step: string }[];
  readonly auto: boolean;
}

export interface ApiAgentAuthorityRule {
  readonly mode: 'approve' | 'auto' | 'never';
  readonly daily_limit?: number;
}

export type ApiAgentAuthority = Partial<
  Record<'object.create' | 'object.update' | 'deal.move_stage' | 'relation.create', ApiAgentAuthorityRule>
>;

export interface ApiManagementSummary {
  readonly since: string;
  readonly days: number;
  readonly people: readonly {
    principal_id: string;
    role: string;
    email: string | null;
    actions: number;
    last_active_at: string | null;
  }[];
  readonly agent: {
    pending: number;
    proposed: number;
    executed: number;
    failed: number;
    rejected: number;
    auto_steps: number;
  };
  readonly imports: { running: number; completed: number; failed: number };
  readonly records: { created: number; updated: number; archived: number };
  readonly recent: readonly {
    at: string;
    actor_id: string | null;
    capability: string;
    target_type: string;
    outcome: string;
  }[];
}

export function toApiAgentPlan(
  record: {
    id: string;
    title: string;
    source: 'api' | 'assistant';
    state: string;
    principal_id: string;
    steps: readonly Record<string, unknown>[];
    plan_hash: string;
    created_at: string;
    expires_at: string;
    decided_at: string | null;
    decided_by: string | null;
    reject_reason: string | null;
    auto: boolean;
    execution: { finished_at: string | null; error: string | null; undone_at: string | null; steps: readonly unknown[] } | null;
  },
  stepViews: readonly ApiAgentStepView[],
): ApiAgentPlan {
  return {
    id: record.id,
    title: record.title,
    source: record.source,
    state: record.state,
    principal_id: record.principal_id,
    steps: stepViews,
    plan_hash: record.plan_hash,
    created_at: record.created_at,
    expires_at: record.expires_at,
    decided_at: record.decided_at,
    decided_by: record.decided_by,
    reject_reason: record.reject_reason,
    auto: record.auto,
    execution_error: record.execution?.error ?? null,
    undone_at: record.execution?.undone_at ?? null,
  };
}
