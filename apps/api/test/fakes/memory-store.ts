import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  DomainError,
  IMPORT_TRANSITIONS,
  type AccessReader,
  type ActionLogEntry,
  type AgentActionLogReader,
  type AgentAuthority,
  type AgentAuthorityRepository,
  type AgentPlanRecord,
  type AgentPlanRepository,
  type AgentPlanState,
  type AgentStep,
  type AgentStepOutcome,
  type AiSettings,
  type ApiKeyDirectory,
  type ApiKeyRecord,
  type ApiKeyRepository,
  type CustomField,
  type CustomFieldEditor,
  type CustomFieldRepository,
  type HistoryRepository,
  type InvitationAcceptor,
  type InvitationDirectory,
  type InvitationRecord,
  type InvitationRepository,
  type ManagementReader,
  type ManagementSummary,
  type MemberAdminRepository,
  type ObjectLineage,
  type ObjectVersion,
  type Preferences,
  type PreferencesRepository,
  type ApprovalRecord,
  type ArtifactStore,
  type AuditEvent,
  type AuditReader,
  type Authorizer,
  type Capability,
  type CompiledPlanRecord,
  type ConnectorAccount,
  type ConnectorProvider,
  type ConnectorRepository,
  type ConnectorSecrets,
  type ConnectorSyncRun,
  type DiagnosticSnapshot,
  type DiagnosticsRepository,
  type FilterAst,
  type FilterClause,
  type IdempotencyKey,
  type IdempotencyStore,
  type ImportJob,
  type ImportQueue,
  type ImportRepository,
  type ImportTask,
  type MappingRevisionRecord,
  type ObjectRecord,
  type ObjectRepository,
  type ObjectType,
  type ObjectTypeRepository,
  type Page,
  type PlaybookRecord,
  type PlaybookRepository,
  type PlaybookRunRecord,
  type QueueItem,
  type ReconciliationCounts,
  type Relation,
  type RelationIntent,
  type RelationRepository,
  type RelationTypeReader,
  type ReadinessRaw,
  type RetentionPolicyConfig,
  type RetentionReader,
  type RoleRecord,
  type SetupQueue,
  type SetupRepository,
  type SetupRun,
  type SourceArtifact,
  type StagingRow,
  type StoredResponse,
  type TenantContext,
  type TenantTx,
  type UnitOfWork,
  type ValidationRunRecord,
  type WebhookDelivery,
  type WebhookEndpoint,
  type WebhookRepository,
  type WorkspaceAiSettingsRepository,
  type WorkspaceLifecycle,
  type WorkspaceMember,
  type WorkspaceModelSettings,
  type WorkspaceSettingsRepository,
} from '@bc/contracts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

interface StoredApiKey extends ApiKeyRecord {
  readonly key_id: string;
  readonly secret_sha256: string;
}

interface StoredWebhook extends WebhookEndpoint {
  readonly signing_secret_sealed: string;
  readonly created_by: string;
}

interface StoredInvitation extends InvitationRecord {
  readonly token_sha256: string;
  /** pending, accepted or revoked; expiry is computed from expires_at. */
  state: 'pending' | 'accepted' | 'revoked';
}

// M11b: stored plan plus the execution bookkeeping the AgentPlanRecord port
// shape does not expose (execution id/state, undo actor).
interface StoredAgentPlan {
  id: string;
  title: string;
  source: 'api' | 'assistant';
  state: Exclude<AgentPlanState, 'EXPIRED'>;
  principal_id: string;
  steps: AgentStep[];
  plan_hash: string;
  created_at: string;
  expires_at: string;
  decided_at: string | null;
  decided_by: string | null;
  reject_reason: string | null;
  auto: boolean;
  execution: {
    id: string;
    state: 'DONE' | 'FAILED';
    error: string | null;
    finished_at: string;
    undone_at: string | null;
    undone_by: string | null;
    steps: AgentStepOutcome[];
  } | null;
}

// Fixed role ids so tests can address roles without a lookup. Mirrors the
// four standard roles of migration 0008.
export const MEMORY_ROLE_IDS = {
  owner: '00000000-0000-4000-8000-0000000000a1',
  admin: '00000000-0000-4000-8000-0000000000a2',
  member: '00000000-0000-4000-8000-0000000000a3',
  viewer: '00000000-0000-4000-8000-0000000000a4',
} as const;

const STANDARD_ROLES: readonly RoleRecord[] = [
  { id: MEMORY_ROLE_IDS.owner, name: 'owner', capabilities: ['*'] },
  {
    id: MEMORY_ROLE_IDS.admin,
    name: 'admin',
    capabilities: [
      'schema:write',
      'object:read',
      'object:create',
      'object:update',
      'object:archive',
      'relation:create',
      'import:create',
      'import:approve',
      'import:execute',
      'audit:read',
      'agent:plan',
      'agent:execute',
      'workspace:admin',
    ],
  },
  {
    id: MEMORY_ROLE_IDS.member,
    name: 'member',
    capabilities: [
      'object:read',
      'object:create',
      'object:update',
      'object:archive',
      'relation:create',
      'import:create',
      'import:approve',
      'import:execute',
      'agent:plan',
    ],
  },
  { id: MEMORY_ROLE_IDS.viewer, name: 'viewer', capabilities: ['object:read'] },
];

// M11c: connector OAuth states (sha256 only, single use, bound to the
// principal that started the flow) and accounts. The account row keeps the
// sealed secrets for getSecrets/updateSecrets; the client-facing
// ConnectorAccount never carries them.
interface StoredConnectorState {
  state_sha256: string;
  provider: ConnectorProvider;
  principal_id: string;
  expires_at: string;
  used_at: string | null;
}

interface StoredConnectorAccount {
  provider: ConnectorProvider;
  status: 'connected' | 'error' | 'disconnected';
  display_name: string | null;
  scopes: string[];
  connected_by: string;
  connected_at: string;
  last_sync_at: string | null;
  last_sync_status: 'DONE' | 'FAILED' | null;
  last_error: string | null;
  secrets: ConnectorSecrets | null;
}

interface TenantData {
  objectTypes: Map<string, ObjectType>;
  objects: Map<string, ObjectRecord>;
  objectVersions: Map<string, ObjectVersion[]>;
  relations: Map<string, Relation>;
  idempotency: Map<string, { payloadSha256: string; response: StoredResponse }>;
  audit: AuditEvent[];
  artifacts: Map<string, SourceArtifact>;
  jobs: Map<string, ImportJob>;
  mappingRevisions: Map<string, MappingRevisionRecord[]>;
  compiledPlans: Map<string, CompiledPlanRecord>;
  validationRuns: Map<string, ValidationRunRecord[]>;
  approvals: Map<string, ApprovalRecord & { token_sha256: string }>;
  stagingRows: Map<string, Map<string, StagingRow>>;
  relationIntents: Map<string, RelationIntent[]>;
  batches: Map<string, { state: 'PENDING' | 'COMMITTED' | 'FAILED'; rowCount: number }>;
  lineage: Map<string, { import_id: string; staging_row_id: string; object_id: string; mapping_revision_id: string; field_sources: Record<string, string> }>;
  relationTypes: Map<string, { id: string; key: string }>;
  members: WorkspaceMember[];
  roles: RoleRecord[];
  invitations: StoredInvitation[];
  /** identity_key (hash of issuer and sub) to principal_id, filled by invitation accept. */
  principals: Map<string, string>;
  ai: AiSettings | null;
  workspaceName: string | null;
  workspaceDeleted: { deleted_at: string; purge_after: string } | null;
  apiKeys: Map<string, StoredApiKey>;
  webhooks: Map<string, StoredWebhook>;
  webhookDeliveries: WebhookDelivery[];
  modelKey: (WorkspaceModelSettings & { key_sealed: string }) | null;
  agentPlans: Map<string, StoredAgentPlan>;
  agentAuthority: AgentAuthority | null;
  connectorStates: StoredConnectorState[];
  connectorAccounts: Map<ConnectorProvider, StoredConnectorAccount>;
  connectorRuns: Map<string, ConnectorSyncRun>;
  diagnosticSnapshots: DiagnosticSnapshot[];
  readinessRaw: ReadinessRaw | null;
  setupRuns: Map<string, SetupRun>;
  /** import_id to setup run id; an import belongs to at most one run. */
  setupRunImports: Map<string, string>;
  playbooks: Map<string, PlaybookRecord>;
  playbookRuns: Map<string, PlaybookRunRecord>;
}

function now(): string {
  return new Date().toISOString();
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { o?: unknown }).o === 'number' &&
      Number.isInteger((parsed as { o: number }).o) &&
      (parsed as { o: number }).o >= 0
    ) {
      return (parsed as { o: number }).o;
    }
  } catch {
    // fall through to validation error
  }
  throw new DomainError('VALIDATION_ERROR', 'Invalid cursor', [{ path: 'cursor', reason: 'invalid' }]);
}

function pageOf<T>(items: T[], offset: number, limit: number): Page<T> {
  const slice = items.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  return {
    items: slice,
    nextCursor: nextOffset < items.length ? encodeCursor(nextOffset) : null,
  };
}

export interface MemoryArtifactStore extends ArtifactStore {
  keys(): string[];
}

export interface MemoryStore {
  readonly uow: UnitOfWork;
  readonly objectTypes: ObjectTypeRepository;
  readonly objects: ObjectRepository;
  readonly relations: RelationRepository;
  readonly idempotency: IdempotencyStore;
  readonly authorizer: Authorizer;
  readonly audit: AuditReader;
  readonly imports: ImportRepository;
  readonly importQueue: ImportQueue;
  readonly artifacts: MemoryArtifactStore;
  readonly access: AccessReader;
  readonly preferences: PreferencesRepository;
  readonly history: HistoryRepository;
  readonly customFields: CustomFieldRepository;
  readonly apiKeys: ApiKeyRepository;
  readonly apiKeyDirectory: ApiKeyDirectory;
  readonly webhooks: WebhookRepository;
  readonly workspaceSettings: WorkspaceSettingsRepository;
  readonly relationTypes: RelationTypeReader;
  readonly members: MemberAdminRepository;
  readonly invitations: InvitationRepository;
  readonly invitationDirectory: InvitationDirectory;
  readonly invitationAcceptor: InvitationAcceptor;
  readonly lifecycle: WorkspaceLifecycle;
  readonly retention: RetentionReader;
  readonly aiSettings: WorkspaceAiSettingsRepository;
  readonly customFieldEditor: CustomFieldEditor;
  readonly agentPlans: AgentPlanRepository;
  readonly agentAuthority: AgentAuthorityRepository;
  readonly agentActions: AgentActionLogReader;
  readonly management: ManagementReader;
  readonly connectors: ConnectorRepository;
  readonly diagnostics: DiagnosticsRepository;
  readonly setup: SetupRepository;
  readonly setupQueue: SetupQueue;
  readonly playbooks: PlaybookRepository;
  seedAuditEvents(tenantId: string, events: AuditEvent[]): void;
  seedMember(tenantId: string, member: WorkspaceMember): void;
  /** Names the workspace for lifecycle.softDelete confirm_name checks. */
  seedWorkspaceName(tenantId: string, name: string): void;
  seedRelationType(tenantId: string, key: string, id: string): void;
  /** Writes one extra object version row, for history edge cases in tests. */
  seedObjectVersion(tenantId: string, objectId: string, version: ObjectVersion): void;
  /** M11c: the raw counts diagnostics.collect returns for the tenant. */
  seedReadiness(tenantId: string, raw: ReadinessRaw): void;
  /** M11c: a connected connector account with placeholder sealed secrets. */
  seedConnectedConnector(tenantId: string, provider: ConnectorProvider): void;
  /**
   * Publishes every object and relation type from tests/fixtures
   * object-types.v1.json and crm-types.v1.json for the tenant, mirroring the
   * production seed. Idempotent per key+version.
   */
  seedCrmTypes(tenantId: string): void;
  close(): Promise<void>;
}

// M11c: the empty ReadinessRaw every tenant starts with. All counts are 0,
// so every scored metric has a zero denominator or count and the report is
// all no_data.
export function emptyReadinessRaw(): ReadinessRaw {
  return {
    contacts: {
      total: 0,
      with_name: 0,
      with_email: 0,
      valid_email: 0,
      duplicate_email_rows: 0,
      with_company: 0,
      ready_for_questions: 0,
    },
    deals: {
      total: 0,
      open: 0,
      open_with_amount: 0,
      open_with_close_date: 0,
      open_stale_30d: 0,
      with_contact: 0,
      ready_for_questions: 0,
    },
    records_total: 0,
    records_touched_90d: 0,
    members: { total: 0, owners: 0, managers: 0 },
    invitations_expired: 0,
    api_keys_idle: 0,
    agent_plans_waiting_3d: 0,
    ai_enabled: true,
    examples: {
      contacts_without_email: [],
      duplicate_emails: [],
      deals_without_amount: [],
      stale_deals: [],
      contacts_without_company: [],
      deals_without_contact: [],
    },
  };
}

