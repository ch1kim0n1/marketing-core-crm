// Domain ports shared by @bc/db (implements), @bc/api and @bc/import-worker (consume).
// Owned by the orchestrator. Lanes must not edit this file; mail the orchestrator instead.
// Names follow engineering/canonical-contracts.md.

export type Uuid = string;

/** Verified request context. tenantId comes from authenticated membership, never from a request body. */
export interface TenantContext {
  readonly tenantId: Uuid;
  readonly principalId: Uuid;
  readonly requestId: string;
  readonly capabilities: ReadonlySet<Capability>;
  /** M10: set only when the caller used a customer API key. 'read' keys may use object:read and audit:read only. */
  readonly keyScope?: 'read' | 'write';
}

export type Capability =
  | 'schema:write'
  | 'object:read'
  | 'object:create'
  | 'object:update'
  | 'object:archive'
  | 'relation:create'
  | 'import:create'
  | 'import:approve'
  | 'import:execute'
  | 'audit:read'
  | 'agent:plan'
  | 'agent:execute'
  /** M10: API keys, webhooks, model key. Never usable through an API key. */
  | 'workspace:admin'
  /** M11: owner only. Delete the workspace, grant or remove the owner role. Never usable through an API key. */
  | 'workspace:owner';

/** Opaque handle for one tenant-scoped database transaction (SET LOCAL app.tenant_id already applied). */
export interface TenantTx {
  readonly tenantId: Uuid;
}

export interface UnitOfWork {
  /** Opens a transaction, sets app.tenant_id, re-checks principal + membership under RLS, runs fn, commits. */
  withTenant<T>(ctx: TenantContext, fn: (tx: TenantTx) => Promise<T>): Promise<T>;
}

export interface ObjectRecord {
  id: Uuid;
  tenant_id: Uuid;
  type_id: Uuid;
  data: Record<string, unknown>;
  version: number;
  source_ref: Record<string, unknown> | null;
  created_at: string; // RFC3339 UTC
  updated_at: string;
  deleted_at: string | null;
}

export interface ObjectType {
  id: Uuid;
  key: string;
  version: number;
  schema_json: Record<string, unknown>;
  status: 'draft' | 'published' | 'retired';
}

