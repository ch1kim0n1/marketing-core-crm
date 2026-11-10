import { http, HttpResponse, type RequestHandler } from 'msw';

import {
  BULK_WORKSPACE_ID,
  bulkContactById,
  CRM_SEED_OBJECTS,
  recordWorkspace,
} from './crm-seed.ts';
import type { MockObjectRecord } from './handlers.ts';
import { getArchivedIds, markObjectsArchived, restoreArchivedObjects } from '../lib/screens/archived.ts';

// Mock handlers owned by the web-screens lane (M9). Add handlers here, not in handlers.ts.
//
// Archive and restore live here because handlers.ts has no object mutation
// routes yet. The mock store is read through sessionStorage (writes are
// persisted there by handlers.ts) plus the deterministic seeds; archived ids
// are tracked in the shared overlay in lib/screens/archived.ts, which the
// screens also read to hide archived rows.

const OBJECTS_KEY = 'bc-mock-objects-v1';

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function requestId(): string {
  return crypto.randomUUID();
}

function meta(): { request_id: string } {
  return { request_id: requestId() };
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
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

function ok(data: unknown) {
  return respond({ data, meta: meta() });
}

function requireWorkspace(request: Request) {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
  }
  if (workspace === '00000000-0000-4000-8000-0000000000ff') {
    return errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403);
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
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  // /v1/objects/<id> or /v1/objects/<id>/restore
  return segments[2] ?? '';
}

// Stored objects are persisted to sessionStorage on every write in
// handlers.ts, so reading the key here sees the current mock store.
function storedObjects(): MockObjectRecord[] {
  if (!isBrowser()) return [];
  try {
    const raw = sessionStorage.getItem(OBJECTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? (parsed as MockObjectRecord[]) : [];
  } catch {
    return [];
  }
}

function seedFor(workspace: string, id: string): MockObjectRecord | null {
  const seed = CRM_SEED_OBJECTS.find((item) => item.id === id);
  if (seed && recordWorkspace(seed) === workspace) return seed;
  if (workspace === BULK_WORKSPACE_ID) return bulkContactById(id);
  return null;
}

function findObject(workspace: string, id: string): MockObjectRecord | null {
  const stored = storedObjects().find(
    (item) => item.id === id && recordWorkspace(item) === workspace,
  );
  if (stored) return stored;
  return seedFor(workspace, id);
}

function serializeObject(record: MockObjectRecord): Record<string, unknown> {
  const { type_key: _typeKey, workspace: _workspace, ...rest } = record;
  void _typeKey;
  void _workspace;
  return { ...rest, data: { ...(rest.data as Record<string, unknown>) } };
}

function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  return request.json().then((value) =>
    value && typeof value === 'object' ? (value as Record<string, unknown>) : {},
  );
}

export const screensHandlers: RequestHandler[] = [
  // DELETE /v1/objects/{id}: archives the record. The mock keeps the row and
  // records the id in the shared overlay; list screens hide archived ids.
  http.delete(/\/v1\/objects\/[^/]+$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const workspace = requestWorkspace(request);
    const id = objectIdFrom(request);
    const record = findObject(workspace, id);
    if (!record || getArchivedIds().has(id)) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    const body = await parseJsonBody(request);
    const expectedVersion =
      typeof body.expected_version === 'number' ? body.expected_version : Number.NaN;
    if (expectedVersion !== record.version) {
      return errorBody('VERSION_CONFLICT', 'Someone else changed this record.', 409, [
        {
          path: 'expected_version',
          reason: 'The record version is stale.',
          current: serializeObject(record),
        },
      ]);
    }
    markObjectsArchived([id]);
    return ok(serializeObject(record));
  }),

  // POST /v1/objects/{id}/restore: un-archives the record. Idempotent: a
  // record that is not archived still returns itself.
  http.post(/\/v1\/objects\/[^/]+\/restore$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const workspace = requestWorkspace(request);
    const id = objectIdFrom(request);
    const record = findObject(workspace, id);
    if (!record) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    restoreArchivedObjects([id]);
    return ok(serializeObject(record));
  }),
];