// In-memory implementation of the domain ports for tests and local dev. All
// state is partitioned by tenantId; there is no cross-tenant visibility.
export function createMemoryStore(): MemoryStore {
  const tenants = new Map<string, TenantData>();
  const ctxByTx = new WeakMap<TenantTx, TenantContext>();
  // Cross-tenant API key directory, mirroring auth_private.api_key_directory.
  const apiKeyDirectoryRows = new Map<
    string,
    {
      tenant_id: string;
      principal_id: string;
      secret_sha256: string;
      scope: 'read' | 'write';
      revoked_at: string | null;
    }
  >();

  function syncDirectoryEntry(tenantId: string, key: StoredApiKey): void {
    apiKeyDirectoryRows.set(key.key_id, {
      tenant_id: tenantId,
      principal_id: key.created_by,
      secret_sha256: key.secret_sha256,
      scope: key.scope,
      revoked_at: key.revoked_at,
    });
  }

  function dataFor(tenantId: string): TenantData {
    let data = tenants.get(tenantId);
    if (data === undefined) {
      data = {
        objectTypes: new Map(),
        objects: new Map(),
        objectVersions: new Map(),
        relations: new Map(),
        idempotency: new Map(),
        audit: [],
        artifacts: new Map(),
        jobs: new Map(),
        mappingRevisions: new Map(),
        compiledPlans: new Map(),
        validationRuns: new Map(),
        approvals: new Map(),
        stagingRows: new Map(),
        relationIntents: new Map(),
        batches: new Map(),
        lineage: new Map(),
        relationTypes: new Map(),
        members: [],
        roles: STANDARD_ROLES.map((role) => ({ ...role, capabilities: [...role.capabilities] })),
        invitations: [],
        principals: new Map(),
        ai: null,
        workspaceName: null,
        workspaceDeleted: null,
        apiKeys: new Map(),
        webhooks: new Map(),
        webhookDeliveries: [],
        modelKey: null,
        agentPlans: new Map(),
        agentAuthority: null,
        connectorStates: [],
        connectorAccounts: new Map(),
        connectorRuns: new Map(),
        diagnosticSnapshots: [],
        readinessRaw: null,
        setupRuns: new Map(),
        setupRunImports: new Map(),
        playbooks: new Map(),
        playbookRuns: new Map(),
      };
      tenants.set(tenantId, data);
    }
    return data;
  }

  function recordAudit(
    tx: TenantTx,
    capability: string,
    targetType: string,
    targetId: string | null,
    outcome = 'success',
  ): void {
    const ctx = ctxByTx.get(tx);
    dataFor(tx.tenantId).audit.push({
      id: randomUUID(),
      actor_id: ctx?.principalId ?? null,
      capability,
      target_type: targetType,
      target_id: targetId,
      request_id: ctx?.requestId ?? '',
      outcome,
      created_at: now(),
    });
  }

  // Mirrors the 0007 trigger: every object write stores one object_versions
  // row with the data after the change.
  function recordVersion(
    tx: TenantTx,
    objectId: string,
    version: number,
    change: ObjectVersion['change'],
    data: Record<string, unknown>,
  ): void {
    const ctx = ctxByTx.get(tx);
    const tenant = dataFor(tx.tenantId);
    const list = tenant.objectVersions.get(objectId) ?? [];
    list.push({
      object_id: objectId,
      version,
      data: { ...data },
      change,
      actor_id: ctx?.principalId ?? null,
      created_at: now(),
    });
    tenant.objectVersions.set(objectId, list);
  }

  function findObjectType(tx: TenantTx, id: string): ObjectType | null {
    return dataFor(tx.tenantId).objectTypes.get(id) ?? null;
  }

  function nextTypeVersion(data: TenantData, key: string): number {
    let max = 0;
    for (const type of data.objectTypes.values()) {
      if (type.key === key && type.version > max) max = type.version;
    }
    return max + 1;
  }

  const uow: UnitOfWork = {
    async withTenant<T>(ctx: TenantContext, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
      const tx: TenantTx = { tenantId: ctx.tenantId };
      ctxByTx.set(tx, ctx);
      // Snapshot the tenant partition so a thrown error restores it, mirroring
      // real transaction rollback (M11b failed executions rely on this).
      const data = dataFor(ctx.tenantId);
      const snapshot = structuredClone(data);
      try {
        return await fn(tx);
      } catch (error) {
        Object.assign(data, snapshot);
        throw error;
      } finally {
        ctxByTx.delete(tx);
      }
    },
  };

  const objectTypes: ObjectTypeRepository = {
    async createDraft(tx, input) {
      const data = dataFor(tx.tenantId);
      const type: ObjectType = {
        id: randomUUID(),
        key: input.key,
        version: nextTypeVersion(data, input.key),
        schema_json: input.schema_json,
        status: 'draft',
      };
      data.objectTypes.set(type.id, type);
      recordAudit(tx, 'schema:write', 'object_type', type.id);
      return type;
    },

    async publish(tx, id, expectedVersion) {
      const type = findObjectType(tx, id);
      if (type === null) throw new DomainError('NOT_FOUND', 'Object type not found');
      if (type.version !== expectedVersion) {
        throw new DomainError('VERSION_CONFLICT', 'Object type version does not match', [
          { path: 'expected_version', reason: 'stale' },
        ]);
      }
      if (type.status !== 'draft') {
        throw new DomainError('VERSION_CONFLICT', 'Only draft object types can be published');
      }
      const published: ObjectType = { ...type, status: 'published' };
      dataFor(tx.tenantId).objectTypes.set(id, published);
      recordAudit(tx, 'schema:write', 'object_type', id);
      return published;
    },

    async getById(tx, id) {
      return findObjectType(tx, id);
    },

    async getPublished(tx, key, version) {
      for (const type of dataFor(tx.tenantId).objectTypes.values()) {
        if (type.key === key && type.version === version && type.status === 'published') {
          return type;
        }
      }
      return null;
    },

    async listPublished(tx) {
      return [...dataFor(tx.tenantId).objectTypes.values()]
        .filter((type) => type.status === 'published')
        .sort((a, b) => a.key.localeCompare(b.key) || a.version - b.version);
    },

    async list(tx, query) {
      return [...dataFor(tx.tenantId).objectTypes.values()]
        .filter((type) => query.status === undefined || type.status === query.status)
        .sort((a, b) => a.key.localeCompare(b.key) || a.version - b.version);
    },
  };

  function validateAgainstSchema(
    tx: TenantTx,
    typeId: string,
    data: Record<string, unknown>,
  ): void {
    const type = findObjectType(tx, typeId);
    if (type === null) {
      throw new DomainError('NOT_FOUND', 'Object type not found');
    }
    if (type.status !== 'published') {
      throw new DomainError('VALIDATION_ERROR', 'Object type is not published', [
        { path: 'type_id', reason: 'not_published' },
      ]);
    }
    const required = type.schema_json.required;
    if (Array.isArray(required)) {
      const details: Array<{ path: string; reason: string }> = [];
      for (const field of required) {
        if (typeof field === 'string' && !(field in data)) {
          details.push({ path: `data.${field}`, reason: 'required' });
        }
      }
      if (details.length > 0) {
        throw new DomainError('VALIDATION_ERROR', 'Object data violates the type schema', details);
      }
    }
  }

  function findLiveObject(tx: TenantTx, id: string): ObjectRecord | null {
    const record = dataFor(tx.tenantId).objects.get(id) ?? null;
    return record !== null && record.deleted_at === null ? record : null;
  }

  function fieldValue(data: Record<string, unknown>, field: string): unknown {
    return field in data ? data[field] : null;
  }

  function compareValues(a: unknown, b: unknown): number | null {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    if (typeof a === 'string' && typeof b === 'string') return a < b ? -1 : a > b ? 1 : 0;
    return null;
  }

  function evalFilterNode(data: Record<string, unknown>, node: FilterClause | FilterAst): boolean {
    if ('op' in node) {
      return node.op === 'and'
        ? node.clauses.every((clause) => evalFilterNode(data, clause))
        : node.clauses.some((clause) => evalFilterNode(data, clause));
    }
    const actual = fieldValue(data, node.field);
    const expected = node.value ?? null;
    switch (node.cmp) {
      case 'eq':
        return actual === expected;
      case 'neq':
        return actual !== expected;
      case 'contains':
        if (typeof actual === 'string' && typeof expected === 'string') {
          return actual.includes(expected);
        }
        return Array.isArray(actual) && actual.includes(expected);
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const cmp = compareValues(actual, expected);
        if (cmp === null) return false;
        if (node.cmp === 'gt') return cmp > 0;
        if (node.cmp === 'gte') return cmp >= 0;
        if (node.cmp === 'lt') return cmp < 0;
        return cmp <= 0;
      }
      case 'is_null':
        return actual === null;
      case 'not_null':
        return actual !== null;
    }
  }

  // Mirrors data->>field: the JSON value rendered as text. Absent fields group
  // under the null key.
  function aggregateGroupKey(value: unknown): string | null {
    if (value === null || value === undefined) return null;
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return JSON.stringify(value);
  }

  // Mirrors the contract rule "casts data->>field to numeric and ignores
  // non-numeric values".
  function numericFieldValue(value: unknown): number | null {
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed === '') return null;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }

  const objects: ObjectRepository = {
    async create(tx, input) {
      validateAgainstSchema(tx, input.type_id, input.data);
      const timestamp = now();
      const record: ObjectRecord = {
        id: randomUUID(),
        tenant_id: tx.tenantId,
        type_id: input.type_id,
        data: input.data,
        version: 1,
        source_ref: input.source_ref ?? null,
        created_at: timestamp,
        updated_at: timestamp,
        deleted_at: null,
      };
      dataFor(tx.tenantId).objects.set(record.id, record);
      recordVersion(tx, record.id, record.version, 'created', record.data);
      recordAudit(tx, 'object:create', 'object', record.id);
      return record;
    },

    async get(tx, id) {
      return findLiveObject(tx, id);
    },

    async list(tx, query) {
      const data = dataFor(tx.tenantId);
      const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
      const offset = decodeCursor(query.cursor);
      const items = [...data.objects.values()]
        .filter(
          (record) =>
            record.deleted_at === null &&
            (query.type_id === undefined || record.type_id === query.type_id) &&
            (query.filter === undefined || evalFilterNode(record.data, query.filter)),
        )
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
      return pageOf(items, offset, limit);
    },

    async update(tx, id, input) {
      const record = findLiveObject(tx, id);
      if (record === null) throw new DomainError('NOT_FOUND', 'Object not found');
      if (record.version !== input.expectedVersion) {
        throw new DomainError('VERSION_CONFLICT', 'Object version does not match', [
          { path: 'expected_version', reason: 'stale' },
        ]);
      }
      const updated: ObjectRecord = {
        ...record,
        data: { ...record.data, ...input.patch },
        version: record.version + 1,
        updated_at: now(),
      };
      dataFor(tx.tenantId).objects.set(id, updated);
      recordVersion(tx, id, updated.version, 'updated', updated.data);
      recordAudit(tx, 'object:update', 'object', id);
      return updated;
    },

    async archive(tx, id, expectedVersion) {
      const record = findLiveObject(tx, id);
      if (record === null) throw new DomainError('NOT_FOUND', 'Object not found');
      if (record.version !== expectedVersion) {
        throw new DomainError('VERSION_CONFLICT', 'Object version does not match', [
          { path: 'expected_version', reason: 'stale' },
        ]);
      }
      const archived: ObjectRecord = {
        ...record,
        version: record.version + 1,
        updated_at: now(),
        deleted_at: now(),
      };
      dataFor(tx.tenantId).objects.set(id, archived);
      recordVersion(tx, id, archived.version, 'archived', archived.data);
      recordAudit(tx, 'object:archive', 'object', id);
      return archived;
    },

    async count(tx, query) {
      return [...dataFor(tx.tenantId).objects.values()].filter(
        (record) =>
          record.deleted_at === null &&
          record.type_id === query.type_id &&
          (query.filter === undefined || evalFilterNode(record.data, query.filter)),
      ).length;
    },

    async aggregate(tx, query) {
      const groups = new Map<string | null, { count: number; sum: number | null }>();
      for (const record of dataFor(tx.tenantId).objects.values()) {
        if (record.deleted_at !== null || record.type_id !== query.type_id) continue;
        if (query.filter !== undefined && !evalFilterNode(record.data, query.filter)) continue;
        const key = aggregateGroupKey(record.data[query.group_by]);
        let group = groups.get(key);
        if (group === undefined) {
          group = { count: 0, sum: null };
          groups.set(key, group);
        }
        group.count += 1;
        if (query.sum_field !== undefined) {
          const numeric = numericFieldValue(record.data[query.sum_field]);
          if (numeric !== null) group.sum = (group.sum ?? 0) + numeric;
        }
      }
      return [...groups.entries()]
        .map(([key, group]) => ({ key, count: group.count, sum: group.sum }))
        .sort((a, b) => {
          if (a.key === null && b.key === null) return 0;
          if (a.key === null) return 1;
          if (b.key === null) return -1;
          return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
        });
    },
  };

  const relations: RelationRepository = {
    async create(tx, input) {
      const data = dataFor(tx.tenantId);
      const source = data.objects.get(input.source_id);
      const target = data.objects.get(input.target_id);
      if (source === undefined || source.deleted_at !== null) {
        throw new DomainError('NOT_FOUND', 'Source object not found');
      }
      if (target === undefined || target.deleted_at !== null) {
        throw new DomainError('NOT_FOUND', 'Target object not found');
      }
      const relation: Relation = {
        id: randomUUID(),
        relation_type_id: input.relation_type_id,
        source_id: input.source_id,
        target_id: input.target_id,
        created_at: now(),
      };
      data.relations.set(relation.id, relation);
      recordAudit(tx, 'relation:create', 'relation', relation.id);
      return relation;
    },

    async delete(tx, id) {
      const data = dataFor(tx.tenantId);
      const relation = data.relations.get(id);
      if (relation === undefined) {
        throw new DomainError('NOT_FOUND', 'Relation not found');
      }
      data.relations.delete(id);
      recordAudit(tx, 'relation:create', 'relation', id);
      return relation;
    },

    async listForObject(tx, objectId) {
      const data = dataFor(tx.tenantId);
      const live = (id: string): boolean => {
        const record = data.objects.get(id);
        return record !== undefined && record.deleted_at === null;
      };
      return [...data.relations.values()]
        .filter(
          (relation) =>
            (relation.source_id === objectId || relation.target_id === objectId) &&
            live(relation.source_id) &&
            live(relation.target_id),
        )
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, 200);
    },
  };

  const idempotency: IdempotencyStore = {
    async lookup(tx, key: IdempotencyKey) {
      const entry = dataFor(tx.tenantId).idempotency.get(idempotencyMapKey(key));
      if (entry === undefined) return null;
      if (entry.payloadSha256 !== key.payloadSha256) {
        throw new DomainError('IDEMPOTENCY_CONFLICT', 'Idempotency key was used with a different payload');
      }
      return entry.response;
    },

    async save(tx, key: IdempotencyKey, response: StoredResponse) {
      dataFor(tx.tenantId).idempotency.set(idempotencyMapKey(key), {
        payloadSha256: key.payloadSha256,
        response,
      });
    },
  };

  function idempotencyMapKey(key: IdempotencyKey): string {
    return JSON.stringify([key.principalId, key.operation, key.key]);
  }

  const authorizer: Authorizer = {
    require(ctx: TenantContext, capability: Capability) {
      if (!ctx.capabilities.has(capability)) {
        throw new DomainError('FORBIDDEN', `Missing capability: ${capability}`);
      }
    },
  };

  const audit: AuditReader = {
    async list(tx, query) {
      const data = dataFor(tx.tenantId);
      const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
      const offset = decodeCursor(query.cursor);
      const items = data.audit
        .filter((event) => query.resource_id === undefined || event.target_id === query.resource_id)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      return pageOf(items, offset, limit);
    },
  };

  function findJob(tx: TenantTx, id: string): ImportJob | null {
    return dataFor(tx.tenantId).jobs.get(id) ?? null;
  }

  function saveJob(tx: TenantTx, job: ImportJob): void {
    dataFor(tx.tenantId).jobs.set(job.id, job);
  }

  const imports: ImportRepository = {
    async createArtifact(tx, input) {
      const artifact: SourceArtifact = {
        id: input.id,
        sha256: input.sha256,
        storage_key: `tenant/${tx.tenantId}/imports/${input.id}/raw`,
        uploaded_by: input.uploaded_by,
        metadata: { filename: input.filename, size_bytes: input.size_bytes },
        created_at: now(),
      };
      dataFor(tx.tenantId).artifacts.set(artifact.id, artifact);
      return artifact;
    },

    async getArtifact(tx, id) {
      return dataFor(tx.tenantId).artifacts.get(id) ?? null;
    },

    async findPriorImportBySha(tx, sha256, excludeImportId) {
      const data = dataFor(tx.tenantId);
      let best: ImportJob | null = null;
      for (const job of data.jobs.values()) {
        if (job.id === excludeImportId) continue;
        const artifact = data.artifacts.get(job.artifact_id);
        if (artifact !== undefined && artifact.sha256 === sha256) {
          if (best === null || job.created_at > best.created_at) best = job;
        }
      }
      return best;
    },

    async createJob(tx, input) {
      const timestamp = now();
      const job: ImportJob = {
        id: randomUUID(),
        artifact_id: input.artifact_id,
        state: 'CREATED',
        job_revision: 0,
        current_mapping_revision: 0,
        created_by: input.created_by,
        metadata: { ...input.metadata },
        created_at: timestamp,
        updated_at: timestamp,
      };
      saveJob(tx, job);
      recordAudit(tx, 'import:create', 'import', job.id);
      return job;
    },

    async getJob(tx, id) {
      return findJob(tx, id);
    },

    async transition(tx, id, input) {
      const job = findJob(tx, id);
      if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
      if (job.state !== input.from) {
        throw new DomainError('INVALID_IMPORT_STATE', 'Import is not in the expected state', [
          { path: 'state', reason: `expected ${input.from}, found ${job.state}` },
        ]);
      }
      if (!IMPORT_TRANSITIONS[input.from].includes(input.to)) {
        throw new DomainError('INVALID_IMPORT_STATE', `Cannot move import from ${input.from} to ${input.to}`);
      }
      if (job.job_revision !== input.expectedRevision) {
        throw new DomainError('VERSION_CONFLICT', 'Import job revision does not match', [
          { path: 'expected_revision', reason: 'stale' },
        ]);
      }
      const updated: ImportJob = {
        ...job,
        state: input.to,
        job_revision: job.job_revision + 1,
        metadata: { ...job.metadata, ...(input.metadataPatch ?? {}) },
        updated_at: now(),
      };
      saveJob(tx, updated);
      recordAudit(tx, 'import.transition', 'import', id);
      return updated;
    },

    async patchMetadata(tx, id, patch) {
      const job = findJob(tx, id);
      if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
      saveJob(tx, { ...job, metadata: { ...job.metadata, ...patch }, updated_at: now() });
    },

    async addMappingRevision(tx, importId, input) {
      const job = findJob(tx, importId);
      if (job === null) throw new DomainError('NOT_FOUND', 'Import not found');
      const data = dataFor(tx.tenantId);
      const revision = job.current_mapping_revision + 1;
      const record: MappingRevisionRecord = {
        id: randomUUID(),
        import_id: importId,
        revision,
        ir_json: input.ir,
        ir_sha256: input.ir_sha256,
        created_by: input.created_by,
        created_at: now(),
      };
      const list = data.mappingRevisions.get(importId) ?? [];
      list.push(record);
      data.mappingRevisions.set(importId, list);
      saveJob(tx, { ...job, current_mapping_revision: revision, updated_at: now() });
      return record;
    },

    async getCurrentMapping(tx, importId) {
      const list = dataFor(tx.tenantId).mappingRevisions.get(importId) ?? [];
      return list.length === 0 ? null : list[list.length - 1] ?? null;
    },

    async saveCompiledPlan(tx, input) {
      const record: CompiledPlanRecord = { ...input, id: randomUUID(), created_at: now() };
      dataFor(tx.tenantId).compiledPlans.set(record.id, record);
      return record;
    },

    async getCompiledPlan(tx, id) {
      return dataFor(tx.tenantId).compiledPlans.get(id) ?? null;
    },

    async saveValidationRun(tx, input) {
      const record: ValidationRunRecord = { ...input, id: randomUUID(), created_at: now() };
      const data = dataFor(tx.tenantId);
      const list = data.validationRuns.get(input.import_id) ?? [];
      list.push(record);
      data.validationRuns.set(input.import_id, list);
      return record;
    },

    async getLatestValidationRun(tx, importId) {
      const list = dataFor(tx.tenantId).validationRuns.get(importId) ?? [];
      return list.length === 0 ? null : list[list.length - 1] ?? null;
    },

    async createApproval(tx, input) {
      const { token_sha256, ...rest } = input;
      const record: ApprovalRecord & { token_sha256: string } = {
        ...rest,
        id: randomUUID(),
        consumed_at: null,
        token_sha256,
      };
      dataFor(tx.tenantId).approvals.set(record.id, record);
      return record;
    },

    async findUsableApproval(tx, importId, tokenSha256) {
      const timestamp = Date.now();
      for (const approval of dataFor(tx.tenantId).approvals.values()) {
        if (
          approval.import_id === importId &&
          approval.token_sha256 === tokenSha256 &&
          approval.consumed_at === null &&
          Date.parse(approval.expires_at) > timestamp
        ) {
          return approval;
        }
      }
      return null;
    },

    async consumeApproval(tx, approvalId) {
      const approval = dataFor(tx.tenantId).approvals.get(approvalId);
      if (approval !== undefined) {
        dataFor(tx.tenantId).approvals.set(approvalId, { ...approval, consumed_at: now() });
      }
    },

    async clearStaging(tx, importId) {
      const data = dataFor(tx.tenantId);
      data.stagingRows.delete(importId);
      data.relationIntents.delete(importId);
    },

    async insertStagingRows(tx, importId, rows) {
      const data = dataFor(tx.tenantId);
      const table = data.stagingRows.get(importId) ?? new Map<string, StagingRow>();
      for (const row of rows) {
        if (table.has(row.source_row_key)) continue;
        const stored: StagingRow = {
          ...row,
          errors: [...row.errors],
          payload: { ...row.payload },
          id: randomUUID(),
        };
        table.set(row.source_row_key, stored);
      }
      data.stagingRows.set(importId, table);
      return rows.map((row) => table.get(row.source_row_key) as StagingRow);
    },

    async listValidRows(tx, importId, limit) {
      const rows = [...(dataFor(tx.tenantId).stagingRows.get(importId)?.values() ?? [])];
      return rows
        .filter((row) => row.status === 'VALID')
        .sort((a, b) => a.table_key.localeCompare(b.table_key) || a.row_number - b.row_number)
        .slice(0, limit);
    },

    async markRowImported(tx, stagingRowId) {
      for (const table of dataFor(tx.tenantId).stagingRows.values()) {
        for (const [key, row] of table) {
          if (row.id === stagingRowId) {
            table.set(key, { ...row, status: 'IMPORTED' });
            return;
          }
        }
      }
    },

    async listRejectedRows(tx, importId, query) {
      const rows = [...(dataFor(tx.tenantId).stagingRows.get(importId)?.values() ?? [])];
      const items = rows
        .filter((row) => row.status === 'REJECTED' || row.status === 'QUARANTINED')
        .sort((a, b) => a.table_key.localeCompare(b.table_key) || a.row_number - b.row_number);
      const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
      const offset = decodeCursor(query.cursor);
      return pageOf(items, offset, limit);
    },

    async insertRelationIntents(tx, importId, intents) {
      const data = dataFor(tx.tenantId);
      const list = data.relationIntents.get(importId) ?? [];
      for (const intent of intents) {
        list.push({
          ...intent,
          id: randomUUID(),
          status: 'PENDING',
          relation_id: null,
          error_code: null,
        });
      }
      data.relationIntents.set(importId, list);
    },

    async listPendingRelationIntents(tx, importId, limit) {
      return (dataFor(tx.tenantId).relationIntents.get(importId) ?? [])
        .filter((intent) => intent.status === 'PENDING')
        .slice(0, limit);
    },

    async resolveRelationIntent(tx, id, result) {
      for (const [importId, list] of dataFor(tx.tenantId).relationIntents) {
        const index = list.findIndex((intent) => intent.id === id);
        if (index === -1) continue;
        const current = list[index];
        if (current === undefined) continue;
        list[index] =
          result.status === 'RESOLVED'
            ? { ...current, status: 'RESOLVED', relation_id: result.relation_id, error_code: null }
            : { ...current, status: result.status, error_code: result.error_code, relation_id: null };
        dataFor(tx.tenantId).relationIntents.set(importId, list);
        return;
      }
    },

    async setBatchState(tx, importId, batchNumber, state, rowCount) {
      dataFor(tx.tenantId).batches.set(`${importId}:${batchNumber}`, { state, rowCount });
    },

    async insertLineage(tx, input) {
      const data = dataFor(tx.tenantId);
      for (const entry of data.lineage.values()) {
        if (entry.staging_row_id === input.staging_row_id) {
          throw new DomainError('VALIDATION_ERROR', 'Lineage already exists for this staging row');
        }
      }
      data.lineage.set(input.staging_row_id, { ...input });
    },

    async findLineageObject(tx, stagingRowId) {
      return dataFor(tx.tenantId).lineage.get(stagingRowId)?.object_id ?? null;
    },

    async reconcile(tx, importId): Promise<ReconciliationCounts> {
      const rows = [...(dataFor(tx.tenantId).stagingRows.get(importId)?.values() ?? [])];
      const intents = dataFor(tx.tenantId).relationIntents.get(importId) ?? [];
      const count = (status: StagingRow['status']) => rows.filter((row) => row.status === status).length;
      return {
        parsed: rows.length,
        imported: count('IMPORTED'),
        quarantined: count('REJECTED') + count('QUARANTINED'),
        explicitly_skipped: count('SKIPPED'),
        relations_created: intents.filter((intent) => intent.status === 'RESOLVED').length,
        unresolved_relations: intents.filter((intent) => intent.status !== 'RESOLVED').length,
        undisposed: count('PENDING') + count('VALID'),
      };
    },

    async getRelationTypeByKey(tx, key) {
      return dataFor(tx.tenantId).relationTypes.get(key) ?? null;
    },
  };

  interface QueueEntry {
    import_id: string;
    tenant_id: string;
    task: ImportTask;
    principal_id: string;
    correlation_id: string;
    attempts: number;
    available_at: number;
    locked_until: number | null;
    last_error: string | null;
  }

  const queueEntries: QueueEntry[] = [];

  // M11d: cross-tenant setup queue, mirroring worker_private.setup_queue.
  interface SetupQueueEntry {
    run_id: string;
    tenant_id: string;
    principal_id: string;
    available_at: number;
    locked_until: number | null;
  }

  const setupQueueEntries: SetupQueueEntry[] = [];

  const importQueue: ImportQueue = {
    async enqueue(tx, item) {
      const index = queueEntries.findIndex((entry) => entry.import_id === item.import_id);
      const entry: QueueEntry = {
        import_id: item.import_id,
        tenant_id: tx.tenantId,
        task: item.task,
        principal_id: item.principal_id,
        correlation_id: item.correlation_id,
        attempts: 0,
        available_at: Date.now(),
        locked_until: null,
        last_error: null,
      };
      if (index === -1) queueEntries.push(entry);
      else queueEntries[index] = entry;
    },

    async claim(leaseSec) {
      const timestamp = Date.now();
      const entry = queueEntries
        .filter(
          (item) =>
            item.available_at <= timestamp && (item.locked_until === null || item.locked_until <= timestamp),
        )
        .sort((a, b) => a.available_at - b.available_at)[0];
      if (entry === undefined) return null;
      entry.locked_until = timestamp + leaseSec * 1000;
      entry.attempts += 1;
      const item: QueueItem = {
        import_id: entry.import_id,
        tenant_id: entry.tenant_id,
        task: entry.task,
        principal_id: entry.principal_id,
        correlation_id: entry.correlation_id,
        attempts: entry.attempts,
      };
      return item;
    },

    async complete(importId, task) {
      const index = queueEntries.findIndex((entry) => entry.import_id === importId && entry.task === task);
      if (index !== -1) queueEntries.splice(index, 1);
    },

    async retryLater(importId, delaySec, error) {
      const entry = queueEntries.find((item) => item.import_id === importId);
      if (entry === undefined) return;
      entry.locked_until = null;
      entry.available_at = Date.now() + delaySec * 1000;
      entry.last_error = error;
    },
  };

  const artifactBytes = new Map<string, Uint8Array>();

  const artifacts: MemoryArtifactStore = {
    async createUploadUrl(key, expiresSec) {
      return {
        url: `memory://artifacts/${encodeURIComponent(key)}?expires_in=${expiresSec}`,
        expires_at: new Date(Date.now() + expiresSec * 1000).toISOString(),
      };
    },
    async createDownloadUrl(key, expiresSec) {
      return {
        url: `memory://artifacts/${encodeURIComponent(key)}?download=1&expires_in=${expiresSec}`,
        expires_at: new Date(Date.now() + expiresSec * 1000).toISOString(),
      };
    },
    async head(key) {
      const bytes = artifactBytes.get(key);
      return bytes === undefined ? null : { size: bytes.byteLength };
    },
    async *read(key) {
      const bytes = artifactBytes.get(key);
      if (bytes !== undefined) yield bytes;
    },
    async put(key, bytes) {
      artifactBytes.set(key, bytes);
    },
    keys() {
      return [...artifactBytes.keys()];
    },
  };

  const access: AccessReader = {
    async listMembers(tx) {
      return [...dataFor(tx.tenantId).members];
    },
  };

  const prefRows = new Map<string, Preferences>();
  const preferences: PreferencesRepository = {
    async get(tx, principalId) {
      return { ...(prefRows.get(`${tx.tenantId}:${principalId}`) ?? { tour_seen_at: null, theme: null, text_size: null }) };
    },
    async update(tx, principalId, patch) {
      const key = `${tx.tenantId}:${principalId}`;
      const cur = prefRows.get(key) ?? { tour_seen_at: null, theme: null, text_size: null };
      const next: Preferences = {
        tour_seen_at:
          patch.tour_seen === undefined ? cur.tour_seen_at : patch.tour_seen ? (cur.tour_seen_at ?? new Date().toISOString()) : null,
        theme: patch.theme === undefined ? cur.theme : patch.theme,
        text_size: patch.text_size === undefined ? cur.text_size : patch.text_size,
      };
      prefRows.set(key, next);
      return { ...next };
    },
  };

  // ---------------------------------------------------------------- M10 ports

  const history: HistoryRepository = {
    async listVersions(tx, objectId, limit) {
      const data = dataFor(tx.tenantId);
      if (!data.objects.has(objectId)) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const bounded = Math.min(Math.max(Math.trunc(limit), 1), 200);
      return [...(data.objectVersions.get(objectId) ?? [])]
        .sort((a, b) => b.version - a.version)
        .slice(0, bounded)
        .map((version) => ({ ...version, data: { ...version.data } }));
    },

    async lineage(tx, objectId): Promise<ObjectLineage | null> {
      const data = dataFor(tx.tenantId);
      if (!data.objects.has(objectId)) {
        throw new DomainError('NOT_FOUND', 'Object not found');
      }
      const entry = [...data.lineage.values()].find((row) => row.object_id === objectId);
      if (entry === undefined) return null;
      const job = data.jobs.get(entry.import_id);
      const artifact = job === undefined ? undefined : data.artifacts.get(job.artifact_id);
      const staging = data.stagingRows.get(entry.import_id);
      const row =
        staging === undefined
          ? undefined
          : [...staging.values()].find((candidate) => candidate.id === entry.staging_row_id);
      const revision = (data.mappingRevisions.get(entry.import_id) ?? []).find(
        (candidate) => candidate.id === entry.mapping_revision_id,
      );
      if (job === undefined || artifact === undefined || row === undefined || revision === undefined) {
        return null;
      }
      return {
        import_id: entry.import_id,
        filename: artifact.metadata.filename,
        artifact_sha256: artifact.sha256,
        table_key: row.table_key,
        row_number: row.row_number,
        mapping_revision: revision.revision,
        imported_at: job.created_at,
        field_sources: { ...entry.field_sources },
        source_row: { ...row.payload },
      };
    },
  };

  function latestPublishedType(data: TenantData, key: string): ObjectType | null {
    let best: ObjectType | null = null;
    for (const type of data.objectTypes.values()) {
      if (
        type.key === key &&
        type.status === 'published' &&
        (best === null || type.version > best.version)
      ) {
        best = type;
      }
    }
    return best;
  }

  function isCustomPropertySchema(schema: unknown): schema is Record<string, unknown> {
    return (
      typeof schema === 'object' &&
      schema !== null &&
      !Array.isArray(schema) &&
      (schema as Record<string, unknown>)['x-bc-custom'] === true
    );
  }

  function customFieldPropertySchema(field: CustomField): Record<string, unknown> {
    const base = {
      title: field.label,
      'x-bc-custom': true,
      'x-bc-kind': field.kind,
      'x-bc-archived': field.archived,
    };
    switch (field.kind) {
      case 'text':
        return { ...base, type: 'string', maxLength: 2000 };
      case 'number':
        return { ...base, type: 'number' };
      case 'date':
        return { ...base, type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' };
      case 'boolean':
        return { ...base, type: 'boolean' };
      case 'select':
        return { ...base, type: 'string', enum: [...(field.options ?? [])] };
    }
  }

  const CUSTOM_FIELD_KINDS = new Set(['text', 'number', 'date', 'boolean', 'select']);

  const customFields: CustomFieldRepository = {
    async list(tx, typeKey) {
      const type = latestPublishedType(dataFor(tx.tenantId), typeKey);
      if (type === null) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      const properties = type.schema_json.properties;
      if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) {
        return [];
      }
      const fields: CustomField[] = [];
      for (const [property, schema] of Object.entries(properties)) {
        if (!isCustomPropertySchema(schema)) continue;
        const kind = schema['x-bc-kind'];
        if (typeof kind !== 'string' || !CUSTOM_FIELD_KINDS.has(kind)) continue;
        const options = schema.enum;
        fields.push({
          property,
          label: typeof schema.title === 'string' ? schema.title : property,
          kind: kind as CustomField['kind'],
          archived: schema['x-bc-archived'] === true,
          ...(Array.isArray(options)
            ? { options: options.filter((option): option is string => typeof option === 'string') }
            : {}),
        });
      }
      return fields;
    },

    async add(tx, typeKey, field) {
      const data = dataFor(tx.tenantId);
      const latest = latestPublishedType(data, typeKey);
      if (latest === null) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      const properties =
        typeof latest.schema_json.properties === 'object' &&
        latest.schema_json.properties !== null &&
        !Array.isArray(latest.schema_json.properties)
          ? (latest.schema_json.properties as Record<string, unknown>)
          : {};
      if (field.property in properties) {
        throw new DomainError('VALIDATION_ERROR', 'Custom field already exists', [
          { path: 'key', reason: 'exists' },
        ]);
      }
      const existing = Object.values(properties).filter(isCustomPropertySchema);
      if (existing.length >= 30) {
        throw new DomainError('VALIDATION_ERROR', 'Object type already has 30 custom fields');
      }
      const next: ObjectType = {
        id: randomUUID(),
        key: typeKey,
        version: latest.version + 1,
        schema_json: {
          ...latest.schema_json,
          properties: { ...properties, [field.property]: customFieldPropertySchema(field) },
        },
        status: 'published',
      };
      data.objectTypes.set(next.id, next);
      for (const record of data.objects.values()) {
        if (record.type_id === latest.id) {
          data.objects.set(record.id, { ...record, type_id: next.id });
        }
      }
      recordAudit(tx, 'schema:write', 'object_type', next.id);
      return next;
    },
  };

  function toApiKeyRecord(key: StoredApiKey): ApiKeyRecord {
    return {
      id: key.id,
      name: key.name,
      prefix: key.prefix,
      scope: key.scope,
      created_by: key.created_by,
      created_at: key.created_at,
      last_used_at: key.last_used_at,
      revoked_at: key.revoked_at,
    };
  }

  const apiKeys: ApiKeyRepository = {
    async list(tx) {
      return [...dataFor(tx.tenantId).apiKeys.values()]
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .map(toApiKeyRecord);
    },

    async create(tx, input) {
      const data = dataFor(tx.tenantId);
      const unrevoked = [...data.apiKeys.values()].filter((key) => key.revoked_at === null);
      if (unrevoked.length >= 10) {
        throw new DomainError('VALIDATION_ERROR', 'At most 10 unrevoked API keys');
      }
      const ctx = ctxByTx.get(tx);
      const key: StoredApiKey = {
        id: randomUUID(),
        key_id: input.key_id,
        secret_sha256: input.secret_sha256,
        name: input.name,
        scope: input.scope,
        prefix: `bck_${input.key_id}`,
        created_by: ctx?.principalId ?? '',
        created_at: now(),
        last_used_at: null,
        revoked_at: null,
      };
      data.apiKeys.set(key.id, key);
      syncDirectoryEntry(tx.tenantId, key);
      recordAudit(tx, 'workspace:admin', 'api_key', key.id);
      return toApiKeyRecord(key);
    },

    async revoke(tx, id) {
      const data = dataFor(tx.tenantId);
      const key = data.apiKeys.get(id);
      if (key === undefined) {
        throw new DomainError('NOT_FOUND', 'API key not found');
      }
      const revoked: StoredApiKey =
        key.revoked_at === null ? { ...key, revoked_at: now() } : key;
      data.apiKeys.set(id, revoked);
      syncDirectoryEntry(tx.tenantId, revoked);
      recordAudit(tx, 'workspace:admin', 'api_key', id);
      return toApiKeyRecord(revoked);
    },

    async touch(tx, keyId) {
      const data = dataFor(tx.tenantId);
      for (const [id, key] of data.apiKeys) {
        if (key.key_id === keyId) {
          data.apiKeys.set(id, { ...key, last_used_at: now() });
          return;
        }
      }
    },
  };

  const apiKeyDirectory: ApiKeyDirectory = {
    async find(keyId) {
      const row = apiKeyDirectoryRows.get(keyId);
      return row === undefined ? null : { ...row };
    },
  };

  function latestDeliveryFor(
    data: TenantData,
    endpointId: string,
  ): WebhookEndpoint['last_delivery'] {
    let latest: WebhookDelivery | null = null;
    for (const delivery of data.webhookDeliveries) {
      if (delivery.endpoint_id !== endpointId) continue;
      if (latest === null || delivery.created_at > latest.created_at) latest = delivery;
    }
    if (latest === null) return null;
    return {
      status: latest.status,
      http_status: latest.last_http_status,
      at: latest.created_at,
    };
  }

  function toWebhookEndpoint(data: TenantData, endpoint: StoredWebhook): WebhookEndpoint {
    return {
      id: endpoint.id,
      url: endpoint.url,
      event_types: [...endpoint.event_types],
      active: endpoint.active,
      created_at: endpoint.created_at,
      last_delivery: latestDeliveryFor(data, endpoint.id),
    };
  }

  const webhooks: WebhookRepository = {
    async list(tx) {
      const data = dataFor(tx.tenantId);
      return [...data.webhooks.values()]
        .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))
        .map((endpoint) => toWebhookEndpoint(data, endpoint));
    },

    async create(tx, input) {
      const data = dataFor(tx.tenantId);
      if (data.webhooks.size >= 5) {
        throw new DomainError('VALIDATION_ERROR', 'At most 5 webhook endpoints');
      }
      const endpoint: StoredWebhook = {
        id: randomUUID(),
        url: input.url,
        event_types: [...input.event_types],
        active: true,
        created_at: now(),
        last_delivery: null,
        signing_secret_sealed: input.signing_secret_sealed,
        created_by: ctxByTx.get(tx)?.principalId ?? '',
      };
      data.webhooks.set(endpoint.id, endpoint);
      recordAudit(tx, 'workspace:admin', 'webhook', endpoint.id);
      return toWebhookEndpoint(data, endpoint);
    },

    async update(tx, id, patch) {
      const data = dataFor(tx.tenantId);
      const endpoint = data.webhooks.get(id);
      if (endpoint === undefined) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
      const updated: StoredWebhook = {
        ...endpoint,
        ...(patch.active !== undefined ? { active: patch.active } : {}),
        ...(patch.event_types !== undefined ? { event_types: [...patch.event_types] } : {}),
      };
      data.webhooks.set(id, updated);
      recordAudit(tx, 'workspace:admin', 'webhook', id);
      return toWebhookEndpoint(data, updated);
    },

    async delete(tx, id) {
      const data = dataFor(tx.tenantId);
      if (!data.webhooks.delete(id)) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
      data.webhookDeliveries = data.webhookDeliveries.filter(
        (delivery) => delivery.endpoint_id !== id,
      );
      recordAudit(tx, 'workspace:admin', 'webhook', id);
    },

    async listDeliveries(tx, endpointId, limit) {
      const data = dataFor(tx.tenantId);
      if (!data.webhooks.has(endpointId)) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
      const bounded = Math.min(Math.max(Math.trunc(limit), 1), 100);
      return data.webhookDeliveries
        .filter((delivery) => delivery.endpoint_id === endpointId)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, bounded)
        .map((delivery) => ({ ...delivery }));
    },

    async enqueueTest(tx, endpointId) {
      const data = dataFor(tx.tenantId);
      if (!data.webhooks.has(endpointId)) {
        throw new DomainError('NOT_FOUND', 'Webhook endpoint not found');
      }
      const delivery: WebhookDelivery = {
        id: randomUUID(),
        endpoint_id: endpointId,
        event_type: 'webhook.test',
        status: 'pending',
        attempts: 0,
        last_http_status: null,
        last_error: null,
        created_at: now(),
        delivered_at: null,
      };
      data.webhookDeliveries.push(delivery);
      return { ...delivery };
    },
  };

  const workspaceSettings: WorkspaceSettingsRepository = {
    async getModel(tx) {
      const key = dataFor(tx.tenantId).modelKey;
      if (key === null) return null;
      return {
        provider: key.provider,
        model: key.model,
        last4: key.last4,
        updated_at: key.updated_at,
        terms_accepted_at: key.terms_accepted_at,
        key_sealed: key.key_sealed,
      };
    },

    async setModel(tx, input) {
      const timestamp = now();
      const record: WorkspaceModelSettings & { key_sealed: string } = {
        provider: input.provider,
        model: input.model,
        last4: input.last4,
        updated_at: timestamp,
        terms_accepted_at: timestamp,
        key_sealed: input.key_sealed,
      };
      dataFor(tx.tenantId).modelKey = record;
      recordAudit(tx, 'workspace:admin', 'workspace_settings', null);
      return {
        provider: record.provider,
        model: record.model,
        last4: record.last4,
        updated_at: record.updated_at,
        terms_accepted_at: record.terms_accepted_at,
      };
    },

    async clearModel(tx) {
      dataFor(tx.tenantId).modelKey = null;
      recordAudit(tx, 'workspace:admin', 'workspace_settings', null);
    },
  };

  const relationTypes: RelationTypeReader = {
    async list(tx) {
      return [...dataFor(tx.tenantId).relationTypes.values()].map((relationType) => ({
        id: relationType.id,
        key: relationType.key,
      }));
    },
  };

  // ---------------------------------------------------------------- M11a ports

  function isOwnerMember(member: WorkspaceMember, ownerRoleId: string): boolean {
    return member.role === 'owner' || member.role_id === ownerRoleId;
  }

  function callerCapabilities(tx: TenantTx): ReadonlySet<Capability> {
    const ctx = ctxByTx.get(tx);
    return ctx?.capabilities ?? new Set<Capability>();
  }

  const members: MemberAdminRepository = {
    async listRoles(tx) {
      return dataFor(tx.tenantId).roles.map((role) => ({
        ...role,
        capabilities: [...role.capabilities],
      }));
    },

    async setRole(tx, principalId, roleId) {
      const data = dataFor(tx.tenantId);
      const member = data.members.find((row) => row.principal_id === principalId);
      if (member === undefined) {
        throw new DomainError('NOT_FOUND', 'Member not found');
      }
      const role = data.roles.find((row) => row.id === roleId);
      if (role === undefined) {
        throw new DomainError('NOT_FOUND', 'Role not found');
      }
      const ownerRole = data.roles.find((row) => row.name === 'owner');
      const touchesOwner =
        role.name === 'owner' ||
        (ownerRole !== undefined && isOwnerMember(member, ownerRole.id));
      if (touchesOwner && !callerCapabilities(tx).has('workspace:owner')) {
        throw new DomainError('FORBIDDEN', 'Only an owner can grant or change the owner role');
      }
      if (
        role.name !== 'owner' &&
        ownerRole !== undefined &&
        isOwnerMember(member, ownerRole.id) &&
        !data.members.some(
          (row) => row.principal_id !== principalId && isOwnerMember(row, ownerRole.id),
        )
      ) {
        throw new DomainError('CONFLICT', 'A workspace needs at least one owner.');
      }
      const updated: WorkspaceMember = {
        ...member,
        role: role.name,
        role_id: role.id,
        capabilities: [...role.capabilities],
      };
      data.members[data.members.indexOf(member)] = updated;
      recordAudit(tx, 'workspace:admin', 'workspace_member', principalId);
      return { ...updated, capabilities: [...updated.capabilities] };
    },

    async remove(tx, principalId) {
      const data = dataFor(tx.tenantId);
      const index = data.members.findIndex((row) => row.principal_id === principalId);
      if (index === -1) {
        throw new DomainError('NOT_FOUND', 'Member not found');
      }
      const member = data.members[index];
      const ownerRole = data.roles.find((row) => row.name === 'owner');
      if (
        member !== undefined &&
        ownerRole !== undefined &&
        isOwnerMember(member, ownerRole.id) &&
        !data.members.some(
          (row) => row.principal_id !== principalId && isOwnerMember(row, ownerRole.id),
        )
      ) {
        throw new DomainError('CONFLICT', 'A workspace needs at least one owner.');
      }
      data.members.splice(index, 1);
      let apiKeysRevoked = 0;
      for (const [id, key] of data.apiKeys) {
        if (key.created_by === principalId && key.revoked_at === null) {
          const revoked = { ...key, revoked_at: now() };
          data.apiKeys.set(id, revoked);
          syncDirectoryEntry(tx.tenantId, revoked);
          apiKeysRevoked += 1;
        }
      }
      let webhooksDeactivated = 0;
      for (const [id, endpoint] of data.webhooks) {
        if (endpoint.created_by === principalId && endpoint.active) {
          data.webhooks.set(id, { ...endpoint, active: false });
          webhooksDeactivated += 1;
        }
      }
      recordAudit(tx, 'workspace:admin', 'workspace_member', principalId);
      return { api_keys_revoked: apiKeysRevoked, webhooks_deactivated: webhooksDeactivated };
    },
  };

  function invitationView(invitation: StoredInvitation): InvitationRecord {
    const expired = Date.parse(invitation.expires_at) <= Date.now();
    return {
      id: invitation.id,
      email: invitation.email,
      role_id: invitation.role_id,
      role: invitation.role,
      status: invitation.state === 'pending' && expired ? 'expired' : invitation.status,
      created_by: invitation.created_by,
      created_at: invitation.created_at,
      expires_at: invitation.expires_at,
    };
  }

  const invitations: InvitationRepository = {
    async create(tx, input) {
      const data = dataFor(tx.tenantId);
      const role = data.roles.find((row) => row.id === input.role_id);
      if (role === undefined || role.name === 'owner') {
        throw new DomainError('VALIDATION_ERROR', 'Role cannot be invited', [
          { path: 'role_id', reason: 'invalid' },
        ]);
      }
      const pending = data.invitations.filter((row) => row.state === 'pending');
      if (
        pending.some(
          (row) =>
            row.email === input.email_normalized &&
            Date.parse(row.expires_at) > Date.now(),
        )
      ) {
        throw new DomainError('CONFLICT', 'A pending invitation already exists for this email');
      }
      if (pending.length >= 20) {
        throw new DomainError('CONFLICT', 'At most 20 pending invitations');
      }
      const ctx = ctxByTx.get(tx);
      const invitation: StoredInvitation = {
        id: randomUUID(),
        email: input.email_normalized,
        role_id: input.role_id,
        role: role.name,
        status: 'pending',
        created_by: ctx?.principalId ?? '',
        created_at: now(),
        expires_at: input.expires_at,
        token_sha256: input.token_sha256,
        state: 'pending',
      };
      data.invitations.push(invitation);
      recordAudit(tx, 'workspace:admin', 'invitation', invitation.id);
      return { id: invitation.id, expires_at: invitation.expires_at };
    },

    async list(tx) {
      return dataFor(tx.tenantId)
        .invitations.filter((row) => row.state === 'pending')
        .sort((a, b) => b.created_at.localeCompare(a.created_at))
        .slice(0, 100)
        .map(invitationView);
    },

    async revoke(tx, id) {
      const invitation = dataFor(tx.tenantId).invitations.find((row) => row.id === id);
      if (invitation === undefined) {
        throw new DomainError('NOT_FOUND', 'Invitation not found');
      }
      if (invitation.state === 'accepted') {
        throw new DomainError('CONFLICT', 'Invitation was already accepted');
      }
      invitation.state = 'revoked';
      recordAudit(tx, 'workspace:admin', 'invitation', id);
    },
  };

  function liveInvitation(
    data: TenantData | undefined,
    tokenSha256: string,
  ): StoredInvitation | null {
    if (data === undefined) return null;
    const invitation = data.invitations.find(
      (row) => row.token_sha256 === tokenSha256 && row.state === 'pending',
    );
    if (
      invitation === undefined ||
      Date.parse(invitation.expires_at) <= Date.now()
    ) {
      return null;
    }
    return invitation;
  }

  const invitationDirectory: InvitationDirectory = {
    async find(tokenSha256) {
      for (const [tenantId, data] of tenants) {
        const invitation = liveInvitation(data, tokenSha256);
        if (invitation !== null) {
          return { tenant_id: tenantId, invitation_id: invitation.id };
        }
      }
      return null;
    },
  };

  const invitationAcceptor: InvitationAcceptor = {
    async accept(input) {
      const data = tenants.get(input.tenant_id);
      const invitation = liveInvitation(data, input.token_sha256);
      if (data === undefined || invitation === null) {
        throw new DomainError('NOT_FOUND', 'Invitation link is not valid.');
      }
      if (
        input.email !== null &&
        input.email.toLowerCase() !== invitation.email.toLowerCase()
      ) {
        throw new DomainError('FORBIDDEN', 'The signed-in email does not match the invitation');
      }
      const role = data.roles.find((row) => row.id === invitation.role_id);
      if (role === undefined) {
        throw new DomainError('NOT_FOUND', 'Invitation link is not valid.');
      }
      let principalId = data.principals.get(input.subject);
      if (principalId === undefined) {
        principalId = randomUUID();
        data.principals.set(input.subject, principalId);
      }
      const existing = data.members.find((row) => row.principal_id === principalId);
      if (existing !== undefined) {
        if (existing.role_id === invitation.role_id) {
          return { workspace_id: input.tenant_id, role: existing.role };
        }
        throw new DomainError('CONFLICT', 'Already a member with a different role');
      }
      const member: WorkspaceMember = {
        principal_id: principalId,
        role: role.name,
        role_id: role.id,
        email: invitation.email,
        capabilities: [...role.capabilities],
        created_at: now(),
      };
      data.members.push(member);
      invitation.state = 'accepted';
      const tx: TenantTx = { tenantId: input.tenant_id };
      ctxByTx.set(tx, {
        tenantId: input.tenant_id,
        principalId,
        requestId: '',
        capabilities: new Set<Capability>(),
      });
      recordAudit(tx, 'workspace:admin', 'workspace_member', principalId);
      ctxByTx.delete(tx);
      return { workspace_id: input.tenant_id, role: role.name };
    },
  };

  const lifecycle: WorkspaceLifecycle = {
    async softDelete(tx, input) {
      const data = dataFor(tx.tenantId);
      if (data.workspaceDeleted !== null) {
        return {
          id: tx.tenantId,
          deleted_at: data.workspaceDeleted.deleted_at,
          purge_after: data.workspaceDeleted.purge_after,
        };
      }
      if (data.workspaceName === null) {
        throw new DomainError('NOT_FOUND', 'Workspace not found');
      }
      if (input.confirm_name !== data.workspaceName) {
        throw new DomainError('VALIDATION_ERROR', 'The workspace name does not match', [
          { path: 'confirm_name', reason: 'mismatch' },
        ]);
      }
      const deletedAt = now();
      const purgeAfter = new Date(
        Date.parse(deletedAt) + input.purge_days * 24 * 60 * 60 * 1000,
      ).toISOString();
      data.workspaceDeleted = { deleted_at: deletedAt, purge_after: purgeAfter };
      recordAudit(tx, 'workspace:owner', 'workspace', tx.tenantId);
      return { id: tx.tenantId, deleted_at: deletedAt, purge_after: purgeAfter };
    },
  };

  const retention: RetentionReader = {
    async status(tx, policy: RetentionPolicyConfig) {
      const cutoff = Date.now() - policy.upload_days * 24 * 60 * 60 * 1000;
      const pending = [...dataFor(tx.tenantId).artifacts.values()]
        .map((artifact) => artifact.created_at)
        .filter((createdAt) => Date.parse(createdAt) < cutoff)
        .sort();
      return {
        uploads_pending_removal: pending.length,
        oldest_upload_at: pending[0] ?? null,
      };
    },
  };

  const aiSettings: WorkspaceAiSettingsRepository = {
    async getAi(tx) {
      return { ...(dataFor(tx.tenantId).ai ?? { ai_enabled: true, terms_accepted_at: null }) };
    },

    async setAiEnabled(tx, enabled) {
      const data = dataFor(tx.tenantId);
      const current = data.ai ?? { ai_enabled: true, terms_accepted_at: null };
      data.ai = { ai_enabled: enabled, terms_accepted_at: current.terms_accepted_at };
      recordAudit(tx, 'workspace:admin', 'workspace_settings', null);
      return { ...data.ai };
    },
  };

  const customFieldEditor: CustomFieldEditor = {
    async update(tx, typeKey, property, patch) {
      const data = dataFor(tx.tenantId);
      const latest = latestPublishedType(data, typeKey);
      if (latest === null) {
        throw new DomainError('NOT_FOUND', 'Object type not found');
      }
      const properties =
        typeof latest.schema_json.properties === 'object' &&
        latest.schema_json.properties !== null &&
        !Array.isArray(latest.schema_json.properties)
          ? (latest.schema_json.properties as Record<string, unknown>)
          : {};
      const schema = properties[property];
      if (!isCustomPropertySchema(schema)) {
        throw new DomainError('NOT_FOUND', 'Custom field not found');
      }
      if (patch.label === undefined && patch.archived === undefined) {
        throw new DomainError('VALIDATION_ERROR', 'Nothing to update', [
          { path: 'body', reason: 'empty' },
        ]);
      }
      const nextSchema: Record<string, unknown> = { ...schema };
      if (patch.label !== undefined) nextSchema.title = patch.label;
      if (patch.archived !== undefined) nextSchema['x-bc-archived'] = patch.archived;
      const next: ObjectType = {
        id: randomUUID(),
        key: typeKey,
        version: latest.version + 1,
        schema_json: {
          ...latest.schema_json,
          properties: { ...properties, [property]: nextSchema },
        },
        status: 'published',
      };
      data.objectTypes.set(next.id, next);
      for (const record of data.objects.values()) {
        if (record.type_id === latest.id) {
          data.objects.set(record.id, { ...record, type_id: next.id });
        }
      }
      recordAudit(tx, 'schema:write', 'object_type', next.id);
      const kind = schema['x-bc-kind'];
      const options = schema.enum;
      return {
        property,
        label: typeof nextSchema.title === 'string' ? nextSchema.title : property,
        kind: kind as CustomField['kind'],
        archived: nextSchema['x-bc-archived'] === true,
        ...(Array.isArray(options)
          ? { options: options.filter((option): option is string => typeof option === 'string') }
          : {}),
      };
    },
  };

  // --- M11b: governed agent plans -------------------------------------------
  // Mirrors packages/db agent-plans semantics: computed EXPIRED state, open
  // plan cap, hash stored at create, execution recorded in the same logical
  // step list, undo merging skipped results over stored ones.

  function planComputedState(stored: StoredAgentPlan): AgentPlanState {
    return stored.state === 'PROPOSED' && stored.expires_at <= now() ? 'EXPIRED' : stored.state;
  }

  function planIsOpen(stored: StoredAgentPlan): boolean {
    return stored.state === 'PROPOSED' && stored.expires_at > now();
  }

  function toAgentPlanRecord(stored: StoredAgentPlan): AgentPlanRecord {
    return {
      id: stored.id,
      title: stored.title,
      source: stored.source,
      state: planComputedState(stored),
      principal_id: stored.principal_id,
      steps: stored.steps.map((step) => ({ ...step })),
      plan_hash: stored.plan_hash,
      created_at: stored.created_at,
      expires_at: stored.expires_at,
      decided_at: stored.decided_at,
      decided_by: stored.decided_by,
      reject_reason: stored.reject_reason,
      auto: stored.auto,
      execution:
        stored.execution === null
          ? null
          : {
              finished_at: stored.execution.finished_at,
              error: stored.execution.error,
              undone_at: stored.execution.undone_at,
              steps: stored.execution.steps.map((outcome) => ({
                ...outcome,
                result: { ...outcome.result },
              })),
            },
    };
  }

  function findStoredPlan(tx: TenantTx, id: string): StoredAgentPlan {
    const stored = dataFor(tx.tenantId).agentPlans.get(id);
    if (stored === undefined) throw new DomainError('NOT_FOUND', 'Agent plan not found');
    return stored;
  }

  function requireOpenStoredPlan(stored: StoredAgentPlan, verb: string): void {
    if (!planIsOpen(stored)) {
      throw new DomainError('CONFLICT', `Only a proposed plan that has not expired can be ${verb}`);
    }
  }

  const AGENT_STEP_STATE_SET = new Set(['done', 'failed', 'undone', 'skipped']);
  const AGENT_STEP_TYPE_SET = new Set([
    'object.create',
    'object.update',
    'deal.move_stage',
    'relation.create',
    'playbook.start',
  ]);

  function requireStepOutcomes(
    steps: readonly AgentStepOutcome[],
    allowed: ReadonlySet<string>,
  ): void {
    for (const outcome of steps) {
      if (
        !Number.isInteger(outcome.step) ||
        outcome.step < 0 ||
        !AGENT_STEP_TYPE_SET.has(outcome.type) ||
        !allowed.has(outcome.state) ||
        typeof outcome.result !== 'object' ||
        outcome.result === null ||
        Array.isArray(outcome.result)
      ) {
        throw new DomainError('VALIDATION_ERROR', 'Invalid step outcome');
      }
    }
  }

  const agentPlans: AgentPlanRepository = {
    async create(tx, input) {
      const data = dataFor(tx.tenantId);
      if (typeof input.title !== 'string' || input.title.length < 1 || input.title.length > 120) {
        throw new DomainError('VALIDATION_ERROR', 'A plan title must be 1 to 120 characters');
      }
      if (input.source !== 'api' && input.source !== 'assistant') {
        throw new DomainError('VALIDATION_ERROR', 'Plan source must be api or assistant');
      }
      if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 25) {
        throw new DomainError('VALIDATION_ERROR', 'A plan must have between 1 and 25 steps');
      }
      if (!/^[a-f0-9]{64}$/.test(input.plan_hash)) {
        throw new DomainError('VALIDATION_ERROR', 'plan_hash must be a sha256 hex digest');
      }
      if (typeof input.expires_at !== 'string' || Number.isNaN(Date.parse(input.expires_at))) {
        throw new DomainError('VALIDATION_ERROR', 'expires_at must be a timestamp');
      }
      if (typeof input.auto !== 'boolean') {
        throw new DomainError('VALIDATION_ERROR', 'auto must be a boolean');
      }
      const open = [...data.agentPlans.values()].filter(planIsOpen).length;
      if (open >= 50) {
        throw new DomainError('CONFLICT', 'Too many open plans');
      }
      const ctx = ctxByTx.get(tx);
      const stored: StoredAgentPlan = {
        id: randomUUID(),
        title: input.title,
        source: input.source,
        state: 'PROPOSED',
        principal_id: ctx?.principalId ?? '',
        steps: input.steps.map((step) => ({ ...step })),
        plan_hash: input.plan_hash,
        created_at: now(),
        expires_at: input.expires_at,
        decided_at: null,
        decided_by: null,
        reject_reason: null,
        auto: input.auto,
        execution: null,
      };
      data.agentPlans.set(stored.id, stored);
      recordAudit(tx, 'agent:plan', 'agent_plan', stored.id, 'proposed');
      return toAgentPlanRecord(stored);
    },

    async get(tx, id) {
      const stored = dataFor(tx.tenantId).agentPlans.get(id);
      return stored === undefined ? null : toAgentPlanRecord(stored);
    },

    async list(tx, query) {
      const limit = query.limit ?? DEFAULT_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new DomainError('VALIDATION_ERROR', `limit must be an integer between 1 and ${MAX_LIMIT}`);
      }
      const items = [...dataFor(tx.tenantId).agentPlans.values()]
        .map(toAgentPlanRecord)
        .filter((record) => query.state === undefined || record.state === query.state)
        .filter((record) => query.principal_id === undefined || record.principal_id === query.principal_id)
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id));
      const offset = decodeCursor(query.cursor);
      return pageOf(items, offset, limit);
    },

    async pendingCount(tx, principalId) {
      return [...dataFor(tx.tenantId).agentPlans.values()].filter(
        (stored) =>
          planIsOpen(stored) && (principalId === undefined || stored.principal_id === principalId),
      ).length;
    },

    async reject(tx, id, reason) {
      const stored = findStoredPlan(tx, id);
      requireOpenStoredPlan(stored, 'rejected');
      if (reason !== null && reason.length > 200) {
        throw new DomainError('VALIDATION_ERROR', 'A reject reason must be 200 characters or fewer');
      }
      const ctx = ctxByTx.get(tx);
      stored.state = 'REJECTED';
      stored.decided_at = now();
      stored.decided_by = ctx?.principalId ?? null;
      stored.reject_reason = reason;
      recordAudit(tx, 'agent:execute', 'agent_plan', id, 'rejected');
      return toAgentPlanRecord(stored);
    },

    async recordExecution(tx, id, input) {
      if (input.outcome !== 'DONE' && input.outcome !== 'FAILED') {
        throw new DomainError('VALIDATION_ERROR', 'Execution outcome must be DONE or FAILED');
      }
      if (input.error !== undefined && input.error.length > 200) {
        throw new DomainError('VALIDATION_ERROR', 'An execution error must be 200 characters or fewer');
      }
      requireStepOutcomes(input.steps, AGENT_STEP_STATE_SET);
      const stored = findStoredPlan(tx, id);
      requireOpenStoredPlan(stored, 'executed');
      const ctx = ctxByTx.get(tx);
      stored.execution = {
        id: randomUUID(),
        state: input.outcome,
        error: input.error ?? null,
        finished_at: now(),
        undone_at: null,
        undone_by: null,
        steps: input.steps.map((outcome) => ({
          ...outcome,
          result: { ...outcome.result },
        })),
      };
      stored.state = input.outcome;
      stored.decided_at = stored.execution.finished_at;
      stored.decided_by = ctx?.principalId ?? null;
      recordAudit(tx, 'agent:execute', 'agent_plan', id, input.outcome === 'DONE' ? 'executed' : 'failed');
      return toAgentPlanRecord(stored);
    },

    async recordUndo(tx, id, steps) {
      requireStepOutcomes(steps, new Set(['undone', 'skipped']));
      const stored = findStoredPlan(tx, id);
      if (stored.state !== 'DONE') {
        throw new DomainError('CONFLICT', 'Only a completed plan can be undone');
      }
      if (stored.execution === null || stored.execution.undone_at !== null) {
        throw new DomainError('CONFLICT', 'This plan has no execution left to undo');
      }
      const ctx = ctxByTx.get(tx);
      const prior = new Map(stored.execution.steps.map((outcome) => [outcome.step, outcome]));
      for (const step of steps) {
        const before = prior.get(step.step);
        const result =
          step.state === 'skipped'
            ? { ...(before?.result ?? {}), ...step.result }
            : { ...step.result };
        if (before !== undefined) {
          stored.execution.steps[stored.execution.steps.indexOf(before)] = {
            ...step,
            result,
          };
        }
      }
      stored.execution.undone_at = now();
      stored.execution.undone_by = ctx?.principalId ?? null;
      stored.state = 'UNDONE';
      recordAudit(tx, 'agent:execute', 'agent_plan', id, 'undone');
      return toAgentPlanRecord(stored);
    },

    async autoStepsToday(tx, type) {
      const dayStart = `${now().slice(0, 10)}T00:00:00.000Z`;
      let count = 0;
      for (const stored of dataFor(tx.tenantId).agentPlans.values()) {
        if (!stored.auto || stored.execution === null || stored.execution.state !== 'DONE') continue;
        if (stored.execution.finished_at < dayStart) continue;
        for (const outcome of stored.execution.steps) {
          if (outcome.type === type) count += 1;
        }
      }
      return count;
    },
  };

  const agentAuthority: AgentAuthorityRepository = {
    async get(tx) {
      const stored = dataFor(tx.tenantId).agentAuthority;
      if (stored === null) return {};
      return JSON.parse(JSON.stringify(stored)) as AgentAuthority;
    },
    async set(tx, authority) {
      dataFor(tx.tenantId).agentAuthority = JSON.parse(JSON.stringify(authority)) as AgentAuthority;
      recordAudit(tx, 'workspace:admin', 'workspace_settings', tx.tenantId);
      return JSON.parse(JSON.stringify(authority)) as AgentAuthority;
    },
  };

  function agentActorRole(data: TenantData, actorId: string | null): string | null {
    if (actorId === null) return null;
    return data.members.find((member) => member.principal_id === actorId)?.role ?? null;
  }

  function agentActorEmail(data: TenantData, actorId: string | null): string | null {
    if (actorId === null) return null;
    return data.members.find((member) => member.principal_id === actorId)?.email ?? null;
  }

  const agentActions: AgentActionLogReader = {
    async list(tx, query) {
      const limit = query.limit ?? DEFAULT_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
        throw new DomainError('VALIDATION_ERROR', `limit must be an integer between 1 and ${MAX_LIMIT}`);
      }
      const data = dataFor(tx.tenantId);
      const events: ActionLogEntry[] = [];
      for (const stored of data.agentPlans.values()) {
        const base = {
          plan_id: stored.id,
          title: stored.title,
          source: stored.source,
          step_count: stored.steps.length,
          auto: stored.auto,
        };
        events.push({
          ...base,
          id: `${stored.id}:proposed`,
          at: stored.created_at,
          event: 'proposed',
          actor_id: stored.principal_id,
          actor_role: agentActorRole(data, stored.principal_id),
          actor_email: agentActorEmail(data, stored.principal_id),
          objects: [],
        });
        if (stored.execution !== null) {
          const executionEvent =
            stored.execution.state === 'DONE' ? ('executed' as const) : ('failed' as const);
          const objects =
            executionEvent === 'executed'
              ? stored.execution.steps
                  .filter(
                    (outcome) =>
                      (outcome.state === 'done' || outcome.state === 'undone') &&
                      typeof outcome.result.object_id === 'string',
                  )
                  .sort((a, b) => a.step - b.step)
                  .slice(0, 5)
                  .map((outcome) => ({
                    id: outcome.result.object_id as string,
                    step: outcome.type,
                  }))
              : [];
          events.push({
            ...base,
            id: `${stored.id}:${executionEvent}`,
            at: stored.execution.finished_at,
            event: executionEvent,
            actor_id: stored.decided_by,
            actor_role: agentActorRole(data, stored.decided_by),
            actor_email: agentActorEmail(data, stored.decided_by),
            objects,
          });
          if (stored.execution.undone_at !== null) {
            events.push({
              ...base,
              id: `${stored.id}:undone`,
              at: stored.execution.undone_at,
              event: 'undone',
              actor_id: stored.execution.undone_by,
              actor_role: agentActorRole(data, stored.execution.undone_by),
              actor_email: agentActorEmail(data, stored.execution.undone_by),
              objects: [],
            });
          }
        }
        if (stored.state === 'REJECTED' && stored.decided_at !== null) {
          events.push({
            ...base,
            id: `${stored.id}:rejected`,
            at: stored.decided_at,
            event: 'rejected',
            actor_id: stored.decided_by,
            actor_role: agentActorRole(data, stored.decided_by),
            actor_email: agentActorEmail(data, stored.decided_by),
            objects: [],
          });
        }
      }
      events.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
      const offset = decodeCursor(query.cursor);
      return pageOf(events, offset, limit);
    },
  };

  const management: ManagementReader = {
    async summary(tx, days): Promise<ManagementSummary> {
      if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new DomainError('VALIDATION_ERROR', 'days must be an integer between 1 and 90');
      }
      const data = dataFor(tx.tenantId);
      const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
      const inWindow = (at: string): boolean => at >= since;

      const people = data.members.map((member) => {
        const actions = data.audit.filter(
          (event) => event.actor_id === member.principal_id && inWindow(event.created_at),
        );
        const last = actions.reduce<string | null>(
          (best, event) => (best === null || event.created_at > best ? event.created_at : best),
          null,
        );
        return {
          principal_id: member.principal_id,
          role: member.role,
          email: member.email,
          actions: actions.length,
          last_active_at: last,
        };
      });

      const storedPlans = [...data.agentPlans.values()];
      const agent = {
        pending: storedPlans.filter(planIsOpen).length,
        proposed: storedPlans.filter((stored) => inWindow(stored.created_at)).length,
        executed: storedPlans.filter(
          (stored) =>
            stored.decided_at !== null &&
            inWindow(stored.decided_at) &&
            (stored.state === 'DONE' || stored.state === 'UNDONE'),
        ).length,
        failed: storedPlans.filter(
          (stored) => stored.decided_at !== null && inWindow(stored.decided_at) && stored.state === 'FAILED',
        ).length,
        rejected: storedPlans.filter(
          (stored) => stored.decided_at !== null && inWindow(stored.decided_at) && stored.state === 'REJECTED',
        ).length,
        auto_steps: storedPlans
          .filter(
            (stored) =>
              stored.auto &&
              stored.execution !== null &&
              stored.execution.state === 'DONE' &&
              inWindow(stored.execution.finished_at),
          )
          .reduce((sum, stored) => sum + (stored.execution?.steps.length ?? 0), 0),
      };

      const windowJobs = [...data.jobs.values()].filter((job) => inWindow(job.updated_at));
      const imports = {
        running: windowJobs.filter(
          (job) => !['COMPLETE', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW'].includes(job.state),
        ).length,
        completed: windowJobs.filter((job) => job.state === 'COMPLETE').length,
        failed: windowJobs.filter((job) => job.state === 'FAILED').length,
      };

      const windowAudit = data.audit.filter((event) => inWindow(event.created_at));
      const records = {
        created: windowAudit.filter((event) => event.capability === 'object:create' && event.outcome === 'success').length,
        updated: windowAudit.filter((event) => event.capability === 'object:update' && event.outcome === 'success').length,
        archived: windowAudit.filter((event) => event.capability === 'object:archive' && event.outcome === 'success').length,
      };

      const recent = [...data.audit]
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, 20)
        .map((event) => ({
          at: event.created_at,
          actor_id: event.actor_id,
          capability: event.capability,
          target_type: event.target_type,
          outcome: event.outcome,
        }));

      return { since, days, people, agent, imports, records, recent };
    },
  };

  // M11c connector fake. Mirrors the port contract: states are sha256 only,
  // single use, bound to the acting principal and expire; one active run per
  // account; secrets stay inside the store and never appear on the
  // client-facing account shape.
  function toConnectorAccount(account: StoredConnectorAccount): ConnectorAccount {
    return {
      provider: account.provider,
      status: account.status,
      display_name: account.display_name,
      scopes: [...account.scopes],
      connected_by: account.connected_by,
      connected_at: account.connected_at,
      last_sync_at: account.last_sync_at,
      last_sync_status: account.last_sync_status,
      last_error: account.last_error,
    };
  }

  const connectors: ConnectorRepository = {
    async getAccount(tx, provider) {
      const account = dataFor(tx.tenantId).connectorAccounts.get(provider);
      return account === undefined ? null : toConnectorAccount(account);
    },

    async listAccounts(tx) {
      return [...dataFor(tx.tenantId).connectorAccounts.values()]
        .sort((a, b) => a.provider.localeCompare(b.provider))
        .map(toConnectorAccount);
    },

    async saveState(tx, input) {
      const ctx = ctxByTx.get(tx);
      dataFor(tx.tenantId).connectorStates.push({
        state_sha256: input.state_sha256,
        provider: input.provider,
        principal_id: ctx?.principalId ?? '',
        expires_at: input.expires_at,
        used_at: null,
      });
    },

    async consumeState(tx, stateSha256) {
      const data = dataFor(tx.tenantId);
      const ctx = ctxByTx.get(tx);
      const state = data.connectorStates.find((entry) => entry.state_sha256 === stateSha256);
      const timestamp = now();
      if (
        state === undefined ||
        state.used_at !== null ||
        state.expires_at <= timestamp ||
        state.principal_id !== ctx?.principalId
      ) {
        return null;
      }
      state.used_at = timestamp;
      return { provider: state.provider };
    },

    async upsertAccount(tx, provider, input) {
      const ctx = ctxByTx.get(tx);
      const account: StoredConnectorAccount = {
        provider,
        status: 'connected',
        display_name: input.display_name,
        scopes: [...input.scopes],
        connected_by: ctx?.principalId ?? '',
        connected_at: now(),
        last_sync_at: null,
        last_sync_status: null,
        last_error: null,
        secrets: input.secrets,
      };
      dataFor(tx.tenantId).connectorAccounts.set(provider, account);
      recordAudit(tx, 'workspace:admin', 'connector_account', provider, 'connected');
      return toConnectorAccount(account);
    },

    async disconnect(tx, provider) {
      const data = dataFor(tx.tenantId);
      const account = data.connectorAccounts.get(provider);
      if (account === undefined) return null;
      const oldSecrets = account.secrets;
      account.status = 'disconnected';
      account.secrets = null;
      account.last_sync_at = null;
      account.last_sync_status = null;
      account.last_error = null;
      recordAudit(tx, 'workspace:admin', 'connector_account', provider, 'disconnected');
      return oldSecrets;
    },

    async getSecrets(tx, provider) {
      return dataFor(tx.tenantId).connectorAccounts.get(provider)?.secrets ?? null;
    },

    async updateSecrets(tx, provider, secrets) {
      const account = dataFor(tx.tenantId).connectorAccounts.get(provider);
      if (account === undefined) {
        throw new DomainError('NOT_FOUND', 'Connector account not found');
      }
      account.secrets = secrets;
    },

    async createRun(tx, provider) {
      const data = dataFor(tx.tenantId);
      const account = data.connectorAccounts.get(provider);
      if (account === undefined || account.status !== 'connected') {
        throw new DomainError('NOT_FOUND', 'Connector account not found');
      }
      const active = [...data.connectorRuns.values()].some(
        (run) => run.provider === provider && (run.state === 'QUEUED' || run.state === 'RUNNING'),
      );
      if (active) {
        throw new DomainError('CONFLICT', 'A sync is already queued or running');
      }
      const ctx = ctxByTx.get(tx);
      const run: ConnectorSyncRun = {
        id: randomUUID(),
        provider,
        state: 'QUEUED',
        requested_by: ctx?.principalId ?? '',
        created_at: now(),
        started_at: null,
        finished_at: null,
        tables: {},
        error: null,
      };
      data.connectorRuns.set(run.id, run);
      recordAudit(tx, 'import:create', 'connector_sync', run.id, 'queued');
      return run;
    },

    async listRuns(tx, provider, limit) {
      const clamped = Math.min(Math.max(Math.trunc(limit), 1), 50);
      const sorted = [...dataFor(tx.tenantId).connectorRuns.values()].reverse();
      sorted.sort((a, b) => b.created_at.localeCompare(a.created_at));
      return sorted.filter((run) => run.provider === provider).slice(0, clamped);
    },

    async getRun(tx, id) {
      return dataFor(tx.tenantId).connectorRuns.get(id) ?? null;
    },

    async startRun(tx, id) {
      const run = dataFor(tx.tenantId).connectorRuns.get(id);
      if (run === undefined) throw new DomainError('NOT_FOUND', 'Connector sync run not found');
      if (run.state !== 'QUEUED') {
        throw new DomainError('CONFLICT', 'Only a queued run can start');
      }
      run.state = 'RUNNING';
      run.started_at = now();
      return run;
    },

    async finishRun(tx, id, input) {
      const data = dataFor(tx.tenantId);
      const run = data.connectorRuns.get(id);
      if (run === undefined) throw new DomainError('NOT_FOUND', 'Connector sync run not found');
      if (run.state !== 'RUNNING') {
        throw new DomainError('CONFLICT', 'Only a running run can finish');
      }
      run.state = input.state;
      run.finished_at = now();
      run.tables = input.tables;
      run.error = input.error ?? null;
      const account = data.connectorAccounts.get(run.provider);
      if (account !== undefined) {
        account.last_sync_at = run.finished_at;
        account.last_sync_status = input.state;
        account.last_error = input.error ?? null;
        if (input.account_error === true) account.status = 'error';
      }
      return run;
    },
  };

  // M11c diagnostics fake: collect returns the seeded ReadinessRaw (or the
  // empty one), snapshots save and list newest first.
  const diagnostics: DiagnosticsRepository = {
    async collect(tx) {
      return dataFor(tx.tenantId).readinessRaw ?? emptyReadinessRaw();
    },

    async saveSnapshot(tx, input) {
      const ctx = ctxByTx.get(tx);
      const snapshot: DiagnosticSnapshot = {
        id: randomUUID(),
        created_at: now(),
        created_by: ctx?.principalId ?? '',
        overall_level: input.overall_level,
        areas: { ...input.areas },
      };
      dataFor(tx.tenantId).diagnosticSnapshots.push(snapshot);
      recordAudit(tx, 'audit:read', 'diagnostic_snapshot', snapshot.id);
      return snapshot;
    },

    async listSnapshots(tx, limit) {
      const clamped = Math.min(Math.max(Math.trunc(limit), 1), 50);
      // Newest first; snapshots saved in the same millisecond keep reverse
      // insertion order so the later save still sorts first.
      const sorted = [...dataFor(tx.tenantId).diagnosticSnapshots].reverse();
      sorted.sort((a, b) => b.created_at.localeCompare(a.created_at));
      return sorted.slice(0, clamped);
    },
  };

  // M11d setup fake: runs keep their items inline; setupRunImports enforces
  // one run per import; the queue rows are cross-tenant like the real table.
  const SETUP_ALLOWED_STATES = new Set([
    'CREATED',
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
    'AWAITING_APPROVAL',
  ]);

  const setup: SetupRepository = {
    async create(tx, items) {
      const data = dataFor(tx.tenantId);
      const ctx = ctxByTx.get(tx);
      if (items.length < 1 || items.length > 10) {
        throw new DomainError('VALIDATION_ERROR', 'A setup run needs between 1 and 10 imports');
      }
      const seen = new Set<string>();
      for (const item of items) {
        if (seen.has(item.import_id)) {
          throw new DomainError('CONFLICT', 'An import can only appear once in a setup run');
        }
        seen.add(item.import_id);
        const job = data.jobs.get(item.import_id);
        if (job === undefined) {
          throw new DomainError('NOT_FOUND', 'Import not found');
        }
        if (data.setupRunImports.has(item.import_id)) {
          throw new DomainError('CONFLICT', 'Import already belongs to a setup run');
        }
        if (!SETUP_ALLOWED_STATES.has(job.state)) {
          throw new DomainError('CONFLICT', `Import in state ${job.state} cannot join a setup run`);
        }
      }
      const timestamp = now();
      const run: SetupRun = {
        id: randomUUID(),
        state: 'RUNNING',
        created_by: ctx?.principalId ?? '',
        created_at: timestamp,
        finished_at: null,
        undone_at: null,
        items: items.map((item) => ({
          import_id: item.import_id,
          label: item.label,
          source: item.source,
          status: 'working',
          reasons: [],
          notes: [],
          records: null,
        })),
        summary: null,
      };
      data.setupRuns.set(run.id, run);
      for (const item of items) {
        data.setupRunImports.set(item.import_id, run.id);
      }
      setupQueueEntries.push({
        run_id: run.id,
        tenant_id: tx.tenantId,
        principal_id: ctx?.principalId ?? '',
        available_at: Date.now(),
        locked_until: null,
      });
      recordAudit(tx, 'import:create', 'setup_run', run.id, 'started');
      return run;
    },

    async get(tx, id) {
      const run = dataFor(tx.tenantId).setupRuns.get(id);
      return run === undefined ? null : structuredClone(run);
    },

    async list(tx, limit) {
      const clamped = Math.min(Math.max(Math.trunc(limit), 1), 20);
      return [...dataFor(tx.tenantId).setupRuns.values()]
        .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
        .slice(0, clamped)
        .map((run) => structuredClone(run));
    },

    async save(tx, id, input) {
      const data = dataFor(tx.tenantId);
      const run = data.setupRuns.get(id);
      if (run === undefined) throw new DomainError('NOT_FOUND', 'Setup run not found');
      const nothingWorking = !input.items.some((item) => item.status === 'working');
      const finished =
        input.state === 'DONE' ||
        input.state === 'FAILED' ||
        (input.state === 'NEEDS_REVIEW' && nothingWorking);
      const updated: SetupRun = {
        ...run,
        state: input.state,
        items: input.items.map((item) => ({
          ...item,
          reasons: [...item.reasons],
          notes: [...item.notes],
        })),
        summary: input.summary === null ? null : { ...input.summary, records_by_type: { ...input.summary.records_by_type } },
        finished_at: finished ? now() : run.finished_at,
      };
      data.setupRuns.set(id, updated);
      return structuredClone(updated);
    },

    async recordAuto() {
      // Audit only; the fake keeps no audit for setup runs.
    },

    async markUndone(tx, id) {
      const data = dataFor(tx.tenantId);
      const run = data.setupRuns.get(id);
      if (run === undefined) throw new DomainError('NOT_FOUND', 'Setup run not found');
      if (run.state !== 'DONE' && run.state !== 'NEEDS_REVIEW') {
        throw new DomainError('CONFLICT', 'Only a finished setup run can be undone');
      }
      const updated: SetupRun = {
        ...run,
        state: 'UNDONE',
        undone_at: now(),
        items: run.items.map((item) => ({ ...item, status: 'undone', reasons: [], records: null, notes: [...item.notes] })),
        summary: run.summary,
      };
      data.setupRuns.set(id, updated);
      recordAudit(tx, 'import:execute', 'setup_run', id, 'undone');
      return structuredClone(updated);
    },
  };

  const setupQueue: SetupQueue = {
    async claim(limit, lockSecs) {
      const timestamp = Date.now();
      const available = setupQueueEntries
        .filter(
          (entry) =>
            entry.available_at <= timestamp &&
            (entry.locked_until === null || entry.locked_until <= timestamp),
        )
        .sort((a, b) => a.available_at - b.available_at)
        .slice(0, Math.max(1, Math.trunc(limit)));
      const claimed: Array<{ run_id: string; tenant_id: string; principal_id: string }> = [];
      for (const entry of available) {
        entry.locked_until = timestamp + lockSecs * 1000;
        claimed.push({
          run_id: entry.run_id,
          tenant_id: entry.tenant_id,
          principal_id: entry.principal_id,
        });
      }
      return claimed;
    },

    async done(runId) {
      const index = setupQueueEntries.findIndex((entry) => entry.run_id === runId);
      if (index !== -1) setupQueueEntries.splice(index, 1);
    },

    async retry(runId, retryAfterSecs) {
      const entry = setupQueueEntries.find((item) => item.run_id === runId);
      if (entry === undefined) return;
      entry.locked_until = null;
      entry.available_at = Date.now() + retryAfterSecs * 1000;
    },
  };

  // M11d playbook fake: records keep step snapshots on runs; setStep applies
  // the done/DONE/reopen rules of the port comment.
  function openRunsFor(data: TenantData, playbookId: string): number {
    let count = 0;
    for (const run of data.playbookRuns.values()) {
      if (run.playbook_id === playbookId && run.state === 'OPEN') count += 1;
    }
    return count;
  }

  function playbookView(data: TenantData, playbook: PlaybookRecord): PlaybookRecord {
    return { ...playbook, steps: playbook.steps.map((step) => ({ ...step })), open_runs: openRunsFor(data, playbook.id) };
  }

  function runView(run: PlaybookRunRecord): PlaybookRunRecord {
    return {
      ...run,
      steps: run.steps.map((step) => ({ ...step })),
    };
  }

  function objectLabel(record: ObjectRecord): string {
    const name = record.data.name ?? record.data.title ?? record.data.email;
    return typeof name === 'string' && name.length > 0 ? name : `record ${record.id.slice(0, 8)}`;
  }

  const playbooks: PlaybookRepository = {
    async list(tx, query) {
      const data = dataFor(tx.tenantId);
      const items = [...data.playbooks.values()]
        .filter((playbook) => query.include_archived === true || !playbook.archived)
        .sort((a, b) => {
          if (a.archived !== b.archived) return a.archived ? 1 : -1;
          return a.title.localeCompare(b.title);
        })
        .map((playbook) => playbookView(data, playbook));
      return items;
    },

    async get(tx, id) {
      const data = dataFor(tx.tenantId);
      const playbook = data.playbooks.get(id);
      return playbook === undefined ? null : playbookView(data, playbook);
    },

    async getByKey(tx, key) {
      const data = dataFor(tx.tenantId);
      for (const playbook of data.playbooks.values()) {
        if (playbook.key === key) return playbookView(data, playbook);
      }
      return null;
    },

    async installStarters(tx, starters) {
      const data = dataFor(tx.tenantId);
      let inserted = 0;
      for (const starter of starters) {
        const exists = [...data.playbooks.values()].some((playbook) => playbook.key === starter.key);
        if (exists) continue;
        const id = randomUUID();
        data.playbooks.set(id, {
          id,
          key: starter.key,
          title: starter.title,
          description: starter.description,
          applies_to: starter.applies_to,
          steps: starter.steps.map((step) => ({ ...step })),
          source: 'starter',
          archived: false,
          open_runs: 0,
        });
        inserted += 1;
      }
      if (inserted > 0) {
        recordAudit(tx, 'workspace:admin', 'playbook', null, 'installed');
      }
      return inserted;
    },

    async create(tx, input) {
      const data = dataFor(tx.tenantId);
      if (typeof input.key !== 'string' || !/^[a-z][a-z0-9-]{1,59}$/.test(input.key)) {
        throw new DomainError('VALIDATION_ERROR', 'Playbook key must match ^[a-z][a-z0-9-]{1,59}$');
      }
      if (typeof input.title !== 'string' || input.title.trim().length < 1 || input.title.length > 120) {
        throw new DomainError('VALIDATION_ERROR', 'Playbook title must be 1 to 120 characters');
      }
      if (!Array.isArray(input.steps) || input.steps.length < 1 || input.steps.length > 20) {
        throw new DomainError('VALIDATION_ERROR', 'A playbook needs between 1 and 20 steps');
      }
      for (const playbook of data.playbooks.values()) {
        if (playbook.key === input.key) {
          throw new DomainError('CONFLICT', 'A playbook with this key already exists');
        }
      }
      const record: PlaybookRecord = {
        id: randomUUID(),
        key: input.key,
        title: input.title.trim(),
        description: input.description,
        applies_to: input.applies_to,
        steps: input.steps.map((step) => ({ ...step })),
        source: 'custom',
        archived: false,
        open_runs: 0,
      };
      data.playbooks.set(record.id, record);
      recordAudit(tx, 'workspace:admin', 'playbook', record.id, 'created');
      return playbookView(data, record);
    },

    async update(tx, id, patch) {
      const data = dataFor(tx.tenantId);
      const playbook = data.playbooks.get(id);
      if (playbook === undefined) throw new DomainError('NOT_FOUND', 'Playbook not found');
      if (patch.title !== undefined) playbook.title = patch.title;
      if (patch.description !== undefined) playbook.description = patch.description;
      if (patch.steps !== undefined) playbook.steps = patch.steps.map((step) => ({ ...step }));
      if (patch.archived !== undefined) playbook.archived = patch.archived;
      recordAudit(tx, 'workspace:admin', 'playbook', id, 'updated');
      return playbookView(data, playbook);
    },

    async startRun(tx, input) {
      const data = dataFor(tx.tenantId);
      const playbook = data.playbooks.get(input.playbook_id);
      if (playbook === undefined || playbook.archived) {
        throw new DomainError('NOT_FOUND', 'Playbook not found');
      }
      const record = data.objects.get(input.object_id);
      if (record === undefined || record.deleted_at !== null) {
        throw new DomainError('NOT_FOUND', 'Record not found');
      }
      const type = data.objectTypes.get(record.type_id);
      if (playbook.applies_to !== null && (type === undefined || type.key !== playbook.applies_to)) {
        throw new DomainError('VALIDATION_ERROR', 'This playbook does not apply to this record type');
      }
      for (const run of data.playbookRuns.values()) {
        if (run.playbook_id === playbook.id && run.object_id === input.object_id && run.state === 'OPEN') {
          throw new DomainError('CONFLICT', 'An open run of this playbook already exists on the record');
        }
      }
      const ctx = ctxByTx.get(tx);
      const run: PlaybookRunRecord = {
        id: randomUUID(),
        playbook_id: playbook.id,
        playbook_key: playbook.key,
        playbook_title: playbook.title,
        object_id: record.id,
        object_label: objectLabel(record),
        object_type: type?.key ?? '',
        state: 'OPEN',
        steps: playbook.steps.map((step) => ({
          ...step,
          done: false,
          done_by: null,
          done_at: null,
        })),
        started_by: ctx?.principalId ?? '',
        started_at: now(),
        finished_at: null,
        due_at: input.due_at ?? null,
      };
      data.playbookRuns.set(run.id, run);
      recordAudit(tx, 'object:update', 'playbook_run', run.id, 'started');
      return runView(run);
    },

    async listRuns(tx, query) {
      const data = dataFor(tx.tenantId);
      const items = [...data.playbookRuns.values()]
        .filter((run) => query.object_id === undefined || run.object_id === query.object_id)
        .filter((run) => query.state === undefined || run.state === query.state)
        .filter((run) => query.started_by === undefined || run.started_by === query.started_by)
        .sort((a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id))
        .map(runView);
      const offset = decodeCursor(query.cursor);
      const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
      return pageOf(items, offset, limit);
    },

    async getRun(tx, id) {
      const run = dataFor(tx.tenantId).playbookRuns.get(id);
      return run === undefined ? null : runView(run);
    },

    async setStep(tx, runId, index, done) {
      const data = dataFor(tx.tenantId);
      const run = data.playbookRuns.get(runId);
      if (run === undefined) throw new DomainError('NOT_FOUND', 'Playbook run not found');
      if (run.state !== 'OPEN') {
        throw new DomainError('CONFLICT', 'Only an open playbook run can be changed');
      }
      if (!Number.isInteger(index) || index < 0 || index >= run.steps.length) {
        throw new DomainError('VALIDATION_ERROR', 'Step index is out of range');
      }
      const ctx = ctxByTx.get(tx);
      const timestamp = now();
      const steps = run.steps.map((step, stepIndex) =>
        stepIndex === index
          ? { ...step, done, done_by: done ? (ctx?.principalId ?? null) : null, done_at: done ? timestamp : null }
          : { ...step },
      );
      const allDone = steps.every((step) => step.done);
      // setStep only runs on OPEN runs, so a DONE run never reopens here; the
      // port's reopen rule applies to runs that finished while still OPEN.
      const state: PlaybookRunRecord['state'] = allDone ? 'DONE' : 'OPEN';
      const finishedAt: string | null = allDone ? timestamp : null;
      const updated: PlaybookRunRecord = { ...run, steps, state, finished_at: finishedAt };
      data.playbookRuns.set(runId, updated);
      recordAudit(tx, 'object:update', 'playbook_run', runId, 'step');
      return runView(updated);
    },

    async cancelRun(tx, runId) {
      const data = dataFor(tx.tenantId);
      const run = data.playbookRuns.get(runId);
      if (run === undefined) throw new DomainError('NOT_FOUND', 'Playbook run not found');
      if (run.state !== 'OPEN') {
        throw new DomainError('CONFLICT', 'Only an open playbook run can be cancelled');
      }
      const updated: PlaybookRunRecord = { ...run, state: 'CANCELLED', finished_at: now() };
      data.playbookRuns.set(runId, updated);
      recordAudit(tx, 'object:update', 'playbook_run', runId, 'cancelled');
      return runView(updated);
    },
  };

  return {
    uow,
    objectTypes,
    objects,
    relations,
    idempotency,
    authorizer,
    audit,
    imports,
    importQueue,
    artifacts,
    access,
    preferences,
    history,
    customFields,
    apiKeys,
    apiKeyDirectory,
    webhooks,
    workspaceSettings,
    relationTypes,
    members,
    invitations,
    invitationDirectory,
    invitationAcceptor,
    lifecycle,
    retention,
    aiSettings,
    customFieldEditor,
    agentPlans,
    agentAuthority,
    agentActions,
    management,
    connectors,
    diagnostics,
    setup,
    setupQueue,
    playbooks,
    seedAuditEvents(tenantId: string, events: AuditEvent[]) {
      dataFor(tenantId).audit.push(...events);
    },
    seedMember(tenantId: string, member: WorkspaceMember) {
      dataFor(tenantId).members.push({ ...member, capabilities: [...member.capabilities] });
    },
    seedWorkspaceName(tenantId: string, name: string) {
      dataFor(tenantId).workspaceName = name;
    },
    seedRelationType(tenantId: string, key: string, id: string) {
      dataFor(tenantId).relationTypes.set(key, { id, key });
    },
    seedObjectVersion(tenantId: string, objectId: string, version: ObjectVersion) {
      const data = dataFor(tenantId);
      const list = data.objectVersions.get(objectId) ?? [];
      list.push({ ...version, data: { ...version.data } });
      data.objectVersions.set(objectId, list);
    },
    seedReadiness(tenantId: string, raw: ReadinessRaw) {
      dataFor(tenantId).readinessRaw = raw;
    },
    seedConnectedConnector(tenantId: string, provider: ConnectorProvider) {
      const data = dataFor(tenantId);
      data.connectorAccounts.set(provider, {
        provider,
        status: 'connected',
        display_name: 'Example workspace',
        scopes: ['crm.objects.contacts.read'],
        connected_by: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        connected_at: now(),
        last_sync_at: null,
        last_sync_status: null,
        last_error: null,
        secrets: {
          access_token_sealed: 'v1.c2VlZGVk.aXY.a2l0dGVu',
          refresh_token_sealed: null,
          token_expires_at: null,
          api_base: null,
        },
      });
    },
    seedCrmTypes(tenantId: string) {
      const data = dataFor(tenantId);
      for (const fixtureName of ['object-types.v1.json', 'crm-types.v1.json']) {
        const fixture = JSON.parse(
          readFileSync(
            new URL(`../../../../tests/fixtures/${fixtureName}`, import.meta.url),
            'utf8',
          ),
        ) as {
          object_types?: Array<{ key: string; version?: number; schema_json: Record<string, unknown> }>;
          relation_types?: Array<{ key: string }>;
        };
        for (const type of fixture.object_types ?? []) {
          const exists = [...data.objectTypes.values()].some(
            (existing) => existing.key === type.key && existing.version === (type.version ?? 1),
          );
          if (exists) continue;
          const id = randomUUID();
          data.objectTypes.set(id, {
            id,
            key: type.key,
            version: type.version ?? 1,
            schema_json: type.schema_json,
            status: 'published',
          });
        }
        for (const relationType of fixture.relation_types ?? []) {
          if (!data.relationTypes.has(relationType.key)) {
            data.relationTypes.set(relationType.key, { id: randomUUID(), key: relationType.key });
          }
        }
      }
    },
    async close() {},
  };
}
