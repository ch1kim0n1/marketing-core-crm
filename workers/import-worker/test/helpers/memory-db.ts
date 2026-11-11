import { randomUUID } from 'node:crypto';

import { DomainError, IMPORT_TRANSITIONS } from '@bc/contracts';
import type {
  ArtifactStore,
  AuditEvent,
  AuditReader,
  Authorizer,
  ConnectorAccount,
  ConnectorProvider,
  ConnectorRepository,
  ConnectorSecrets,
  ConnectorSyncQueue,
  ConnectorSyncRun,
  FilterAst,
  IdempotencyKey,
  IdempotencyStore,
  ImportJob,
  ImportJobMetadata,
  ImportQueue,
  ImportRepository,
  ImportState,
  ImportTask,
  MappingIr,
  MappingRevisionRecord,
  CompiledPlanRecord,
  ApprovalRecord,
  ObjectRecord,
  ObjectType,
  ObjectTypeRepository,
  ObjectRepository,
  Page,
  QueueItem,
  Relation,
  RelationIntent,
  RelationIntentInput,
  RelationRepository,
  ReconciliationCounts,
  SourceArtifact,
  StagingRow,
  StagingRowInput,
  StoredResponse,
  TenantContext,
  TenantTx,
  UnitOfWork,
  Uuid,
  ValidationRunRecord,
} from '@bc/contracts';

// In-memory fakes for worker unit tests. Semantics mirror the contract ports;
// the real implementations are @bc/db's job. Not a security boundary.

const TX: TenantTx = { tenantId: 'tenant' } as TenantTx;

export class MemoryUow implements UnitOfWork {
  async withTenant<T>(_ctx: TenantContext, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
    return fn(TX);
  }
}

function matchFilter(record: ObjectRecord, filter: FilterAst | undefined): boolean {
  if (filter === undefined) return true;
  const evalNode = (node: FilterAst | { field: string; cmp: string; value?: unknown }): boolean => {
    if ('op' in node) {
      const results = node.clauses.map((c) => evalNode(c as FilterAst));
      return node.op === 'and' ? results.every(Boolean) : results.some(Boolean);
    }
    const clause = node as { field: string; cmp: string; value?: unknown };
    const actual = record.data[clause.field];
    switch (clause.cmp) {
      case 'eq': return actual === clause.value;
      case 'neq': return actual !== clause.value;
      case 'contains': return typeof actual === 'string' && typeof clause.value === 'string' && actual.includes(clause.value);
      case 'gt': return typeof actual === 'number' && typeof clause.value === 'number' && actual > clause.value;
      case 'gte': return typeof actual === 'number' && typeof clause.value === 'number' && actual >= clause.value;
      case 'lt': return typeof actual === 'number' && typeof clause.value === 'number' && actual < clause.value;
      case 'lte': return typeof actual === 'number' && typeof clause.value === 'number' && actual <= clause.value;
      case 'is_null': return actual === null || actual === undefined;
      case 'not_null': return actual !== null && actual !== undefined;
      default: return false;
    }
  };
  return evalNode(filter);
}

export class MemoryObjects implements ObjectRepository {
  readonly records: ObjectRecord[] = [];

  async create(_tx: TenantTx, input: { type_id: Uuid; data: Record<string, unknown>; source_ref?: Record<string, unknown> }): Promise<ObjectRecord> {
    const now = new Date().toISOString();
    const record: ObjectRecord = {
      id: randomUUID(),
      tenant_id: 'tenant',
      type_id: input.type_id,
      data: input.data,
      version: 1,
      source_ref: input.source_ref ?? null,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    };
    this.records.push(record);
    return record;
  }

  async get(_tx: TenantTx, id: Uuid): Promise<ObjectRecord | null> {
    return this.records.find((r) => r.id === id && r.deleted_at === null) ?? null;
  }

  async list(_tx: TenantTx, query: { type_id?: Uuid; filter?: FilterAst; cursor?: string; limit?: number }): Promise<Page<ObjectRecord>> {
    const limit = query.limit ?? 50;
    const offset = query.cursor === undefined ? 0 : Number.parseInt(query.cursor, 10);
    const filtered = this.records.filter(
      (r) => r.deleted_at === null && (query.type_id === undefined || r.type_id === query.type_id) && matchFilter(r, query.filter),
    );
    const items = filtered.slice(offset, offset + limit);
    const next = offset + limit < filtered.length ? String(offset + limit) : null;
    return { items, nextCursor: next };
  }

