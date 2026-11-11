import { stableStringify } from '@bc/domain';
import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { isObjectArchived } from '../lib/screens/archived.ts';
import { MOCK_CURRENT_PRINCIPAL_ID, type FieldChange, type ObjectHistoryEntry } from '../lib/record/types.ts';
import { exportMockCustomFields } from './handlers-integrations.ts';
import type { MockObjectRecord, MockRelation } from './handlers.ts';

// Mock handlers owned by lane recA (M10 record history, lineage, graph, custom
// field values). Add handlers here, not in handlers.ts. Reads go through
// mockFindObject and mockRelationsFor so workspace scoping stays in one place.

type Schema = components['schemas'];
type StoredChange = ObjectHistoryEntry['change'];

type StoredVersion = {
  version: number;
  change: StoredChange;
  actor_id: string | null;
  created_at: string;
  data: Record<string, unknown>;
};

type HistoryDoc = {
  versions: StoredVersion[];
  archive_state: boolean;
};

const HISTORY_KEY = 'bc-mock-record-history-v1';
const OBJECTS_KEY = 'bc-mock-objects-v1';
const IMPORTS_KEY = 'bc-mock-imports-v2';
const MAX_HISTORY_LIMIT = 200;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_GRAPH_NODES = 100;

let memoryHistory: Record<string, HistoryDoc> = {};

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function requestId(): string {
  return crypto.randomUUID();
}

function meta(): { request_id: string } {
  return { request_id: requestId() };
}

type RecordStore = typeof import('./handlers.ts');
let recordStorePromise: Promise<RecordStore> | null = null;

function recordStore(): Promise<RecordStore> {
  recordStorePromise ??= import('./handlers.ts');
  return recordStorePromise;
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function ok(data: unknown) {
  return respond({ data, meta: meta() });
}

function errorBody(code: string, message: string, status: number, details?: unknown[]) {
  return respond(
    {
      error: {
        code,
        message,
        request_id: requestId(),
        ...(details ? { details } : {}),
      },
    },
    status,
  );
}

function requireWorkspace(request: Request) {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
  }
  return null;
}

function requireIdempotency(request: Request) {
  if (!request.headers.get('Idempotency-Key')) {
    return errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.', 400);
  }
  return null;
}

function requestWorkspace(request: Request): string {
  return request.headers.get('X-Workspace-ID') ?? '';
}

function objectIdFrom(request: Request): string {
  return new URL(request.url).pathname.split('/').filter(Boolean)[2] ?? '';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function cloneData(data: Record<string, unknown> | null | undefined): Record<string, unknown> {
  return { ...(data ?? {}) };
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === undefined || left === null || right === undefined || right === null) {
    return left === right || (left == null && right == null);
  }
  if (typeof left === 'object' || typeof right === 'object') {
    return stableStringify(left) === stableStringify(right);
  }
  return Object.is(left, right);
}

function diffData(before: Record<string, unknown>, after: Record<string, unknown>): FieldChange[] {
  const fields = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).sort();
  const changes: FieldChange[] = [];
  for (const field of fields) {
    const beforeValue = before[field];
    const afterValue = after[field];
    if (sameValue(beforeValue, afterValue)) continue;
    changes.push({
      field,
      before: beforeValue === undefined ? null : beforeValue,
      after: afterValue === undefined ? null : afterValue,
    });
  }
  return changes;
}

function createdChanges(data: Record<string, unknown>): FieldChange[] {
  return Object.keys(data)
    .sort()
    .map((field) => ({ field, before: null, after: data[field] === undefined ? null : data[field] }));
}

function historyStorageKey(workspace: string, objectId: string): string {
  return `${workspace}|${objectId}`;
}

function loadHistoryStore(): Record<string, HistoryDoc> {
  if (!isBrowser()) return memoryHistory;
  try {
    const raw = sessionStorage.getItem(HISTORY_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, HistoryDoc>;
    }
  } catch {
    // Corrupt or blocked storage falls back to the in-memory copy.
  }
  return memoryHistory;
}

