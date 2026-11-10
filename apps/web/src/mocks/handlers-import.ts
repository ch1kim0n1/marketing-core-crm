import { http, HttpResponse, type RequestHandler } from 'msw';

// Mock handlers owned by the web-import lane (M9). Add handlers here, not in handlers.ts.
//
// The import records and object store live in handlers.ts module state. That
// state is persisted to sessionStorage under these keys, so this file reads
// and writes the same durable copy. A full page load reloads handlers.ts from
// storage, which makes rolled back records disappear from the workspace list.
// For same-session consistency the orchestrator can wire the live arrays; see
// applyRollbackToRecords below.
const IMPORTS_KEY = 'bc-mock-imports-v2';
const OBJECTS_KEY = 'bc-mock-objects-v1';
const RELATIONS_KEY = 'bc-mock-relations-v1';
// Rollback results live outside the imports key because handlers.ts rewrites
// that key from memory on every status poll. This key survives those writes,
// which keeps repeat rollback calls idempotent and rolled_back_at visible.
const ROLLBACKS_KEY = 'bc-mock-import-rollbacks-v1';

type StoredImport = {
  id: string;
  state: string;
  filename: string;
  sizeBytes: number;
  workspace?: string;
  createdAt: string;
  updatedAt: string;
  rolledBackAt?: string | null;
  rollbackResult?: { import_id: string; archived: number; kept: number; rolled_back_at: string } | null;
};

type StoredObject = {
  id: string;
  version?: number;
  source_ref?: Record<string, unknown> | null;
  workspace?: string;
};

type StoredRelation = {
  id: string;
  source_id: string;
  target_id: string;
};

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function loadJson<T>(key: string): T | null {
  if (!isBrowser()) return null;
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function saveJson(key: string, value: unknown): void {
  if (!isBrowser()) return;
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage full or blocked.
  }
}

function loadImportEntries(): [string, StoredImport][] {
  const entries = loadJson<[string, StoredImport][]>(IMPORTS_KEY);
  return Array.isArray(entries) ? entries.filter((pair): pair is [string, StoredImport] => Boolean(pair?.[1]?.id)) : [];
}

function saveImportEntries(entries: [string, StoredImport][]): void {
  saveJson(IMPORTS_KEY, entries);
}

