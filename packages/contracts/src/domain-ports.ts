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
export type AgentStepType = 'object.create' | 'object.update' | 'deal.move_stage' | 'relation.create' | 'playbook.start';

export const AGENT_STEP_TYPES: readonly AgentStepType[] = ['object.create', 'object.update', 'deal.move_stage', 'relation.create', 'playbook.start'];

export type AgentStep =
  | { type: 'object.create'; type_key: string; data: Record<string, unknown> }
  | { type: 'object.update'; object_id: Uuid; patch: Record<string, unknown>; expected_version: number }
  | { type: 'deal.move_stage'; object_id: Uuid; to_stage: string; expected_version: number }
  | { type: 'relation.create'; relation_type_key: string; source_id: Uuid; target_id: Uuid }
  /** M11d: starts a playbook on a record. Undo cancels the run when nothing in it was ticked. */
  | { type: 'playbook.start'; playbook_key: string; object_id: Uuid };

/** EXPIRED is reported on read for a PROPOSED plan past expires_at; it is never required to be stored. */
export type AgentPlanState = 'PROPOSED' | 'DONE' | 'FAILED' | 'REJECTED' | 'EXPIRED' | 'UNDONE';

/** What one step did, stored in agent_execution_steps.result so the plan can be undone. */
export interface AgentStepResult {
  /** create and update: the object. */
  object_id?: Uuid;
  relation_id?: Uuid;
  before_version?: number;
  after_version?: number;
  /** playbook.start: the run that was started. */
  playbook_run_id?: Uuid;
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

// ---------------------------------------------------------------- M11c: connectors and readiness (contract v15)

export type ConnectorProvider = 'hubspot' | 'pipedrive';
export const CONNECTOR_PROVIDERS: readonly ConnectorProvider[] = ['hubspot', 'pipedrive'];

/** What clients may see. Never contains tokens. */
export interface ConnectorAccount {
  provider: ConnectorProvider;
  status: 'connected' | 'error' | 'disconnected';
  display_name: string | null;
  scopes: string[];
  connected_by: Uuid;
  connected_at: string;
  last_sync_at: string | null;
  last_sync_status: 'DONE' | 'FAILED' | null;
  last_error: string | null;
}

/** Sealed with @bc/domain sealSecret, purpose connector_token. Only the API callback and the worker read these. */
export interface ConnectorSecrets {
  access_token_sealed: string;
  refresh_token_sealed: string | null;
  token_expires_at: string | null;
  /** Pipedrive: the account's own API domain (https, host ends with .pipedrive.com). null for HubSpot. */
  api_base: string | null;
}

export interface ConnectorSyncRun {
  id: Uuid;
  provider: ConnectorProvider;
  state: 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';
  requested_by: Uuid;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  /** Per exported table: rows read and the import it created (null when no rows). Keys: contacts, companies, deals (HubSpot) or persons, organizations, deals (Pipedrive). */
  tables: Record<string, { rows: number; import_id: Uuid | null }>;
  /** Short plain reason, no record values, at most 200 characters. */
  error: string | null;
}

export interface ConnectorRepository {
  getAccount(tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorAccount | null>;
  listAccounts(tx: TenantTx): Promise<ConnectorAccount[]>;
  /** Stores the sha256 of a fresh state for the acting principal, valid until expires_at. */
  saveState(tx: TenantTx, input: { state_sha256: string; provider: ConnectorProvider; expires_at: string }): Promise<void>;
  /** Single use. Returns the provider when the state exists, is unused, unexpired and belongs to the acting principal in this tenant; marks it used. Otherwise null. */
  consumeState(tx: TenantTx, stateSha256: string): Promise<{ provider: ConnectorProvider } | null>;
  /** Creates or replaces the one account of the provider (status connected, last sync cleared). One audit event (capability workspace:admin, target_type connector_account). */
  upsertAccount(tx: TenantTx, provider: ConnectorProvider, input: { display_name: string | null; scopes: string[]; secrets: ConnectorSecrets }): Promise<ConnectorAccount>;
  /** Clears the sealed tokens, status disconnected. Returns the old secrets so the caller can revoke them at the provider, or null when there was no account. One audit event. */
  disconnect(tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorSecrets | null>;
  /** Worker and callback use. Null when no connected account. */
  getSecrets(tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorSecrets | null>;
  updateSecrets(tx: TenantTx, provider: ConnectorProvider, secrets: ConnectorSecrets): Promise<void>;
  /** QUEUED run plus a worker_private.connector_queue row for the acting principal, same transaction. NOT_FOUND without a connected account. CONFLICT when a run is already QUEUED or RUNNING. One audit event (import:create, target_type connector_sync). */
  createRun(tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorSyncRun>;
  listRuns(tx: TenantTx, provider: ConnectorProvider, limit: number): Promise<ConnectorSyncRun[]>;
  getRun(tx: TenantTx, id: Uuid): Promise<ConnectorSyncRun | null>;
  /** QUEUED to RUNNING. CONFLICT otherwise. */
  startRun(tx: TenantTx, id: Uuid): Promise<ConnectorSyncRun>;
  /** RUNNING to DONE or FAILED; sets finished_at, tables, error and the account's last_sync_* fields (a refresh failure also sets the account status error). */
  finishRun(tx: TenantTx, id: Uuid, input: { state: 'DONE' | 'FAILED'; tables: ConnectorSyncRun['tables']; error?: string; account_error?: boolean }): Promise<ConnectorSyncRun>;
}

/** Worker-side queue claim across tenants (same pattern as WebhookDispatchStore). Ids only. */
export interface ConnectorSyncQueue {
  /** Rows with available_at <= now and not locked, locked for lockSecs, attempts + 1. */
  claim(limit: number, lockSecs: number): Promise<Array<{ run_id: Uuid; tenant_id: Uuid; principal_id: Uuid; attempts: number }>>;
  /** Removes the row (run finished or abandoned). */
  done(runId: Uuid): Promise<void>;
  /** Unlocks the row and makes it available again after retryAfterSecs. */
  retry(runId: Uuid, retryAfterSecs: number): Promise<void>;
}

export type ReadinessExample = { id: Uuid; label: string };

/** Plain counts from SQL. The API turns these into levels (apps/api/src/diagnostics/score.ts). */
export interface ReadinessRaw {
  contacts: {
    total: number;
    with_name: number;
    with_email: number;
    valid_email: number;
    /** Contacts that share a lower-cased email with at least one other contact. */
    duplicate_email_rows: number;
    with_company: number;
    /** Name present and email present. */
    ready_for_questions: number;
  };
  deals: {
    total: number;
    /** Stage not final. Final = the tenant pipeline marks the stage as won or lost; without that mark, a key matching /won|lost|closed/i. */
    open: number;
    open_with_amount: number;
    open_with_close_date: number;
    /** Open deals whose record was not updated for 30 days. */
    open_stale_30d: number;
    with_contact: number;
    /** Title present and amount present. */
    ready_for_questions: number;
  };
  /** Contacts, companies and deals together. */
  records_total: number;
  records_touched_90d: number;
  members: { total: number; owners: number; managers: number };
  invitations_expired: number;
  /** Active API keys never used or not used for 90 days. */
  api_keys_idle: number;
  /** PROPOSED agent plans older than 3 days and not expired. */
  agent_plans_waiting_3d: number;
  ai_enabled: boolean;
  /** Up to 5 per list, newest first. Labels are record names or emails, shown only to people who may read records. */
  examples: {
    contacts_without_email: ReadinessExample[];
    duplicate_emails: ReadinessExample[];
    deals_without_amount: ReadinessExample[];
    stale_deals: ReadinessExample[];
    contacts_without_company: ReadinessExample[];
    deals_without_contact: ReadinessExample[];
  };
}

export interface DiagnosticSnapshot {
  id: Uuid;
  created_at: string;
  created_by: Uuid;
  overall_level: number | null;
  /** Area key to level (null when the area had no data). */
  areas: Record<string, number | null>;
}

export interface DiagnosticsRepository {
  /** Read-only, parameterized, tenant scoped. now is passed in so tests are deterministic. */
  collect(tx: TenantTx, now: Date): Promise<ReadinessRaw>;
  saveSnapshot(tx: TenantTx, input: { overall_level: number | null; areas: Record<string, number | null> }): Promise<DiagnosticSnapshot>;
  /** Newest first, limit 1..50. */
  listSnapshots(tx: TenantTx, limit: number): Promise<DiagnosticSnapshot[]>;
}

// ---------------------------------------------------------------- M11d: one-click setup and playbooks (contract v16)

export type SetupItemStatus = 'working' | 'needs_review' | 'complete' | 'failed' | 'undone';

export interface SetupItem {
  import_id: Uuid;
  /** File name, or "HubSpot contacts" style for connector imports. */
  label: string;
  source: 'file' | 'hubspot' | 'pipedrive';
  status: SetupItemStatus;
  /** Plain reasons a person is needed, empty unless status is needs_review or failed. At most 5, each at most 200 characters, no record values. */
  reasons: string[];
  /** Records created when complete, else null. */
  records: number | null;
  /** Things worth knowing that did not stop the import, for example columns left out. At most 5, each at most 200 characters, no record values. */
  notes: string[];
}

export type SetupRunState = 'RUNNING' | 'NEEDS_REVIEW' | 'DONE' | 'FAILED' | 'UNDONE';

export interface SetupRun {
  id: Uuid;
  state: SetupRunState;
  created_by: Uuid;
  created_at: string;
  finished_at: string | null;
  undone_at: string | null;
  items: SetupItem[];
  /** Set when the run reaches DONE or NEEDS_REVIEW with at least one complete import. */
  summary: { records_by_type: Record<string, number>; imports_complete: number; imports_total: number } | null;
}

export interface SetupRepository {
  /**
   * Creates a RUNNING run for 1 to 10 imports plus a worker_private.setup_queue row for the acting principal, same
   * transaction. NOT_FOUND: an import is not in this workspace. CONFLICT: an import already belongs to a run
   * (setup_run_imports primary key) or is CANCELLED, FAILED or already COMPLETE. One audit event (capability
   * import:create, target_type setup_run, outcome started).
   */
  create(tx: TenantTx, items: Array<{ import_id: Uuid; label: string; source: SetupItem['source'] }>): Promise<SetupRun>;
  get(tx: TenantTx, id: Uuid): Promise<SetupRun | null>;
  /** Newest first, limit 1..20. */
  list(tx: TenantTx, limit: number): Promise<SetupRun[]>;
  /** Orchestrator use. Replaces items and state (and summary, finished_at when state is DONE, NEEDS_REVIEW with nothing working, or FAILED). Bumps updated_at. */
  save(tx: TenantTx, id: Uuid, input: { state: SetupRunState; items: SetupItem[]; summary: SetupRun['summary'] }): Promise<SetupRun>;
  /** Orchestrator use: one audit event (capability import:approve, target_type setup_run, outcome as given, count only, no values) for an automatic action. */
  recordAuto(tx: TenantTx, id: Uuid, outcome: 'auto_mapped' | 'auto_approved', count: number): Promise<void>;
  /** DONE or NEEDS_REVIEW runs only (CONFLICT otherwise). Sets state UNDONE, undone_at, undone_by, items undone; one audit event outcome undone. Rolling the imports back is the caller's job and happens first. */
  markUndone(tx: TenantTx, id: Uuid): Promise<SetupRun>;
}

/** Cross-tenant queue the API process polls (same pattern as ConnectorSyncQueue). Ids only. */
export interface SetupQueue {
  claim(limit: number, lockSecs: number): Promise<Array<{ run_id: Uuid; tenant_id: Uuid; principal_id: Uuid }>>;
  /** Removes the row (run finished). */
  done(runId: Uuid): Promise<void>;
  /** Unlocks the row and makes it available again after retryAfterSecs. */
  retry(runId: Uuid, retryAfterSecs: number): Promise<void>;
}

export interface PlaybookStepDef {
  title: string;
  detail?: string;
}

export interface PlaybookRecord {
  id: Uuid;
  key: string;
  title: string;
  description: string;
  applies_to: 'contact' | 'company' | 'deal' | 'campaign' | null;
  steps: PlaybookStepDef[];
  source: 'starter' | 'custom';
  archived: boolean;
  open_runs: number;
}

export interface PlaybookRunStep extends PlaybookStepDef {
  done: boolean;
  done_by: Uuid | null;
  done_at: string | null;
}

export interface PlaybookRunRecord {
  id: Uuid;
  playbook_id: Uuid;
  playbook_key: string;
  playbook_title: string;
  object_id: Uuid;
  /** Record name, title or email, else 'record ' plus the first 8 characters of the id. */
  object_label: string;
  object_type: string;
  state: 'OPEN' | 'DONE' | 'CANCELLED';
  steps: PlaybookRunStep[];
  started_by: Uuid;
  started_at: string;
  finished_at: string | null;
  due_at: string | null;
}

export interface PlaybookRepository {
  /** Active first, then archived when includeArchived; by title. open_runs counts OPEN runs. */
  list(tx: TenantTx, query: { include_archived?: boolean }): Promise<PlaybookRecord[]>;
  get(tx: TenantTx, id: Uuid): Promise<PlaybookRecord | null>;
  getByKey(tx: TenantTx, key: string): Promise<PlaybookRecord | null>;
  /** Inserts the playbooks whose key does not exist yet (source starter). Idempotent. Returns the number inserted. One audit event when any. */
  installStarters(
    tx: TenantTx,
    starters: ReadonlyArray<{ key: string; title: string; description: string; applies_to: PlaybookRecord['applies_to']; steps: PlaybookStepDef[] }>,
  ): Promise<number>;
  /** source custom. CONFLICT when the key exists. One audit event. */
  create(
    tx: TenantTx,
    input: { key: string; title: string; description: string; applies_to: PlaybookRecord['applies_to']; steps: PlaybookStepDef[] },
  ): Promise<PlaybookRecord>;
  /** Editing steps does not change runs that already started (they keep their snapshot). archived true sets archived_at, false clears it. One audit event. */
  update(tx: TenantTx, id: Uuid, patch: { title?: string; description?: string; steps?: PlaybookStepDef[]; archived?: boolean }): Promise<PlaybookRecord>;
  /**
   * OPEN run with all steps not done, snapshotting the playbook's steps. NOT_FOUND: unknown or archived playbook, or the record is
   * missing or archived. VALIDATION_ERROR: applies_to is set and differs from the record's type key. CONFLICT: an OPEN run of the
   * same playbook on the same record exists. One audit event (capability object:update, target_type playbook_run).
   */
  startRun(tx: TenantTx, input: { playbook_id: Uuid; object_id: Uuid; due_at?: string | null }): Promise<PlaybookRunRecord>;
  listRuns(tx: TenantTx, query: { object_id?: Uuid; state?: PlaybookRunRecord['state']; started_by?: Uuid; cursor?: string; limit?: number }): Promise<Page<PlaybookRunRecord>>;
  getRun(tx: TenantTx, id: Uuid): Promise<PlaybookRunRecord | null>;
  /** Only OPEN runs (CONFLICT otherwise); index out of range is VALIDATION_ERROR. Sets done_by and done_at when done, clears them when not. When every step is done the run becomes DONE with finished_at, and reopens (OPEN, finished_at null) if a step is then un-done and no other OPEN run of the same playbook and record exists. One audit event. */
  setStep(tx: TenantTx, runId: Uuid, index: number, done: boolean): Promise<PlaybookRunRecord>;
  /** OPEN runs only (CONFLICT otherwise). */
  cancelRun(tx: TenantTx, runId: Uuid): Promise<PlaybookRunRecord>;
}