function saveHistoryStore(store: Record<string, HistoryDoc>): void {
  memoryHistory = store;
  if (!isBrowser()) return;
  try {
    sessionStorage.setItem(HISTORY_KEY, JSON.stringify(store));
  } catch {
    // Storage blocked; the in-memory copy still serves this session.
  }
}

function baseChangeFor(record: MockObjectRecord): StoredChange {
  // CRM seeds and the bulk fixture carry no workspace field. Stored records,
  // including hand-created and imported ones, always have one.
  return record.workspace === undefined ? 'snapshot' : 'created';
}

function nextVersion(doc: HistoryDoc, preferred = 0): number {
  const highest = doc.versions.reduce((max, version) => Math.max(max, version.version), 0);
  return Math.max(preferred, highest + 1);
}

function makeVersion(
  doc: HistoryDoc,
  input: {
    version?: number;
    change: StoredChange;
    actorId?: string | null;
    createdAt?: string;
    data: Record<string, unknown>;
  },
): StoredVersion {
  return {
    version: nextVersion(doc, input.version ?? 0),
    change: input.change,
    actor_id: input.actorId === undefined ? MOCK_CURRENT_PRINCIPAL_ID : input.actorId,
    created_at: input.createdAt ?? new Date().toISOString(),
    data: cloneData(input.data),
  };
}

function historyDocFor(store: Record<string, HistoryDoc>, key: string): HistoryDoc {
  const existing = store[key];
  if (existing) return existing;
  const doc: HistoryDoc = { versions: [], archive_state: false };
  store[key] = doc;
  return doc;
}

function ensureBaseVersion(
  store: Record<string, HistoryDoc>,
  workspace: string,
  objectId: string,
  record: MockObjectRecord,
  base?: { data?: Record<string, unknown>; version?: number; createdAt?: string; workspace?: string },
): HistoryDoc {
  const key = historyStorageKey(workspace, objectId);
  const doc = historyDocFor(store, key);
  if (doc.versions.length === 0) {
    const baseRecord: MockObjectRecord = {
      ...record,
      data: cloneData(base?.data ?? record.data),
      version: base?.version ?? record.version,
      created_at: base?.createdAt ?? record.created_at,
      workspace: base?.workspace ?? record.workspace,
    };
    const change = baseChangeFor(baseRecord);
    doc.versions.push(
      makeVersion(doc, {
        version: baseRecord.version,
        change,
        actorId: change === 'snapshot' ? null : undefined,
        createdAt: baseRecord.created_at,
        data: baseRecord.data,
      }),
    );
  }
  return doc;
}

function syncArchiveState(doc: HistoryDoc, record: MockObjectRecord): boolean {
  const archived = isObjectArchived(record.id);
  if (doc.archive_state === archived) return false;
  doc.archive_state = archived;
  doc.versions.push(
    makeVersion(doc, {
      change: archived ? 'archived' : 'restored',
      data: cloneData(record.data),
    }),
  );
  return true;
}

function readHistory(workspace: string, record: MockObjectRecord): { store: Record<string, HistoryDoc>; doc: HistoryDoc } {
  const store = loadHistoryStore();
  const doc = ensureBaseVersion(store, workspace, record.id, record);
  const changed = syncArchiveState(doc, record);
  if (changed || store[historyStorageKey(workspace, record.id)] !== undefined) {
    saveHistoryStore(store);
  }
  return { store, doc };
}

function entryChanges(versions: StoredVersion[]): { entry: StoredVersion; changes: FieldChange[] }[] {
  return versions.map((version, index) => {
    const older = index > 0 ? versions[index - 1] : undefined;
    let changes: FieldChange[];
    if (version.change === 'archived' || version.change === 'restored') {
      changes = [];
    } else if (!older) {
      changes = createdChanges(version.data);
    } else {
      changes = diffData(older.data, version.data);
    }
    return { entry: version, changes };
  });
}

