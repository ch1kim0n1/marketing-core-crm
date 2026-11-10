import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

// Mock handlers owned by lane setB (M10 custom fields, API keys, webhooks, model key).
// Add handlers here, not in handlers.ts. Read shared mock records through
// mockFindObject and mockRelationsFor from handlers.ts.
//
// The custom fields store below was written by the orchestrator so the record panel
// (lane recA) and the settings screen (lane setB) share one source. setB may extend it
// but must keep exportMockCustomFields and the GET and POST behaviour.

type CustomField = components['schemas']['CustomField'];

const FIELDS_KEY = 'bc-mock-custom-fields-v1';
const TYPES = new Set(['contact', 'company', 'deal', 'lead', 'campaign']);
const KINDS = new Set(['text', 'number', 'date', 'boolean', 'select']);
const KEY_PATTERN = /^[a-z][a-z0-9_]{0,39}$/;

let memoryFields: Record<string, CustomField[]> = {};

function storageKey(workspace: string, type: string): string {
  return `${workspace}|${type}`;
}

function loadAll(): Record<string, CustomField[]> {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(FIELDS_KEY);
      if (raw !== null) return JSON.parse(raw) as Record<string, CustomField[]>;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return memoryFields;
}

function saveAll(all: Record<string, CustomField[]>): void {
  memoryFields = all;
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(FIELDS_KEY, JSON.stringify(all));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

/** Custom fields of one type in one mock workspace. */
export function exportMockCustomFields(workspace: string, type: string): CustomField[] {
  return loadAll()[storageKey(workspace, type)] ?? [];
}

export function resetIntegrationMocks(): void {
  saveAll({});
}

function respond(body: Record<string, unknown>, status = 200) {
  return HttpResponse.json(body, { status, headers: { 'X-Request-ID': crypto.randomUUID() } });
}
function ok(data: unknown, status = 200) {
  return respond({ data, meta: { request_id: crypto.randomUUID() } }, status);
}
function errorBody(code: string, message: string, status: number, details?: Array<{ path: string; reason: string }>) {
  return respond({ error: { code, message, request_id: crypto.randomUUID(), ...(details ? { details } : {}) } }, status);
}
function workspaceOf(request: Request): string | null {
  return request.headers.get('X-Workspace-ID');
}

export const integrationHandlers: RequestHandler[] = [
  http.get(/\/v1\/custom-fields$/, ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const type = new URL(request.url).searchParams.get('type') ?? '';
    if (!TYPES.has(type)) return errorBody('VALIDATION_ERROR', 'Choose a record type.', 400, [{ path: 'type', reason: 'invalid' }]);
    return ok(exportMockCustomFields(workspace, type));
  }),
  http.post(/\/v1\/custom-fields$/, async ({ request }) => {
    const workspace = workspaceOf(request);
    if (!workspace) return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const type = typeof body?.type === 'string' ? body.type : '';
    const key = typeof body?.key === 'string' ? body.key : '';
    const label = typeof body?.label === 'string' ? body.label.trim() : '';
    const kind = typeof body?.kind === 'string' ? body.kind : '';
    const options = Array.isArray(body?.options) ? (body.options as unknown[]).filter((o): o is string => typeof o === 'string') : undefined;
    if (!TYPES.has(type)) return errorBody('VALIDATION_ERROR', 'Choose a record type.', 400, [{ path: 'type', reason: 'invalid' }]);
    if (!KEY_PATTERN.test(key)) {
      return errorBody('VALIDATION_ERROR', 'Use lowercase letters, numbers and underscores, starting with a letter.', 400, [{ path: 'key', reason: 'pattern' }]);
    }
    if (label === '' || label.length > 60) return errorBody('VALIDATION_ERROR', 'Give the field a name of 1 to 60 characters.', 400, [{ path: 'label', reason: 'length' }]);
    if (!KINDS.has(kind)) return errorBody('VALIDATION_ERROR', 'Choose a field kind.', 400, [{ path: 'kind', reason: 'invalid' }]);
    if (kind === 'select' && (!options || options.length === 0)) {
      return errorBody('VALIDATION_ERROR', 'A choice list needs at least one option.', 400, [{ path: 'options', reason: 'required' }]);
    }
    if (kind !== 'select' && options !== undefined) {
      return errorBody('VALIDATION_ERROR', 'Only choice lists take options.', 400, [{ path: 'options', reason: 'not_allowed' }]);
    }
    const all = loadAll();
    const list = all[storageKey(workspace, type)] ?? [];
    const property = `cf_${key}`;
    if (list.some((f) => f.property === property)) {
      return errorBody('VALIDATION_ERROR', 'A field with this name already exists.', 400, [{ path: 'key', reason: 'exists' }]);
    }
    if (list.length >= 30) return errorBody('VALIDATION_ERROR', 'This record type already has 30 custom fields.', 400);
    const field: CustomField = { property, label, kind: kind as CustomField['kind'], ...(kind === 'select' ? { options } : {}) };
    all[storageKey(workspace, type)] = [...list, field];
    saveAll(all);
    return ok({ field, type_id: crypto.randomUUID(), type_version: list.length + 2 }, 201);
  }),
];