export interface Relation {
  id: Uuid;
  relation_type_id: Uuid;
  source_id: Uuid;
  target_id: Uuid;
  created_at: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export interface ObjectTypeRepository {
  createDraft(tx: TenantTx, input: { key: string; schema_json: Record<string, unknown> }): Promise<ObjectType>;
  /** Fails with VERSION_CONFLICT on stale expectedVersion. Published versions are immutable. */
  publish(tx: TenantTx, id: Uuid, expectedVersion: number): Promise<ObjectType>;
  getById(tx: TenantTx, id: Uuid): Promise<ObjectType | null>;
  getPublished(tx: TenantTx, key: string, version: number): Promise<ObjectType | null>;
  listPublished(tx: TenantTx): Promise<ObjectType[]>;
  /** status omitted = all statuses. */
  list(tx: TenantTx, query: { status?: ObjectType['status'] }): Promise<ObjectType[]>;
}

export interface ObjectRepository {
  /** Validates data against the published type schema. Writes object + audit_events + outbox_events atomically. */
  create(
    tx: TenantTx,
    input: { type_id: Uuid; data: Record<string, unknown>; source_ref?: Record<string, unknown> },
  ): Promise<ObjectRecord>;
  get(tx: TenantTx, id: Uuid): Promise<ObjectRecord | null>;
  /** limit 1..100 (default 50), cursor opaque. Stable order: created_at, id. type_id omitted = all types. Archived rows excluded. */
  list(
    tx: TenantTx,
    query: { type_id?: Uuid; filter?: FilterAst; cursor?: string; limit?: number },
  ): Promise<Page<ObjectRecord>>;
  /** Shallow merge patch. VERSION_CONFLICT if expectedVersion != current. */
  update(tx: TenantTx, id: Uuid, input: { expectedVersion: number; patch: Record<string, unknown> }): Promise<ObjectRecord>;
  /** Soft delete. VERSION_CONFLICT on stale version. */
  archive(tx: TenantTx, id: Uuid, expectedVersion: number): Promise<ObjectRecord>;
  /** Number of non-archived objects of the type matching the filter (v8). */
  count(tx: TenantTx, query: { type_id: Uuid; filter?: FilterAst }): Promise<number>;
  /**
   * Group non-archived objects of one type by a top-level data field (v8). key is the
   * field's text value, null when the field is absent. sum is the numeric sum of sum_field
   * over the group (null when sum_field is omitted or no row has it). Field names follow
   * the FilterClause pattern. Ordered by key ascending, nulls last. Parameterized SQL only.
   */
  aggregate(
    tx: TenantTx,
    query: { type_id: Uuid; group_by: string; sum_field?: string; filter?: FilterAst },
  ): Promise<Array<{ key: string | null; count: number; sum: number | null }>>;
}

export interface WorkspaceMember {
  principal_id: Uuid;
  role: string;
  /** Capability strings granted through the role, sorted. '*' means all. */
  capabilities: string[];
  created_at: string;
  /** M11: the role's id, for changing it. */
  role_id: Uuid;
  /** M11: email of the accepted invitation, null for people who created the workspace. */
  email: string | null;
}

/** Read-only view of who has access to the tenant (v9). */
export interface AccessReader {
  listMembers(tx: TenantTx): Promise<WorkspaceMember[]>;
}

/** Per-person interface settings (v10). Own row only; no capability needed beyond membership. */
export interface Preferences {
  tour_seen_at: string | null;
  theme: 'light' | 'dark' | null;
  text_size: 'normal' | 'large' | 'xlarge' | null;
}

export interface PreferencesPatch {
  /** true stamps tour_seen_at now, false clears it (replay the tour). */
  tour_seen?: boolean;
  theme?: 'light' | 'dark' | null;
  text_size?: 'normal' | 'large' | 'xlarge' | null;
}

export interface PreferencesRepository {
  get(tx: TenantTx, principalId: Uuid): Promise<Preferences>;
  update(tx: TenantTx, principalId: Uuid, patch: PreferencesPatch): Promise<Preferences>;
}

export interface ImportSummary {
  id: Uuid;
  state: string;
  filename: string;
  size_bytes: number;
  created_at: string;
  updated_at: string;
  /** Present once the import was rolled back. */
  rolled_back_at: string | null;
}

export interface ImportRollbackResult {
  import_id: Uuid;
  /** Records archived by this rollback. */
  archived: number;
  /** Records left alone because someone changed them after the import. */
  kept: number;
  rolled_back_at: string;
}

/** Recovery and history (v10.1): list imports, undo one archive, roll back a whole import. */
export interface RecoveryRepository {
  /** Newest first, at most `limit` (max 50). */
  listImports(tx: TenantTx, limit: number): Promise<ImportSummary[]>;
  /** Un-archives an object. Idempotent on an active object. NOT_FOUND if it never existed. */
  restoreObject(tx: TenantTx, id: Uuid): Promise<ObjectRecord>;
  /**
   * Archives records created by a COMPLETE import that are still at version 1 (unchanged).
   * Records edited since are kept and counted. One audit event for the whole rollback.
   * Errors: NOT_FOUND, INVALID_IMPORT_STATE (not COMPLETE). A second call returns the first result.
   */
  rollbackImport(tx: TenantTx, importId: Uuid): Promise<ImportRollbackResult>;
}

/** A workspace as the signed-in person sees it (contract v11). */
export interface WorkspaceRecord {
  id: Uuid;
  name: string;
  created_at: string;
}

/**
 * Names and creates workspaces. Not tenant scoped: listing starts from ids the private
 * directory returned for the verified identity, and creation provisions a new tenant with the
 * caller as owner in one transaction (v11).
 */
export interface WorkspaceProvisioner {
  describe(ids: readonly Uuid[]): Promise<WorkspaceRecord[]>;
  /** ownerSubject is the identity_key (hash of issuer and sub), never a raw sub. */
  create(ownerSubject: string, name: string): Promise<WorkspaceRecord>;
}

export interface RelationRepository {
  /** Enforces relation type endpoints and cardinality; writes audit + outbox atomically. */
  create(tx: TenantTx, input: { relation_type_id: Uuid; source_id: Uuid; target_id: Uuid }): Promise<Relation>;
  /** Returns the relation as it was before deletion. NOT_FOUND if absent. */
  delete(tx: TenantTx, id: Uuid): Promise<Relation>;
  /** Relations where the object is source or target, newest first, at most 200. Archived endpoints excluded. */
  listForObject(tx: TenantTx, objectId: Uuid): Promise<Relation[]>;
}

/** Typed filter over ObjectRecord.data fields. Compiled to parameterized SQL only; never interpolated. */
export interface FilterAst {
  op: 'and' | 'or';
  clauses: Array<FilterClause | FilterAst>;
}
export interface FilterClause {
  /** Top-level key of ObjectRecord.data, [a-z_][a-z0-9_]{0,62}. */
  field: string;
  cmp: 'eq' | 'neq' | 'contains' | 'gt' | 'gte' | 'lt' | 'lte' | 'is_null' | 'not_null';
  value?: string | number | boolean | null;
}

export interface AuditEvent {
  id: Uuid;
  actor_id: Uuid | null;
  capability: string;
  target_type: string;
  target_id: Uuid | null;
  request_id: string;
  outcome: string;
  created_at: string;
}

export interface AuditReader {
  /** Requires audit:read at the API layer. limit 1..100. Newest first. */
  list(tx: TenantTx, query: { resource_id?: Uuid; cursor?: string; limit?: number }): Promise<Page<AuditEvent>>;
}

export interface IdempotencyStore {
  /** Returns the stored response for (tenant, principal, operation, key) or null. IDEMPOTENCY_CONFLICT if payload hash differs. */
  lookup(tx: TenantTx, k: IdempotencyKey): Promise<StoredResponse | null>;
  save(tx: TenantTx, k: IdempotencyKey, response: StoredResponse): Promise<void>;
}
export interface IdempotencyKey {
  principalId: Uuid;
  operation: string;
  key: string;
  payloadSha256: string;
}
export interface StoredResponse {
  status: number;
  body: unknown;
}

export interface Authorizer {
  /** Throws FORBIDDEN when the context lacks the capability for the resource type. */
  require(ctx: TenantContext, capability: Capability, resourceType: string): void;
}

export type DomainErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOT_FOUND'
  | 'FORBIDDEN'
  | 'UNAUTHENTICATED'
  | 'VERSION_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_IMPORT_STATE'
  /** M10: HTTP 429. */
  | 'RATE_LIMITED'
  /** M10: HTTP 503, a server feature is not configured (for example no secret storage key). */
  | 'NOT_CONFIGURED'
  /** M11: HTTP 403, an admin turned AI off for the workspace. */
  | 'AI_DISABLED'
  /** M11: HTTP 409, the request is valid but conflicts with current state (last owner, duplicate pending invitation). */
  | 'CONFLICT';

/** API maps: VALIDATION_ERROR 400, UNAUTHENTICATED 401, FORBIDDEN 403, AI_DISABLED 403, NOT_FOUND 404, RATE_LIMITED 429, NOT_CONFIGURED 503, the rest 409. */
export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly details: Array<{ path: string; reason: string }> | undefined;
  constructor(code: DomainErrorCode, message: string, details?: Array<{ path: string; reason: string }>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------- M10 (contract v12)

/** One stored version of an object (object_versions). */
export interface ObjectVersion {
  object_id: Uuid;
  version: number;
  data: Record<string, unknown>;
  change: 'created' | 'updated' | 'archived' | 'restored' | 'snapshot';
  actor_id: Uuid | null;
  created_at: string;
}

/** Where an imported object came from (source_row_lineage + staging_rows + import_jobs + mapping_revisions). */
export interface ObjectLineage {
  import_id: Uuid;
  filename: string;
  artifact_sha256: string;
  table_key: string;
  row_number: number;
  mapping_revision: number;
  imported_at: string;
  /** target field -> source column, as stored in source_row_lineage.field_sources. */
  field_sources: Record<string, string>;
  /** Raw source row (staging_rows.payload at import time). */
  source_row: Record<string, unknown>;
}

export interface HistoryRepository {
  /** Newest first, at most `limit` (1..200). Empty when the object has no stored versions. NOT_FOUND if the object never existed in this tenant. */
  listVersions(tx: TenantTx, objectId: Uuid, limit: number): Promise<ObjectVersion[]>;
  /** null when the object was not created by an import. NOT_FOUND if the object never existed in this tenant. */
  lineage(tx: TenantTx, objectId: Uuid): Promise<ObjectLineage | null>;
}

export type CustomFieldKind = 'text' | 'number' | 'date' | 'boolean' | 'select';

export interface CustomField {
  /** Property name in object data, always 'cf_' + the key the person chose. */
  property: string;
  label: string;
  kind: CustomFieldKind;
  /** select only. */
  options?: string[];
  /** M11: archived fields keep stored values and history, are hidden from forms and refuse new writes. */
  archived: boolean;
}

export interface CustomFieldRepository {
  /** Custom fields of the latest published version of the type key. NOT_FOUND for an unknown key. */
  list(tx: TenantTx, typeKey: string): Promise<CustomField[]>;
  /**
   * Publishes version n+1 of the type with one more optional property, moves every object of that
   * key to the new version (data unchanged), writes one audit event and returns the new type.
   * VALIDATION_ERROR: key not allowed, property exists, 30 custom fields already. NOT_FOUND: unknown key.
   */
  add(tx: TenantTx, typeKey: string, field: CustomField): Promise<ObjectType>;
}

export interface ApiKeyRecord {
  id: Uuid;
  name: string;
  /** 'bck_' + key_id, safe to show. */
  prefix: string;
  scope: 'read' | 'write';
  created_by: Uuid;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface ApiKeyRepository {
  /** Newest first, revoked included. */
  list(tx: TenantTx): Promise<ApiKeyRecord[]>;
  /** VALIDATION_ERROR when 10 unrevoked keys exist. principal = tx principal. */
  create(tx: TenantTx, input: { name: string; scope: 'read' | 'write'; key_id: string; secret_sha256: string }): Promise<ApiKeyRecord>;
  /** Sets revoked_at once; idempotent. NOT_FOUND for other tenants. */
  revoke(tx: TenantTx, id: Uuid): Promise<ApiKeyRecord>;
  touch(tx: TenantTx, keyId: string): Promise<void>;
}

/** Cross-tenant key lookup through auth_private.api_key_directory (bc_resolver role). */
export interface ApiKeyDirectory {
  find(keyId: string): Promise<{ tenant_id: Uuid; principal_id: Uuid; secret_sha256: string; scope: 'read' | 'write'; revoked_at: string | null } | null>;
}

export const WEBHOOK_EVENT_TYPES = [
  'object.created',
  'object.updated',
  'object.archived',
  'object.restored',
  'relation.created',
  'relation.deleted',
  'import.rolled_back',
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];

export interface WebhookEndpoint {
  id: Uuid;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: string;
  last_delivery: { status: WebhookDelivery['status']; http_status: number | null; at: string } | null;
}

export interface WebhookDelivery {
  id: Uuid;
  endpoint_id: Uuid;
  event_type: string;
  status: 'pending' | 'delivered' | 'failed';
  attempts: number;
  last_http_status: number | null;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface WebhookRepository {
  list(tx: TenantTx): Promise<WebhookEndpoint[]>;
  /** VALIDATION_ERROR when 5 endpoints exist. */
  create(tx: TenantTx, input: { url: string; event_types: string[]; signing_secret_sealed: string }): Promise<WebhookEndpoint>;
  update(tx: TenantTx, id: Uuid, patch: { active?: boolean; event_types?: string[] }): Promise<WebhookEndpoint>;
  delete(tx: TenantTx, id: Uuid): Promise<void>;
  /** Newest first, limit 1..100. NOT_FOUND for an unknown endpoint. */
  listDeliveries(tx: TenantTx, endpointId: Uuid, limit: number): Promise<WebhookDelivery[]>;
  /** Inserts a 'webhook.test' delivery {event_id: null, occurred_at, data: {test: true}} and queues it. */
  enqueueTest(tx: TenantTx, endpointId: Uuid): Promise<WebhookDelivery>;
}

/** Used by the dispatcher (worker). claim is cross-tenant over worker_private.webhook_queue; the rest run in the delivery's tenant tx. */
export interface WebhookDispatchStore {
  /**
   * Locks up to `limit` due queue rows for lockSecs (FOR UPDATE SKIP LOCKED) and returns their ids.
   * principal_id (v12.2) is the endpoint creator; the dispatcher opens the tenant transaction as that principal.
   */
  claim(limit: number, lockSecs: number): Promise<Array<{ delivery_id: Uuid; tenant_id: Uuid; principal_id: Uuid }>>;
  /** null when the delivery or its endpoint is gone or inactive (caller then calls finish with 'drop'). */
  load(tx: TenantTx, deliveryId: Uuid): Promise<{
    delivery: WebhookDelivery;
    payload: Record<string, unknown>;
    url: string;
    signing_secret_sealed: string;
  } | null>;
  /**
   * delivered: attempts+1, status delivered, delivered_at now, queue row deleted.
   * retry: attempts+1, last_http_status/last_error set, queue row available_at = now + retryAfterSecs, unlocked.
   * failed: attempts+1, status failed, queue row deleted. drop: queue row deleted only.
   */
  finish(tx: TenantTx, deliveryId: Uuid, outcome:
    | { kind: 'delivered'; http_status: number }
    | { kind: 'retry'; http_status: number | null; error: string; retryAfterSecs: number }
    | { kind: 'failed'; http_status: number | null; error: string }
    | { kind: 'drop' }): Promise<void>;
}

export interface WorkspaceModelSettings {
  provider: 'openai';
  model: string | null;
  last4: string;
  updated_at: string;
  /** M11: when the person confirmed their own provider's terms apply (set by setModel in the same statement). */
  terms_accepted_at: string | null;
}

export interface WorkspaceSettingsRepository {
  getModel(tx: TenantTx): Promise<(WorkspaceModelSettings & { key_sealed: string }) | null>;
  setModel(tx: TenantTx, input: { provider: 'openai'; model: string | null; key_sealed: string; last4: string }): Promise<WorkspaceModelSettings>;
  /** Idempotent. */
  clearModel(tx: TenantTx): Promise<void>;
}

/** v12.1: relation type id to key, for graph labels and exports. db exposes it as db.relationTypes. */
export interface RelationTypeReader {
  /** Every relation type of the tenant (any status), small list. */
  list(tx: TenantTx): Promise<Array<{ id: Uuid; key: string }>>;
}

// ---------------------------------------------------------------- M11a: members, invitations, lifecycle, retention (contract v13)

export type StandardRoleName = 'owner' | 'admin' | 'member' | 'viewer';

export interface RoleRecord {
  id: Uuid;
  name: StandardRoleName;
  /** Grant capability strings of the role, sorted. The owner role is ['*']. */
  capabilities: string[];
}

export interface MemberAdminRepository {
  /** The four standard roles of the workspace. */
  listRoles(tx: TenantTx): Promise<RoleRecord[]>;
  /**
   * Replaces the person's role (a person has exactly one role after this call). NOT_FOUND: unknown principal
   * or role. CONFLICT: the change would leave the workspace with no owner. FORBIDDEN: granting or removing
   * the owner role without workspace:owner (the caller's capabilities decide; the repository checks them).
   * One audit event with before and after role.
   */
  setRole(tx: TenantTx, principalId: Uuid, roleId: Uuid): Promise<WorkspaceMember>;
  /**
   * Deletes the person's memberships (the principal row stays: audit and records reference it), revokes the
   * API keys they created and deactivates the webhooks they created, all in one transaction with one audit
   * event. CONFLICT: the person is the last owner. NOT_FOUND: not a member. Idempotent is NOT required.
   */
  remove(tx: TenantTx, principalId: Uuid): Promise<{ api_keys_revoked: number; webhooks_deactivated: number }>;
}

export interface InvitationRecord {
  id: Uuid;
  email: string;
  role_id: Uuid;
  role: string;
  status: 'pending' | 'expired';
  created_by: Uuid;
  created_at: string;
  expires_at: string;
}

export interface InvitationRepository {
  /**
   * Creates a pending invitation. VALIDATION_ERROR: role is owner or unknown. CONFLICT: this email already has
   * a pending invitation, or 20 pending invitations exist. Writes one audit event. The caller already hashed
   * the token; the token itself is never stored.
   */
  create(
    tx: TenantTx,
    input: { email_normalized: string; role_id: Uuid; token_sha256: string; expires_at: string },
  ): Promise<{ id: Uuid; expires_at: string }>;
  /** Pending and expired (not accepted, not revoked), newest first, at most 100. */
  list(tx: TenantTx): Promise<InvitationRecord[]>;
  /** Idempotent: revoking a revoked invitation succeeds; an accepted one is CONFLICT; unknown is NOT_FOUND. */
  revoke(tx: TenantTx, id: Uuid): Promise<void>;
}

/** Resolver-role lookup (auth_private.invitation_directory). Returns null for unknown, closed or expired. */
export interface InvitationDirectory {
  find(tokenSha256: string): Promise<{ tenant_id: Uuid; invitation_id: Uuid } | null>;
}

/**
 * Runtime-pool operation outside any tenant unit of work (the person is not a member yet). One transaction:
 * sets the tenant context itself, re-reads the invitation under RLS (still pending, not expired, hash
 * matches), finds or creates the principal for the identity subject, inserts the membership, marks the
 * invitation accepted, writes an audit event. NOT_FOUND for every failure of the token (one answer).
 * FORBIDDEN when email is not null and differs from the invitation email (case-insensitive).
 * An existing member gets NOT_FOUND-free success only if already in that role; otherwise CONFLICT.
 */
export interface InvitationAcceptor {
  accept(input: {
    tenant_id: Uuid;
    token_sha256: string;
    /** identity_key (hash of issuer and sub), never a raw sub. */
    subject: string;
    email: string | null;
  }): Promise<{ workspace_id: Uuid; role: string }>;
}

export interface WorkspaceLifecycle {
  /**
   * Runs under the caller's tenant transaction. VALIDATION_ERROR when confirmName differs from the workspace
   * name (display_name, else slug). Sets status 'deleted', deleted_at now, purge_after now plus purgeDays,
   * writes one audit event. Idempotent: a second call returns the first answer. After commit every API path
   * (tenant unit of work, API key resolution, workspace listing) treats the tenant as absent.
   */
  softDelete(tx: TenantTx, input: { confirm_name: string; purge_days: number }): Promise<{ id: Uuid; deleted_at: string; purge_after: string }>;
}

export interface RetentionPolicyConfig {
  upload_days: number;
  audit_days: number;
  purge_days: number;
}

/** Tenant-scoped read for GET /v1/workspace/retention. */
export interface RetentionReader {
  status(tx: TenantTx, policy: RetentionPolicyConfig): Promise<{ uploads_pending_removal: number; oldest_upload_at: string | null }>;
}

/** Cross-tenant work of the retention job. Runs on the migrator connection in the worker, never in the API. */
export interface RetentionJobStore {
  /** Uploaded files not yet purged, older than the cutoff. */
  dueArtifacts(cutoff: Date, limit: number): Promise<Array<{ tenant_id: Uuid; artifact_id: Uuid; storage_key: string }>>;
  /** Sets purged_at (after the object was deleted from storage). Idempotent. */
  markArtifactPurged(tenantId: Uuid, artifactId: Uuid): Promise<void>;
  /** Imports not in a terminal state and not updated since the cutoff become CANCELLED with an audit event. Returns the count. */
  cancelStaleImports(cutoff: Date): Promise<number>;
  /** Deletes audit events older than the cutoff. Returns the count. */
  pruneAudit(cutoff: Date): Promise<number>;
  /** Calls public.purge_tenant for every deleted workspace past purge_after. Returns the count purged. */
  purgeDeletedWorkspaces(): Promise<number>;
}

export interface AiSettings {
  ai_enabled: boolean;
  terms_accepted_at: string | null;
}

/** Extends WorkspaceSettingsRepository (M10) with the M11 AI switch and consent. */
export interface WorkspaceAiSettingsRepository {
  getAi(tx: TenantTx): Promise<AiSettings>;
  /** Upserts the settings row. One audit event. */
  setAiEnabled(tx: TenantTx, enabled: boolean): Promise<AiSettings>;
  /** setModel records the consent: sets model_terms_accepted_at and _by in the same statement. clearModel clears both. */
}

/** Custom field edit (M11): label and archived only; the property name and kind never change. */
export interface CustomFieldEditor {
  /** Publishes version n+1 of the type; NOT_FOUND unknown field; VALIDATION_ERROR empty patch. Writes one audit event. */
  update(tx: TenantTx, typeKey: string, property: string, patch: { label?: string; archived?: boolean }): Promise<CustomField>;
}

// ---------------------------------------------------------------- M11b: governed AI workforce (contract v14)

/** Steps a plan may contain. Each maps to one existing audited repository write. Never archive, delete, email or schema. */
export type AgentStepType = 'object.create' | 'object.update' | 'deal.move_stage' | 'relation.create';

export const AGENT_STEP_TYPES: readonly AgentStepType[] = ['object.create', 'object.update', 'deal.move_stage', 'relation.create'];

export type AgentStep =
  | { type: 'object.create'; type_key: string; data: Record<string, unknown> }
  | { type: 'object.update'; object_id: Uuid; patch: Record<string, unknown>; expected_version: number }
  | { type: 'deal.move_stage'; object_id: Uuid; to_stage: string; expected_version: number }
  | { type: 'relation.create'; relation_type_key: string; source_id: Uuid; target_id: Uuid };

/** EXPIRED is reported on read for a PROPOSED plan past expires_at; it is never required to be stored. */
export type AgentPlanState = 'PROPOSED' | 'DONE' | 'FAILED' | 'REJECTED' | 'EXPIRED' | 'UNDONE';

/** What one step did, stored in agent_execution_steps.result so the plan can be undone. */
export interface AgentStepResult {
  /** create and update: the object. */
  object_id?: Uuid;
  relation_id?: Uuid;
  before_version?: number;
  after_version?: number;
  /** update and move: previous value of each patched field (null when the field did not exist). */
  before?: Record<string, unknown>;
  /** update and move: patched fields that did not exist before (restored by writing null). */
  absent?: string[];
  /** failed or skipped: short reason, no record values. */
  error?: string;
}

export interface AgentStepOutcome {
  step: number;
  type: AgentStepType;
  state: 'done' | 'failed' | 'undone' | 'skipped';
  result: AgentStepResult;
}

export interface AgentPlanRecord {
  id: Uuid;
  title: string;
  source: 'api' | 'assistant';
  state: AgentPlanState;
  /** The person (or API key creator) the plan was proposed for. */
  principal_id: Uuid;
  steps: AgentStep[];
  plan_hash: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by: Uuid | null;
  reject_reason: string | null;
  /** True when the plan ran at proposal time under a delegation rule. */
  auto: boolean;
  execution: { finished_at: string | null; error: string | null; undone_at: string | null; steps: AgentStepOutcome[] } | null;
}

export interface AgentPlanRepository {
  /** State PROPOSED. 50 open plans per workspace: CONFLICT beyond that. One audit event (capability agent:plan, outcome proposed). */
  create(
    tx: TenantTx,
    input: { title: string; source: 'api' | 'assistant'; steps: AgentStep[]; plan_hash: string; expires_at: string; auto: boolean },
  ): Promise<AgentPlanRecord>;
  get(tx: TenantTx, id: Uuid): Promise<AgentPlanRecord | null>;
  /** Newest first. principal_id limits to one person's plans. A PROPOSED plan past expires_at is returned with state EXPIRED. limit 1..100. */
  list(tx: TenantTx, query: { state?: AgentPlanState; principal_id?: Uuid; cursor?: string; limit?: number }): Promise<Page<AgentPlanRecord>>;
  /** Open (PROPOSED and not expired) plans, for the navigation badge. principal_id limits to one person. */
  pendingCount(tx: TenantTx, principalId?: Uuid): Promise<number>;
  /** CONFLICT unless PROPOSED and not expired. Audit outcome rejected. */
  reject(tx: TenantTx, id: Uuid, reason: string | null): Promise<AgentPlanRecord>;
  /**
   * Records the approval (agent_approvals with plan_hash), the execution and its steps, sets state DONE or FAILED,
   * decided_at and decided_by (the acting principal), one audit event (agent:execute, outcome executed or failed).
   * CONFLICT unless PROPOSED and not expired. For FAILED the caller opens a new transaction because the failed
   * execution's writes were rolled back; the steps list then holds the failed step and skipped ones.
   */
  recordExecution(tx: TenantTx, id: Uuid, input: { outcome: 'DONE' | 'FAILED'; error?: string; steps: AgentStepOutcome[] }): Promise<AgentPlanRecord>;
  /** Only for DONE and not yet undone (CONFLICT otherwise). Sets undone_at and undone_by, plan state UNDONE, step states, one audit event outcome undone. */
  recordUndo(tx: TenantTx, id: Uuid, steps: AgentStepOutcome[]): Promise<AgentPlanRecord>;
  /** Steps executed by auto plans today (UTC) of the given type, for the daily limit. */
  autoStepsToday(tx: TenantTx, type: AgentStepType): Promise<number>;
}

export type AgentMode = 'approve' | 'auto' | 'never';

export interface AgentAuthorityRule {
  mode: AgentMode;
  /** auto only: executed steps of this type per UTC day, 1..500, default 20. Beyond it the plan waits for approval. */
  daily_limit?: number;
}

/** A missing step type means mode approve. 'never' refuses plans containing that step type. */
export type AgentAuthority = Partial<Record<AgentStepType, AgentAuthorityRule>>;

export interface AgentAuthorityRepository {
  get(tx: TenantTx): Promise<AgentAuthority>;
  /** Replaces the whole object, upserting the workspace_settings row. One audit event. */
  set(tx: TenantTx, authority: AgentAuthority): Promise<AgentAuthority>;
}

export interface ActionLogEntry {
  /** plan id plus event, stable. */
  id: string;
  at: string;
  event: 'proposed' | 'executed' | 'failed' | 'rejected' | 'undone';
  plan_id: Uuid;
  title: string;
  source: 'api' | 'assistant';
  actor_id: Uuid | null;
  actor_role: string | null;
  /** Email of the actor's accepted invitation, null for workspace creators. */
  actor_email: string | null;
  step_count: number;
  /** At most 5 records touched, from the execution steps. */
  objects: Array<{ id: Uuid; step: AgentStepType }>;
  auto: boolean;
}

export interface AgentActionLogReader {
  /** Union of proposed (created_at, principal), executed, failed, rejected (decided_at, decided_by) and undone events, newest first, limit 1..100. */
  list(tx: TenantTx, query: { cursor?: string; limit?: number }): Promise<Page<ActionLogEntry>>;
}

export interface ManagementSummary {
  since: string;
  days: number;
  people: Array<{ principal_id: Uuid; role: string; email: string | null; actions: number; last_active_at: string | null }>;
  agent: { pending: number; proposed: number; executed: number; failed: number; rejected: number; auto_steps: number };
  imports: { running: number; completed: number; failed: number };
  records: { created: number; updated: number; archived: number };
  /** Newest 20 audit events (no record values). */
  recent: Array<{ at: string; actor_id: Uuid | null; capability: string; target_type: string; outcome: string }>;
}

export interface ManagementReader {
  /** days 1..90. Counts come from audit_events, agent_plans and import_jobs inside the window. */
  summary(tx: TenantTx, days: number): Promise<ManagementSummary>;
}
