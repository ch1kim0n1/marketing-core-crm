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
  | 'agent:execute';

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
  | 'INVALID_IMPORT_STATE';

/** API maps: VALIDATION_ERROR 400, UNAUTHENTICATED 401, FORBIDDEN 403, NOT_FOUND 404, the rest 409. */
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