function requestId(): string {
  return crypto.randomUUID();
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function ok(data: unknown) {
  return respond({ data, meta: { request_id: requestId() } });
}

function workspaceOf(request: Request): string {
  return request.headers.get('X-Workspace-ID') ?? '';
}

function requireWorkspace(request: Request) {
  if (!workspaceOf(request)) {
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

function importIdFrom(request: Request): string {
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  return segments[2] ?? '';
}

type StoredRollback = { import_id: string; archived: number; kept: number; rolled_back_at: string };

function loadRollbacks(): Record<string, StoredRollback> {
  return loadJson<Record<string, StoredRollback>>(ROLLBACKS_KEY) ?? {};
}

function saveRollbacks(map: Record<string, StoredRollback>): void {
  saveJson(ROLLBACKS_KEY, map);
}

function summaryOf(record: StoredImport, rollbacks: Record<string, StoredRollback>) {
  return {
    id: record.id,
    state: record.state,
    filename: record.filename,
    size_bytes: record.sizeBytes,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    rolled_back_at: record.rolledBackAt ?? rollbacks[record.id]?.rolled_back_at ?? null,
  };
}

// Pure helper the orchestrator can wire into handlers.ts so the live in-memory
// object store is filtered on rollback without a page reload. Records count as
// edited (kept) when their version moved past 1; everything else is archived.
export function applyRollbackToRecords<T extends StoredObject>(
  objects: readonly T[],
  importId: string,
): { kept: T[]; archivedIds: Set<string>; archived: number; keptCount: number } {
  const kept: T[] = [];
  const archivedIds = new Set<string>();
  let archived = 0;
  let keptCount = 0;
  for (const record of objects) {
    const fromImport = record.source_ref?.import_id === importId;
    const edited = typeof record.version === 'number' && record.version > 1;
    if (fromImport && !edited) {
      archived += 1;
      archivedIds.add(record.id);
    } else {
      if (fromImport) keptCount += 1;
      kept.push(record);
    }
  }
  return { kept, archivedIds, archived, keptCount };
}

type MockDetectedSource = {
  system: 'hubspot' | 'pipedrive';
  object: 'contacts' | 'companies' | 'deals' | 'persons' | 'organizations';
  confidence: number;
};

// The real importer detects the source system from column headers (contract
// v12 section 8). The mock has no parsed columns at profile time, so it keys
// off the file name: any name containing hubspot or pipedrive, like the f14
// and f15 fixture names, gets a detected_source hint on the profile tables.
const SOURCE_SYSTEM_NEEDLES: ReadonlyArray<{ needle: string; system: MockDetectedSource['system'] }> = [
  { needle: 'hubspot', system: 'hubspot' },
  { needle: 'pipedrive', system: 'pipedrive' },
];

const SOURCE_OBJECT_NEEDLES: ReadonlyArray<{ needle: string; object: MockDetectedSource['object'] }> = [
  { needle: 'deal', object: 'deals' },
  { needle: 'contact', object: 'contacts' },
  { needle: 'person', object: 'persons' },
  { needle: 'organiz', object: 'organizations' },
  { needle: 'compan', object: 'companies' },
];

export function detectedSourceForFilename(filename: string): MockDetectedSource | null {
  const name = filename.toLowerCase();
  const system = SOURCE_SYSTEM_NEEDLES.find((item) => name.includes(item.needle))?.system;
  if (!system) return null;
  const object = SOURCE_OBJECT_NEEDLES.find((item) => name.includes(item.needle));
  return {
    system,
    object: object?.object ?? 'contacts',
    confidence: object ? 1 : 0.8,
  };
}

export const importHandlers: RequestHandler[] = [
  // GET /v1/imports?limit= : newest first, same shape as the contract
  // ImportSummary. Reads the persisted mock imports so it reflects records
  // created through the real POST /v1/imports route.
  http.get(/\/v1\/imports$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = workspaceOf(request);
    const limitParam = Number(new URL(request.url).searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 20;
    const rollbacks = loadRollbacks();
    const rows = loadImportEntries()
      .map(([, record]) => record)
      .filter((record) => !record.workspace || record.workspace === workspace)
      .map((record) => summaryOf(record, rollbacks))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, limit);
    return ok(rows);
  }),

  // POST /v1/imports/{id}/rollback : archives the records a COMPLETE import
  // created and nobody edited since. Repeat calls return the first result.
  // 409 INVALID_IMPORT_STATE when the import is not COMPLETE.
  http.post(/\/v1\/imports\/[^/]+\/rollback$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const id = importIdFrom(request);
    const entries = loadImportEntries();
    const pair = entries.find(([, record]) => record.id === id);
    if (!pair) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const record = pair[1];
    const prior = loadRollbacks()[id];
    if (prior) {
      return ok(prior);
    }
    if (record.state !== 'COMPLETE') {
      return errorBody('INVALID_IMPORT_STATE', 'Only a completed import can be undone.', 409);
    }
    const objects = loadJson<StoredObject[]>(OBJECTS_KEY) ?? [];
    const { kept, archivedIds, archived, keptCount } = applyRollbackToRecords(objects, id);
    saveJson(OBJECTS_KEY, kept);
    if (archivedIds.size > 0) {
      const relations = (loadJson<StoredRelation[]>(RELATIONS_KEY) ?? []).filter(
        (relation) => !archivedIds.has(relation.source_id) && !archivedIds.has(relation.target_id),
      );
      saveJson(RELATIONS_KEY, relations);
    }
    const rolledBackAt = new Date().toISOString();
    const result: StoredRollback = { import_id: id, archived, kept: keptCount, rolled_back_at: rolledBackAt };
    const rollbacks = loadRollbacks();
    rollbacks[id] = result;
    saveRollbacks(rollbacks);
    pair[1] = { ...record, rolledBackAt, rollbackResult: result, updatedAt: rolledBackAt };
    saveImportEntries(entries);
    return ok(result);
  }),
];
