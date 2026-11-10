import { randomUUID } from 'node:crypto';

import {
  DomainError,
  type AuditEvent,
  type AuditReader,
  type Authorizer,
  type Capability,
  type FilterAst,
  type FilterClause,
  type IdempotencyKey,
  type IdempotencyStore,
  type ObjectRecord,
  type ObjectRepository,
  type ObjectType,
  type ObjectTypeRepository,
  type Page,
  type Relation,
  type RelationRepository,
  type StoredResponse,
  type TenantContext,
  type TenantTx,
  type UnitOfWork,
} from '@bc/contracts';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

interface TenantData {
  objectTypes: Map<string, ObjectType>;
  objects: Map<string, ObjectRecord>;
  relations: Map<string, Relation>;
  idempotency: Map<string, { payloadSha256: string; response: StoredResponse }>;
  audit: AuditEvent[];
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

export interface MemoryStore {
  readonly uow: UnitOfWork;
  readonly objectTypes: ObjectTypeRepository;
  readonly objects: ObjectRepository;
  readonly relations: RelationRepository;
  readonly idempotency: IdempotencyStore;
  readonly authorizer: Authorizer;
  readonly audit: AuditReader;
  seedAuditEvents(tenantId: string, events: AuditEvent[]): void;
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

  return {
    uow,
    objectTypes,
    objects,
    relations,
    idempotency,
    authorizer,
    audit,
    seedAuditEvents(tenantId: string, events: AuditEvent[]) {
      dataFor(tenantId).audit.push(...events);
    },
    async close() {},
  };
}
