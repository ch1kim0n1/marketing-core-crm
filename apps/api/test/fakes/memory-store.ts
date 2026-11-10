import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  DomainError,
  IMPORT_TRANSITIONS,
  type AccessReader,
  type Preferences,
  type PreferencesRepository,
  type ApprovalRecord,
  type ArtifactStore,
  type AuditEvent,
  type AuditReader,
  type Authorizer,
  type Capability,
  type CompiledPlanRecord,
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
  type QueueItem,
  type ReconciliationCounts,
  type Relation,
  type RelationIntent,
  type RelationRepository,
  type SourceArtifact,
  type StagingRow,
  type StoredResponse,
  type TenantContext,
  type TenantTx,
  type UnitOfWork,
  type ValidationRunRecord,
  type WorkspaceMember,
} from '@bc/contracts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

interface TenantData {
  objectTypes: Map<string, ObjectType>;
  objects: Map<string, ObjectRecord>;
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
  seedAuditEvents(tenantId: string, events: AuditEvent[]): void;
  seedMember(tenantId: string, member: WorkspaceMember): void;
  seedRelationType(tenantId: string, key: string, id: string): void;
  /**
   * Publishes every object and relation type from tests/fixtures
   * object-types.v1.json and crm-types.v1.json for the tenant, mirroring the
   * production seed. Idempotent per key+version.
   */
  seedCrmTypes(tenantId: string): void;
  close(): Promise<void>;
}

// In-memory implementation of the domain ports for tests and local dev. All
// state is partitioned by tenantId; there is no cross-tenant visibility.
export function createMemoryStore(): MemoryStore {
  const tenants = new Map<string, TenantData>();
  const ctxByTx = new WeakMap<TenantTx, TenantContext>();

  function dataFor(tenantId: string): TenantData {
    let data = tenants.get(tenantId);
    if (data === undefined) {
      data = {
        objectTypes: new Map(),
        objects: new Map(),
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
  ): void {
    const ctx = ctxByTx.get(tx);
    dataFor(tx.tenantId).audit.push({
      id: randomUUID(),
      actor_id: ctx?.principalId ?? null,
      capability,
      target_type: targetType,
      target_id: targetId,
      request_id: ctx?.requestId ?? '',
      outcome: 'success',
      created_at: now(),
    });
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
      try {
        return await fn(tx);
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
    seedAuditEvents(tenantId: string, events: AuditEvent[]) {
      dataFor(tenantId).audit.push(...events);
    },
    seedMember(tenantId: string, member: WorkspaceMember) {
      dataFor(tenantId).members.push({ ...member, capabilities: [...member.capabilities] });
    },
    seedRelationType(tenantId: string, key: string, id: string) {
      dataFor(tenantId).relationTypes.set(key, { id, key });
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