function toHistoryEntry(version: StoredVersion, changes: FieldChange[]): ObjectHistoryEntry {
  return {
    version: version.version,
    change: version.change,
    actor_id: version.actor_id,
    created_at: version.created_at,
    changes,
  };
}

function parseHistoryLimit(request: Request): number | null {
  const raw = new URL(request.url).searchParams.get('limit');
  if (raw === null) return DEFAULT_HISTORY_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > MAX_HISTORY_LIMIT) return null;
  return value;
}

function sideRecord(side: unknown): { data: Record<string, unknown>; version?: number; createdAt?: string; updatedAt?: string; workspace?: string } | null {
  const record = asRecord(side);
  if (!record) return null;
  const data = asRecord(record.data);
  if (!data) return null;
  return {
    data,
    version: typeof record.version === 'number' ? record.version : undefined,
    createdAt: typeof record.created_at === 'string' ? record.created_at : undefined,
    updatedAt: typeof record.updated_at === 'string' ? record.updated_at : undefined,
    workspace: typeof record.workspace === 'string' ? record.workspace : undefined,
  };
}

function sideData(side: unknown): Record<string, unknown> | null {
  const record = sideRecord(side);
  if (record) return record.data;
  return asRecord(side);
}

function sideVersion(side: unknown): number | undefined {
  return sideRecord(side)?.version;
}

function sideCreatedAt(side: unknown): string | undefined {
  const record = sideRecord(side);
  if (record?.createdAt) return record.createdAt;
  const direct = asRecord(side);
  return typeof direct?.created_at === 'string' ? direct.created_at : typeof direct?.updated_at === 'string' ? direct.updated_at : undefined;
}

function sideUpdatedAt(side: unknown): string | undefined {
  const record = sideRecord(side);
  if (record?.updatedAt) return record.updatedAt;
  if (record?.createdAt) return record.createdAt;
  const direct = asRecord(side);
  return typeof direct?.updated_at === 'string' ? direct.updated_at : typeof direct?.created_at === 'string' ? direct.created_at : undefined;
}

function cutLineageValue(value: unknown): unknown {
  if (typeof value === 'string' && value.length > 200) return value.slice(0, 200);
  if (value !== null && typeof value === 'object') {
    const text = stableStringify(value);
    return text.length > 200 ? `${text.slice(0, 200)}...` : value;
  }
  return value;
}

function loadMockImport(importId: string): Record<string, unknown> | null {
  if (!isBrowser()) return null;
  try {
    const raw = sessionStorage.getItem(IMPORTS_KEY);
    const entries = raw ? (JSON.parse(raw) as [string, Record<string, unknown>][]) : null;
    if (!Array.isArray(entries)) return null;
    const found = entries.find(([id]) => id === importId);
    return found?.[1] ?? null;
  } catch {
    return null;
  }
}

function numberValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}

function sourceValueFor(field: string, column: string | null, row: Record<string, unknown>): unknown {
  if (column && column in row) return row[column];
  if (field in row) return row[field];
  return null;
}

function createdDataFor(workspace: string, record: MockObjectRecord): Record<string, unknown> | null {
  const store = loadHistoryStore();
  const doc = store[historyStorageKey(workspace, record.id)];
  if (!doc || doc.versions.length === 0) return null;
  const created = doc.versions.find((version) => version.change === 'created');
  return created?.data ?? doc.versions[0]?.data ?? null;
}

function lastFieldChange(
  workspace: string,
  record: MockObjectRecord,
  field: string,
  importedValue: unknown,
): { at: string | null; by: string | null } {
  const store = loadHistoryStore();
  const doc = store[historyStorageKey(workspace, record.id)];
  if (doc) {
    const newestFirst = doc.versions.slice().sort((a, b) => b.version - a.version || b.created_at.localeCompare(a.created_at));
    for (const version of newestFirst) {
      if (version.change !== 'updated') continue;
      const value = version.data[field];
      if (!sameValue(value === undefined ? null : value, importedValue)) {
        return { at: version.created_at, by: version.actor_id };
      }
    }
  }
  return { at: record.updated_at, by: MOCK_CURRENT_PRINCIPAL_ID };
}