  private matching(query: { type_id: Uuid; filter?: FilterAst }): ObjectRecord[] {
    return this.records.filter((r) => r.deleted_at === null && r.type_id === query.type_id && matchFilter(r, query.filter));
  }

  async count(_tx: TenantTx, query: { type_id: Uuid; filter?: FilterAst }): Promise<number> {
    return this.matching(query).length;
  }

  async aggregate(
    _tx: TenantTx,
    query: { type_id: Uuid; group_by: string; sum_field?: string; filter?: FilterAst },
  ): Promise<Array<{ key: string | null; count: number; sum: number | null }>> {
    const groups = new Map<string | null, { count: number; sum: number | null }>();
    for (const r of this.matching(query)) {
      const raw = r.data[query.group_by];
      const key = raw === undefined || raw === null ? null : String(raw);
      const group = groups.get(key) ?? { count: 0, sum: null };
      group.count += 1;
      if (query.sum_field !== undefined) {
        const v = r.data[query.sum_field];
        const n = typeof v === 'number' ? v : typeof v === 'string' && /^-?[0-9]+([.][0-9]+)?$/.test(v) ? Number(v) : null;
        if (n !== null) group.sum = (group.sum ?? 0) + n;
      }
      groups.set(key, group);
    }
    return [...groups.entries()]
      .map(([key, g]) => ({ key, count: g.count, sum: g.sum }))
      .sort((a, b) => (a.key === null ? 1 : b.key === null ? -1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  async update(): Promise<ObjectRecord> {
    throw new DomainError('VALIDATION_ERROR', 'not implemented in memory fake');
  }
  async archive(): Promise<ObjectRecord> {
    throw new DomainError('VALIDATION_ERROR', 'not implemented in memory fake');
  }
}

export class MemoryObjectTypes implements ObjectTypeRepository {
  readonly types: ObjectType[] = [];

  seed(types: Array<{ key: string; version?: number; schema_json: Record<string, unknown>; status?: ObjectType['status'] }>): void {
    for (const t of types) {
      this.types.push({
        id: randomUUID(),
        key: t.key,
        version: t.version ?? 1,
        schema_json: t.schema_json,
        status: t.status ?? 'published',
      });
    }
  }

  async createDraft(): Promise<ObjectType> {
    throw new DomainError('VALIDATION_ERROR', 'not implemented in memory fake');
  }
  async publish(): Promise<ObjectType> {
    throw new DomainError('VALIDATION_ERROR', 'not implemented in memory fake');
  }
  async getById(_tx: TenantTx, id: Uuid): Promise<ObjectType | null> {
    return this.types.find((t) => t.id === id) ?? null;
  }
  async getPublished(_tx: TenantTx, key: string, version: number): Promise<ObjectType | null> {
    return this.types.find((t) => t.key === key && t.version === version && t.status === 'published') ?? null;
  }
  async listPublished(tx: TenantTx): Promise<ObjectType[]> {
    void tx;
    return this.types.filter((t) => t.status === 'published');
  }
  async list(_tx: TenantTx, query: { status?: ObjectType['status'] }): Promise<ObjectType[]> {
    return this.types.filter((t) => query.status === undefined || t.status === query.status);
  }
}

export class MemoryRelations implements RelationRepository {
  readonly relations: Relation[] = [];

  async create(_tx: TenantTx, input: { relation_type_id: Uuid; source_id: Uuid; target_id: Uuid }): Promise<Relation> {
    const relation: Relation = {
      id: randomUUID(),
      relation_type_id: input.relation_type_id,
      source_id: input.source_id,
      target_id: input.target_id,
      created_at: new Date().toISOString(),
    };
    this.relations.push(relation);
    return relation;
  }

  async delete(_tx: TenantTx, id: Uuid): Promise<Relation> {
    const index = this.relations.findIndex((r) => r.id === id);
    if (index === -1) throw new DomainError('NOT_FOUND', 'relation not found');
    return this.relations.splice(index, 1)[0]!;
  }

  async listForObject(_tx: TenantTx, objectId: Uuid): Promise<Relation[]> {
    return this.relations.filter((r) => r.source_id === objectId || r.target_id === objectId).slice(0, 200);
  }
}

interface StoredJob {
  job: ImportJob;
}

export class MemoryImports implements ImportRepository {
  readonly jobs = new Map<Uuid, StoredJob>();
  readonly artifacts = new Map<Uuid, SourceArtifact>();
  readonly mappings = new Map<Uuid, MappingRevisionRecord[]>();
  readonly plans = new Map<Uuid, CompiledPlanRecord[]>();
  readonly validations = new Map<Uuid, ValidationRunRecord[]>();
  readonly staging = new Map<Uuid, StagingRow[]>();
  readonly intents = new Map<Uuid, RelationIntent[]>();
  readonly batches = new Map<string, { state: string; row_count: number }>();
  readonly lineage = new Map<Uuid, Uuid>();
  readonly fieldSources = new Map<Uuid, Record<string, string>>();
  readonly relationTypes = new Map<string, { id: Uuid; key: string }>();

  seedRelationType(key: string): void {
    this.relationTypes.set(key, { id: randomUUID(), key });
  }

  seedJob(input: { id?: Uuid; artifact_id: Uuid; state: ImportState; created_by?: Uuid; metadata?: ImportJobMetadata }): ImportJob {
    const now = new Date().toISOString();
    const job: ImportJob = {
      id: input.id ?? randomUUID(),
      artifact_id: input.artifact_id,
      state: input.state,
      job_revision: 1,
      current_mapping_revision: 0,
      created_by: input.created_by ?? randomUUID(),
      metadata: input.metadata ?? {},
      created_at: now,
      updated_at: now,
    };
    this.jobs.set(job.id, { job });
    return job;
  }

  seedArtifact(input: { id?: Uuid; sha256: string; uploaded_by?: Uuid; filename: string; size_bytes: number }): SourceArtifact {
    const id = input.id ?? randomUUID();
    const artifact: SourceArtifact = {
      id,
      sha256: input.sha256,
      storage_key: `tenant/test/imports/${id}/raw`,
      uploaded_by: input.uploaded_by ?? randomUUID(),
      metadata: { filename: input.filename, size_bytes: input.size_bytes },
      created_at: new Date().toISOString(),
    };
    this.artifacts.set(id, artifact);
    return artifact;
  }

  async createArtifact(_tx: TenantTx, input: { id: Uuid; sha256: string; uploaded_by: Uuid; filename: string; size_bytes: number }): Promise<SourceArtifact> {
    return this.seedArtifact(input);
  }
  async getArtifact(_tx: TenantTx, id: Uuid): Promise<SourceArtifact | null> {
    return this.artifacts.get(id) ?? null;
  }
  async findPriorImportBySha(_tx: TenantTx, sha256: string, excludeImportId: Uuid): Promise<ImportJob | null> {
    let best: ImportJob | null = null;
    for (const [id, stored] of this.jobs) {
      if (id === excludeImportId) continue;
      const artifact = this.artifacts.get(stored.job.artifact_id);
      if (artifact?.sha256 === sha256 && (best === null || stored.job.created_at > best.created_at)) {
        best = stored.job;
      }
    }
    return best;
  }

  async createJob(_tx: TenantTx, input: { artifact_id: Uuid; created_by: Uuid; metadata: ImportJobMetadata }): Promise<ImportJob> {
    return this.seedJob({ artifact_id: input.artifact_id, state: 'CREATED', created_by: input.created_by, metadata: input.metadata });
  }
  async getJob(_tx: TenantTx, id: Uuid): Promise<ImportJob | null> {
    return this.jobs.get(id)?.job ?? null;
  }

  async transition(_tx: TenantTx, id: Uuid, input: { from: ImportState; to: ImportState; expectedRevision: number; actor: Uuid; metadataPatch?: ImportJobMetadata }): Promise<ImportJob> {
    const stored = this.jobs.get(id);
    if (stored === undefined) throw new DomainError('NOT_FOUND', 'import job not found');
    const job = stored.job;
    if (job.job_revision !== input.expectedRevision) {
      throw new DomainError('VERSION_CONFLICT', 'stale job revision');
    }
    if (!IMPORT_TRANSITIONS[job.state].includes(input.to)) {
      throw new DomainError('INVALID_IMPORT_STATE', `cannot move ${job.state} to ${input.to}`);
    }
    void input.from;
    job.state = input.to;
    job.job_revision += 1;
    job.updated_at = new Date().toISOString();
    if (input.metadataPatch !== undefined) {
      job.metadata = { ...job.metadata, ...input.metadataPatch };
    }
    return job;
  }

  async patchMetadata(_tx: TenantTx, id: Uuid, patch: ImportJobMetadata): Promise<void> {
    const stored = this.jobs.get(id);
    if (stored !== undefined) stored.job.metadata = { ...stored.job.metadata, ...patch };
  }

  async addMappingRevision(_tx: TenantTx, importId: Uuid, input: { ir: MappingIr; ir_sha256: string; created_by: Uuid }): Promise<MappingRevisionRecord> {
    const list = this.mappings.get(importId) ?? [];
    const record: MappingRevisionRecord = {
      id: randomUUID(),
      import_id: importId,
      revision: list.length + 1,
      ir_json: input.ir,
      ir_sha256: input.ir_sha256,
      created_by: input.created_by,
      created_at: new Date().toISOString(),
    };
    list.push(record);
    this.mappings.set(importId, list);
    const stored = this.jobs.get(importId);
    if (stored !== undefined) stored.job.current_mapping_revision = record.revision;
    return record;
  }

  async getCurrentMapping(_tx: TenantTx, importId: Uuid): Promise<MappingRevisionRecord | null> {
    const list = this.mappings.get(importId) ?? [];
    return list[list.length - 1] ?? null;
  }

  async saveCompiledPlan(_tx: TenantTx, input: Omit<CompiledPlanRecord, 'id' | 'created_at'>): Promise<CompiledPlanRecord> {
    const list = this.plans.get(input.import_id) ?? [];
    const record: CompiledPlanRecord = { ...input, id: randomUUID(), created_at: new Date().toISOString() };
    list.push(record);
    this.plans.set(input.import_id, list);
    return record;
  }
  async getCompiledPlan(_tx: TenantTx, id: Uuid): Promise<CompiledPlanRecord | null> {
    for (const list of this.plans.values()) {
      const found = list.find((p) => p.id === id);
      if (found !== undefined) return found;
    }
    return null;
  }
  async saveValidationRun(_tx: TenantTx, input: Omit<ValidationRunRecord, 'id' | 'created_at'>): Promise<ValidationRunRecord> {
    const list = this.validations.get(input.import_id) ?? [];
    const record: ValidationRunRecord = { ...input, id: randomUUID(), created_at: new Date().toISOString() };
    list.push(record);
    this.validations.set(input.import_id, list);
    return record;
  }
  async getLatestValidationRun(_tx: TenantTx, importId: Uuid): Promise<ValidationRunRecord | null> {
    const list = this.validations.get(importId) ?? [];
    return list[list.length - 1] ?? null;
  }
  async createApproval(_tx: TenantTx, input: Omit<ApprovalRecord, 'id' | 'consumed_at'> & { token_sha256: string }): Promise<ApprovalRecord> {
    const record: ApprovalRecord = {
      id: randomUUID(),
      import_id: input.import_id,
      compiled_plan_id: input.compiled_plan_id,
      validation_run_id: input.validation_run_id,
      approved_by: input.approved_by,
      mapping_sha256: input.mapping_sha256,
      validation_sha256: input.validation_sha256,
      expires_at: input.expires_at,
      consumed_at: null,
    };
    return record;
  }
  async findUsableApproval(): Promise<ApprovalRecord | null> {
    return null;
  }
  async consumeApproval(): Promise<void> {}

  async clearStaging(_tx: TenantTx, importId: Uuid): Promise<void> {
    this.staging.delete(importId);
    this.intents.delete(importId);
  }

  async insertStagingRows(_tx: TenantTx, importId: Uuid, rows: StagingRowInput[]): Promise<StagingRow[]> {
    const list = this.staging.get(importId) ?? [];
    const byKey = new Map(list.map((r) => [r.source_row_key, r]));
    const out: StagingRow[] = [];
    for (const input of rows) {
      const existing = byKey.get(input.source_row_key);
      if (existing !== undefined) {
        out.push(existing);
        continue;
      }
      const row: StagingRow = { ...input, id: randomUUID() };
      list.push(row);
      byKey.set(input.source_row_key, row);
      out.push(row);
    }
    this.staging.set(importId, list);
    return out;
  }

  async listValidRows(_tx: TenantTx, importId: Uuid, limit: number): Promise<StagingRow[]> {
    return (this.staging.get(importId) ?? [])
      .filter((r) => r.status === 'VALID')
      .sort((a, b) => a.table_key.localeCompare(b.table_key) || a.row_number - b.row_number)
      .slice(0, limit);
  }

  async markRowImported(_tx: TenantTx, stagingRowId: Uuid): Promise<void> {
    for (const list of this.staging.values()) {
      const row = list.find((r) => r.id === stagingRowId);
      if (row !== undefined) row.status = 'IMPORTED';
    }
  }

  async listRejectedRows(_tx: TenantTx, importId: Uuid, query: { cursor?: string; limit?: number }): Promise<{ items: StagingRow[]; nextCursor: string | null }> {
    const limit = query.limit ?? 50;
    const offset = query.cursor === undefined ? 0 : Number.parseInt(query.cursor, 10);
    const rows = (this.staging.get(importId) ?? [])
      .filter((r) => r.status === 'REJECTED' || r.status === 'QUARANTINED')
      .sort((a, b) => a.table_key.localeCompare(b.table_key) || a.row_number - b.row_number);
    const items = rows.slice(offset, offset + limit);
    const next = offset + limit < rows.length ? String(offset + limit) : null;
    return { items, nextCursor: next };
  }

  async insertRelationIntents(_tx: TenantTx, importId: Uuid, intents: RelationIntentInput[]): Promise<void> {
    const list = this.intents.get(importId) ?? [];
    for (const input of intents) {
      list.push({
        ...input,
        id: randomUUID(),
        status: 'PENDING',
        relation_id: null,
        error_code: null,
      });
    }
    this.intents.set(importId, list);
  }

  async listPendingRelationIntents(_tx: TenantTx, importId: Uuid, limit: number): Promise<RelationIntent[]> {
    return (this.intents.get(importId) ?? []).filter((i) => i.status === 'PENDING').slice(0, limit);
  }

  async resolveRelationIntent(_tx: TenantTx, id: Uuid, result: { status: 'RESOLVED'; relation_id: Uuid } | { status: 'QUARANTINED' | 'REJECTED'; error_code: string }): Promise<void> {
    for (const list of this.intents.values()) {
      const intent = list.find((i) => i.id === id);
      if (intent === undefined) continue;
      intent.status = result.status;
      if (result.status === 'RESOLVED') intent.relation_id = result.relation_id;
      else intent.error_code = result.error_code;
      return;
    }
  }

  async setBatchState(_tx: TenantTx, importId: Uuid, batchNumber: number, state: 'PENDING' | 'COMMITTED' | 'FAILED', rowCount: number): Promise<void> {
    this.batches.set(`${importId}:${batchNumber}`, { state, row_count: rowCount });
  }

  async insertLineage(_tx: TenantTx, input: { import_id: Uuid; staging_row_id: Uuid; object_id: Uuid; mapping_revision_id: Uuid; field_sources: Record<string, string> }): Promise<void> {
    if (this.lineage.has(input.staging_row_id)) {
      throw new DomainError('IDEMPOTENCY_CONFLICT', 'lineage already exists for staging row');
    }
    this.lineage.set(input.staging_row_id, input.object_id);
    this.fieldSources.set(input.staging_row_id, input.field_sources);
  }

  async findLineageObject(_tx: TenantTx, stagingRowId: Uuid): Promise<Uuid | null> {
    return this.lineage.get(stagingRowId) ?? null;
  }

  async reconcile(_tx: TenantTx, importId: Uuid): Promise<ReconciliationCounts> {
    const rows = this.staging.get(importId) ?? [];
    const intents = this.intents.get(importId) ?? [];
    const count = (status: string) => rows.filter((r) => r.status === status).length;
    return {
      parsed: rows.length,
      imported: count('IMPORTED'),
      quarantined: count('REJECTED') + count('QUARANTINED'),
      explicitly_skipped: count('SKIPPED'),
      relations_created: intents.filter((i) => i.status === 'RESOLVED').length,
      unresolved_relations: intents.filter((i) => i.status !== 'RESOLVED').length,
      undisposed: count('PENDING') + count('VALID'),
    };
  }

  async getRelationTypeByKey(_tx: TenantTx, key: string): Promise<{ id: Uuid; key: string } | null> {
    return this.relationTypes.get(key) ?? null;
  }
}

interface QueueEntry extends QueueItem {
  available: boolean;
}

export class MemoryQueue implements ImportQueue {
  readonly items: QueueEntry[] = [];

  async enqueue(_tx: TenantTx, item: { import_id: Uuid; task: ImportTask; principal_id: Uuid; correlation_id: string }): Promise<void> {
    this.items.push({
      import_id: item.import_id,
      tenant_id: 'tenant',
      task: item.task,
      principal_id: item.principal_id,
      correlation_id: item.correlation_id,
      attempts: 0,
      available: true,
    });
  }

  async claim(_leaseSec: number): Promise<QueueItem | null> {
    void _leaseSec;
    const item = this.items.find((i) => i.available);
    if (item === undefined) return null;
    item.available = false;
    item.attempts += 1;
    const { available, ...rest } = item;
    void available;
    return rest;
  }

  async complete(importId: Uuid, task: ImportTask): Promise<void> {
    const index = this.items.findIndex((i) => i.import_id === importId && i.task === task);
    if (index >= 0) this.items.splice(index, 1);
  }

  async retryLater(importId: Uuid, _delaySec: number, error: string): Promise<void> {
    void error;
    const item = this.items.find((i) => i.import_id === importId);
    if (item !== undefined) item.available = true;
  }
}

export class MemoryArtifactStore implements ArtifactStore {
  readonly objects = new Map<string, Uint8Array>();

  async createUploadUrl(key: string, expiresSec: number): Promise<{ url: string; expires_at: string }> {
    void expiresSec;
    return { url: `memory://put/${key}`, expires_at: new Date(Date.now() + 900_000).toISOString() };
  }
  async createDownloadUrl(key: string, expiresSec: number): Promise<{ url: string; expires_at: string }> {
    return { url: `memory://get/${key}`, expires_at: new Date(Date.now() + expiresSec * 1000).toISOString() };
  }
  async head(key: string): Promise<{ size: number } | null> {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { size: bytes.byteLength };
  }
  async *read(key: string): AsyncIterable<Uint8Array> {
    const bytes = this.objects.get(key);
    if (bytes === undefined) throw new DomainError('NOT_FOUND', `no artifact at ${key}`);
    yield bytes;
  }
  async put(key: string, bytes: Uint8Array): Promise<void> {
    this.objects.set(key, bytes);
  }
}

export class MemoryIdempotency implements IdempotencyStore {
  async lookup(tx: TenantTx, k: IdempotencyKey): Promise<StoredResponse | null> {
    void tx;
    void k;
    return null;
  }
  async save(tx: TenantTx, k: IdempotencyKey, response: StoredResponse): Promise<void> {
    void tx;
    void k;
    void response;
  }
}

export class MemoryAuthorizer implements Authorizer {
  require(): void {}
}

export class MemoryAudit implements AuditReader {
  async list(tx: TenantTx, query: { resource_id?: Uuid; cursor?: string; limit?: number }): Promise<Page<AuditEvent>> {
    void tx;
    void query;
    return { items: [], nextCursor: null };
  }
}

// ---------------------------------------------------------------- connectors

interface StoredConnectorAccount {
  account: ConnectorAccount;
  secrets: ConnectorSecrets | null;
}

interface StoredSyncState {
  provider: ConnectorProvider;
  expiresAt: string;
  used: boolean;
}

interface CQueueEntry {
  run_id: Uuid;
  tenant_id: Uuid;
  principal_id: Uuid;
  attempts: number;
  locked: boolean;
  notBefore: number;
}

/** In-memory ConnectorSyncQueue. `nowMs` is advanced by tests to release retries. */
export class MemoryConnectorQueue implements ConnectorSyncQueue {
  readonly entries: CQueueEntry[] = [];
  readonly retryDelays: number[] = [];
  nowMs = 0;

  enqueue(item: { run_id: Uuid; tenant_id: Uuid; principal_id: Uuid }): void {
    this.entries.push({ ...item, attempts: 0, locked: false, notBefore: 0 });
  }

  async claim(limit: number, _lockSecs: number) {
    void _lockSecs;
    const due = this.entries.filter((e) => !e.locked && e.notBefore <= this.nowMs).slice(0, limit);
    for (const entry of due) {
      entry.locked = true;
      entry.attempts += 1;
    }
    return due.map((e) => ({
      run_id: e.run_id,
      tenant_id: e.tenant_id,
      principal_id: e.principal_id,
      attempts: e.attempts,
    }));
  }

  async done(runId: Uuid): Promise<void> {
    const index = this.entries.findIndex((e) => e.run_id === runId);
    if (index >= 0) this.entries.splice(index, 1);
  }

  async retry(runId: Uuid, retryAfterSecs: number): Promise<void> {
    this.retryDelays.push(retryAfterSecs);
    const entry = this.entries.find((e) => e.run_id === runId);
    if (entry !== undefined) {
      entry.locked = false;
      entry.notBefore = this.nowMs + retryAfterSecs * 1000;
    }
  }
}

/** In-memory ConnectorRepository with the contract's state rules. */
export class MemoryConnectors implements ConnectorRepository {
  readonly accounts = new Map<ConnectorProvider, StoredConnectorAccount>();
  readonly states = new Map<string, StoredSyncState>();
  readonly runs = new Map<Uuid, ConnectorSyncRun>();
  readonly updateSecretsCalls: Array<{ provider: ConnectorProvider; secrets: ConnectorSecrets }> = [];
  readonly finishRunCalls: Array<{ id: Uuid; input: { state: 'DONE' | 'FAILED'; tables: ConnectorSyncRun['tables']; error?: string; account_error?: boolean } }> = [];

  private readonly queueRef: MemoryConnectorQueue;

  constructor(queue: MemoryConnectorQueue) {
    this.queueRef = queue;
  }

  private stored(provider: ConnectorProvider): StoredConnectorAccount {
    const found = this.accounts.get(provider);
    if (found === undefined) throw new DomainError('NOT_FOUND', 'connector account not found');
    return found;
  }

  async getAccount(_tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorAccount | null> {
    return this.accounts.get(provider)?.account ?? null;
  }

  async listAccounts(): Promise<ConnectorAccount[]> {
    return [...this.accounts.values()].map((s) => s.account);
  }

  async saveState(_tx: TenantTx, input: { state_sha256: string; provider: ConnectorProvider; expires_at: string }): Promise<void> {
    this.states.set(input.state_sha256, {
      provider: input.provider,
      expiresAt: input.expires_at,
      used: false,
    });
  }

  async consumeState(_tx: TenantTx, stateSha256: string): Promise<{ provider: ConnectorProvider } | null> {
    const state = this.states.get(stateSha256);
    if (state === undefined || state.used || Date.parse(state.expiresAt) <= Date.now()) return null;
    state.used = true;
    return { provider: state.provider };
  }

  async upsertAccount(
    _tx: TenantTx,
    provider: ConnectorProvider,
    input: { display_name: string | null; scopes: string[]; secrets: ConnectorSecrets },
  ): Promise<ConnectorAccount> {
    const now = new Date().toISOString();
    const existing = this.accounts.get(provider);
    const account: ConnectorAccount = {
      provider,
      status: 'connected',
      display_name: input.display_name,
      scopes: input.scopes,
      connected_by: existing?.account.connected_by ?? randomUUID(),
      connected_at: now,
      last_sync_at: null,
      last_sync_status: null,
      last_error: null,
    };
    this.accounts.set(provider, { account, secrets: input.secrets });
    return account;
  }

  async disconnect(_tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorSecrets | null> {
    const stored = this.accounts.get(provider);
    if (stored === undefined) return null;
    const secrets = stored.secrets;
    stored.secrets = null;
    stored.account.status = 'disconnected';
    return secrets;
  }

  async getSecrets(_tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorSecrets | null> {
    return this.accounts.get(provider)?.secrets ?? null;
  }

  async updateSecrets(_tx: TenantTx, provider: ConnectorProvider, secrets: ConnectorSecrets): Promise<void> {
    this.stored(provider).secrets = secrets;
    this.updateSecretsCalls.push({ provider, secrets });
  }

  async createRun(tx: TenantTx, provider: ConnectorProvider): Promise<ConnectorSyncRun> {
    const stored = this.accounts.get(provider);
    if (stored === undefined || stored.account.status !== 'connected' || stored.secrets === null) {
      throw new DomainError('NOT_FOUND', 'connector account is not connected');
    }
    for (const run of this.runs.values()) {
      if (run.provider === provider && (run.state === 'QUEUED' || run.state === 'RUNNING')) {
        throw new DomainError('CONFLICT', 'a sync is already active for this provider');
      }
    }
    const now = new Date().toISOString();
    const run: ConnectorSyncRun = {
      id: randomUUID(),
      provider,
      state: 'QUEUED',
      requested_by: stored.account.connected_by,
      created_at: now,
      started_at: null,
      finished_at: null,
      tables: {},
      error: null,
    };
    this.runs.set(run.id, run);
    this.queueRef.enqueue({ run_id: run.id, tenant_id: tx.tenantId, principal_id: run.requested_by });
    return run;
  }

  async listRuns(_tx: TenantTx, provider: ConnectorProvider, limit: number): Promise<ConnectorSyncRun[]> {
    return [...this.runs.values()].filter((r) => r.provider === provider).slice(0, limit);
  }

  async getRun(_tx: TenantTx, id: Uuid): Promise<ConnectorSyncRun | null> {
    return this.runs.get(id) ?? null;
  }

  async startRun(_tx: TenantTx, id: Uuid): Promise<ConnectorSyncRun> {
    const run = this.runs.get(id);
    if (run === undefined) throw new DomainError('NOT_FOUND', 'sync run not found');
    if (run.state !== 'QUEUED') throw new DomainError('CONFLICT', 'sync run is not queued');
    run.state = 'RUNNING';
    run.started_at = new Date().toISOString();
    return run;
  }

  async finishRun(
    _tx: TenantTx,
    id: Uuid,
    input: { state: 'DONE' | 'FAILED'; tables: ConnectorSyncRun['tables']; error?: string; account_error?: boolean },
  ): Promise<ConnectorSyncRun> {
    const run = this.runs.get(id);
    if (run === undefined) throw new DomainError('NOT_FOUND', 'sync run not found');
    if (run.state !== 'RUNNING') throw new DomainError('CONFLICT', 'sync run is not running');
    run.state = input.state;
    run.finished_at = new Date().toISOString();
    run.tables = input.tables;
    run.error = input.error ?? null;
    this.finishRunCalls.push({ id, input });
    const stored = this.accounts.get(run.provider);
    if (stored !== undefined) {
      stored.account.last_sync_at = run.finished_at;
      stored.account.last_sync_status = input.state;
      stored.account.last_error = input.state === 'FAILED' ? (input.error ?? null) : null;
      if (input.state === 'FAILED' && input.account_error === true) {
        stored.account.status = 'error';
      }
    }
    return run;
  }
}

export interface MemoryDb {
  uow: MemoryUow;
  imports: MemoryImports;
  queue: MemoryQueue;
  objects: MemoryObjects;
  objectTypes: MemoryObjectTypes;
  relations: MemoryRelations;
  idempotency: MemoryIdempotency;
  authorizer: MemoryAuthorizer;
  audit: MemoryAudit;
  connectors: MemoryConnectors;
  connectorQueue: MemoryConnectorQueue;
}

export function createMemoryDb(): MemoryDb {
  const connectorQueue = new MemoryConnectorQueue();
  return {
    uow: new MemoryUow(),
    imports: new MemoryImports(),
    queue: new MemoryQueue(),
    objects: new MemoryObjects(),
    objectTypes: new MemoryObjectTypes(),
    relations: new MemoryRelations(),
    idempotency: new MemoryIdempotency(),
    authorizer: new MemoryAuthorizer(),
    audit: new MemoryAudit(),
    connectors: new MemoryConnectors(connectorQueue),
    connectorQueue,
  };
}