function relationTypeKey(relationTypeId: string, relationTypeIds: Record<string, string>): string {
  for (const [key, id] of Object.entries(relationTypeIds)) {
    if (id === relationTypeId) return key;
  }
  return relationTypeId;
}

function graphLabel(record: MockObjectRecord): string {
  const data = record.data;
  for (const key of ['name', 'title', 'email', 'domain']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return `Record ${record.id.slice(0, 8)}`;
}

function serializePatchRecord(record: MockObjectRecord): Record<string, unknown> {
  const { type_key: _typeKey, workspace: _workspace, ...rest } = record;
  void _typeKey;
  void _workspace;
  return { ...rest, data: { ...(rest.data as Record<string, unknown>) } };
}

function loadStoredObjects(): MockObjectRecord[] {
  if (!isBrowser()) return [];
  try {
    const raw = sessionStorage.getItem(OBJECTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? (parsed as MockObjectRecord[]) : [];
  } catch {
    return [];
  }
}

function saveStoredObjects(rows: MockObjectRecord[]): void {
  if (!isBrowser()) return;
  try {
    sessionStorage.setItem(OBJECTS_KEY, JSON.stringify(rows));
  } catch {
    // Storage blocked; the in-memory mock store in handlers.ts still answers reads.
  }
}

function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  return request.json().then((value) => asRecord(value) ?? {});
}

export function resetRecordMocks(): void {
  memoryHistory = {};
  if (!isBrowser()) return;
  try {
    sessionStorage.removeItem(HISTORY_KEY);
  } catch {
    // ignore
  }
}

// Called by the PATCH mock after it writes the merged record. before and after
// may be MockObjectRecord values or plain data snapshots; the helper records an
// "updated" version so history and lineage can compare values.
export function recordMockEdit(
  workspace: string,
  objectId: string,
  before: unknown,
  after: unknown,
  actorId: string | null = MOCK_CURRENT_PRINCIPAL_ID,
): void {
  const afterData = sideData(after);
  if (!afterData) return;

  const beforeAny = asRecord(before);
  const afterAny = asRecord(after);
  const beforeRecord = sideRecord(before);
  const afterRecord = sideRecord(after);
  const baseWorkspace = beforeRecord ? beforeRecord.workspace : (afterRecord?.workspace ?? workspace);
  const baseRecord: MockObjectRecord = {
    id: objectId,
    type_id:
      (typeof beforeAny?.type_id === 'string' ? beforeAny.type_id : undefined) ??
      (typeof afterAny?.type_id === 'string' ? afterAny.type_id : '') ??
      '',
    type_key:
      (typeof beforeAny?.type_key === 'string' ? beforeAny.type_key : undefined) ??
      (typeof afterAny?.type_key === 'string' ? afterAny.type_key : 'record') ??
      'record',
    data: sideData(after) ?? {},
    version: sideVersion(before) ?? sideVersion(after) ?? 1,
    source_ref: asRecord(beforeAny?.source_ref) ?? asRecord(afterAny?.source_ref) ?? null,
    created_at: sideCreatedAt(before) ?? sideCreatedAt(after) ?? new Date().toISOString(),
    updated_at: sideUpdatedAt(after) ?? sideUpdatedAt(before) ?? new Date().toISOString(),
  };
  if (baseWorkspace !== undefined) baseRecord.workspace = baseWorkspace;

  const store = loadHistoryStore();
  const doc = ensureBaseVersion(store, workspace, objectId, baseRecord, {
    data: sideData(before) ?? baseRecord.data,
    version: sideVersion(before) ?? sideVersion(after) ?? baseRecord.version,
    createdAt: sideCreatedAt(before) ?? baseRecord.created_at,
  });

  doc.versions.push(
    makeVersion(doc, {
      version: sideVersion(after) ?? sideVersion(before),
      change: 'updated',
      actorId,
      createdAt: sideUpdatedAt(after),
      data: afterData,
    }),
  );
  saveHistoryStore(store);
}

export const recordHandlers: RequestHandler[] = [
  http.get(/\/v1\/objects\/[^/]+\/history$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const limit = parseHistoryLimit(request);
    if (limit === null) {
      return errorBody('VALIDATION_ERROR', 'limit must be a whole number from 1 to 200.', 400);
    }
    const workspace = requestWorkspace(request);
    const store = await recordStore();
    const record = store.mockFindObject(workspace, objectIdFrom(request));
    if (!record) return errorBody('NOT_FOUND', 'Object not found.', 404);

    const { doc } = readHistory(workspace, record);
    const ascending = doc.versions
      .slice()
      .sort((a, b) => a.version - b.version || a.created_at.localeCompare(b.created_at));
    const withChanges = entryChanges(ascending);
    const limited = withChanges.slice(-limit).reverse();
    return ok({
      object_id: record.id,
      entries: limited.map(({ entry, changes }) => toHistoryEntry(entry, changes)),
      complete: ascending[0]?.change === 'created',
    });
  }),

  http.get(/\/v1\/objects\/[^/]+\/lineage$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const store = await recordStore();
    const record = store.mockFindObject(workspace, objectIdFrom(request));
    if (!record) return errorBody('NOT_FOUND', 'Object not found.', 404);

    const sourceRef = asRecord(record.source_ref);
    const importId = stringValue(sourceRef?.import_id);
    if (!sourceRef || !importId) {
      return ok({ object_id: record.id, source: null, fields: [] });
    }

    const mockImport = loadMockImport(importId);
    const fieldSources = asRecord(sourceRef.field_sources) ?? {};
    const sourceRow = asRecord(sourceRef.source_row) ?? asRecord(sourceRef.row) ?? {};
    const createdData = createdDataFor(workspace, record) ?? record.data;
    const fieldNames = Array.from(new Set([...Object.keys(record.data), ...Object.keys(fieldSources)])).sort();

    const fields = fieldNames.map((field) => {
      const sourceColumn = stringValue(fieldSources[field]);
      const sourceValue = cutLineageValue(sourceValueFor(field, sourceColumn, sourceRow));
      const importedValue = cutLineageValue(createdData[field] === undefined ? null : createdData[field]);
      const currentValue = record.data[field] === undefined ? null : record.data[field];
      const changed = !sameValue(importedValue, currentValue);
      const last = changed ? lastFieldChange(workspace, record, field, importedValue) : { at: null, by: null };
      return {
        field,
        source_column: sourceColumn,
        source_value: sourceValue,
        imported_value: importedValue,
        current_value: currentValue,
        changed_since_import: changed,
        last_changed_at: last.at,
        last_changed_by: last.by,
      };
    });

    const mappingRevision =
      numberValue(sourceRef.mapping_revision) ??
      numberValue(sourceRef.mapping_revision_id) ??
      numberValue(asRecord(mockImport?.mapping)?.revision) ??
      numberValue(mockImport?.mappingRevision) ??
      0;

    return ok({
      object_id: record.id,
      source: {
        import_id: importId,
        filename: stringValue(sourceRef.filename) ?? stringValue(mockImport?.filename) ?? 'Imported file',
        artifact_sha256:
          stringValue(sourceRef.artifact_sha256) ?? stringValue(mockImport?.sha256) ?? '',
        table_key: stringValue(sourceRef.table_key) ?? stringValue(sourceRef.table) ?? 'records',
        row_number: numberValue(sourceRef.row_number) ?? 0,
        mapping_revision: mappingRevision,
        imported_at: record.created_at,
      },
      fields,
    });
  }),

  http.get(/\/v1\/objects\/[^/]+\/graph$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const depthParam = new URL(request.url).searchParams.get('depth');
    const depth = depthParam === null ? 1 : depthParam === '2' ? 2 : depthParam === '1' ? 1 : null;
    if (depth === null) {
      return errorBody('VALIDATION_ERROR', 'depth must be 1 or 2.', 400);
    }
    const store = await recordStore();
    const root = store.mockFindObject(workspace, objectIdFrom(request));
    if (!root) return errorBody('NOT_FOUND', 'Object not found.', 404);

    const nodes = new Map<string, Schema['GraphNode']>();
    const edges = new Map<string, Schema['GraphEdge']>();
    let truncated = false;

    const addNode = (record: MockObjectRecord, nodeDepth: number) => {
      nodes.set(record.id, {
        id: record.id,
        type: record.type_key,
        label: graphLabel(record),
        depth: nodeDepth,
      });
    };
    const relationTypeIds = store.RELATION_TYPE_IDS;
    const addEdge = (relation: MockRelation) => {
      if (edges.has(relation.id)) return;
      edges.set(relation.id, {
        id: relation.id,
        relation_type: relationTypeKey(relation.relation_type_id, relationTypeIds),
        source_id: relation.source_id,
        target_id: relation.target_id,
      });
    };

    addNode(root, 0);
    const queue: { id: string; depth: number }[] = [{ id: root.id, depth: 0 }];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current.depth >= depth) continue;
      for (const relation of store.mockRelationsFor(workspace, current.id)) {
        const otherId = relation.source_id === current.id ? relation.target_id : relation.source_id;
        if (otherId === current.id || isObjectArchived(otherId)) continue;
        const other = store.mockFindObject(workspace, otherId);
        if (!other) continue;
        if (nodes.has(other.id)) {
          addEdge(relation);
          continue;
        }
        if (nodes.size >= MAX_GRAPH_NODES) {
          truncated = true;
          continue;
        }
        const nextDepth = current.depth + 1;
        addNode(other, nextDepth);
        addEdge(relation);
        if (nextDepth < depth) queue.push({ id: other.id, depth: nextDepth });
      }
    }

    return ok({
      root_id: root.id,
      nodes: [...nodes.values()],
      edges: [...edges.values()],
      truncated,
    });
  }),

  // PATCH /v1/objects/{id}: merges patch into data with optimistic version
  // checking. handlers.ts owns the object store, so writes go to the same
  // sessionStorage key it reads; recordMockEdit keeps history in step.
  http.patch(/\/v1\/objects\/[^/]+$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const workspace = requestWorkspace(request);
    const objectId = objectIdFrom(request);
    const store = await recordStore();
    const before = store.mockFindObject(workspace, objectId);
    if (!before) return errorBody('NOT_FOUND', 'Object not found.', 404);
    const body = await parseJsonBody(request);
    const expectedVersion = typeof body.expected_version === 'number' ? body.expected_version : Number.NaN;
    const patch = asRecord(body.patch);
    if (!Number.isInteger(expectedVersion) || !patch) {
      return errorBody('VALIDATION_ERROR', 'expected_version and patch are required.', 400);
    }
    if (expectedVersion !== before.version) {
      return errorBody('VERSION_CONFLICT', 'Someone else changed this record.', 409, [
        { path: 'expected_version', reason: 'The record version is stale.', current: serializePatchRecord(before) },
      ]);
    }

    // M11a: archived custom fields refuse new writes.
    const archivedWrite = Object.keys(patch).some(
      (key) =>
        key.startsWith('cf_') &&
        exportMockCustomFields(workspace, before.type_key).some(
          (field) => field.property === key && field.archived,
        ),
    );
    if (archivedWrite) {
      return errorBody('VALIDATION_ERROR', 'This field is archived.', 400);
    }

    const now = new Date().toISOString();
    const after: MockObjectRecord = {
      ...before,
      data: { ...before.data, ...patch },
      version: before.version + 1,
      updated_at: now,
      workspace,
    };
    const rows = loadStoredObjects();
    const index = rows.findIndex((item) => item.id === objectId && (item.workspace ?? 'mock-workspace') === workspace);
    if (index >= 0) rows[index] = after;
    else rows.push(after);
    saveStoredObjects(rows);
    recordMockEdit(workspace, objectId, before, after);
    return ok(serializePatchRecord(after));
  }),
];
