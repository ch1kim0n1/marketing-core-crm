import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';
import { STARTER_PLAYBOOKS } from '@bc/domain/playbooks';

import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';
import { CRM_SEED_OBJECTS, recordWorkspace } from './crm-seed.ts';
import type { MockObjectRecord } from './handlers.ts';

// Mock handlers for the M11d playbook surface (contract v16). Playbooks and
// runs live per workspace in sessionStorage like the other mock stores.
// Starter playbooks come from @bc/domain/playbooks so the mock installs the
// same twelve the real API does. Runs snapshot the playbook steps at start,
// so later edits do not change a run in progress.

type Schema = components['schemas'];
type Playbook = Schema['Playbook'];
type PlaybookRun = Schema['PlaybookRun'];
type PlaybookStepDef = Schema['PlaybookStepDef'];

const STORE_KEY = 'bc-mock-playbooks-v1';
const OBJECTS_KEY = 'bc-mock-objects-v1';
const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';
const STARTER_TOTAL = STARTER_PLAYBOOKS.length;
const KEY_PATTERN = /^[a-z][a-z0-9-]{1,59}$/;
const APPLIES_TO = new Set(['contact', 'company', 'deal', 'campaign']);

type StoredPlaybook = Playbook & { workspace?: string };
type StoredRun = PlaybookRun & { workspace?: string };

type PlaybookStore = {
  playbooks: StoredPlaybook[];
  runs: StoredRun[];
};

function emptyStore(): PlaybookStore {
  return { playbooks: [], runs: [] };
}

const memoryStores = new Map<string, unknown>();

function loadStore<T>(key: string, fallback: T): T {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw !== null) return JSON.parse(raw) as T;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return (memoryStores.get(key) as T | undefined) ?? fallback;
}

function saveStore<T>(key: string, value: T): void {
  memoryStores.set(key, value);
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

function store(): PlaybookStore {
  const loaded = loadStore<PlaybookStore>(STORE_KEY, emptyStore());
  if (!Array.isArray(loaded.playbooks)) loaded.playbooks = [];
  if (!Array.isArray(loaded.runs)) loaded.runs = [];
  return loaded;
}

function saveStoreAll(value: PlaybookStore): void {
  saveStore(STORE_KEY, value);
}

export function resetPlaybookMocks(): void {
  saveStore(STORE_KEY, emptyStore());
}

// ------------------------------------------------------------ record reads

function loadStoredObjects(): MockObjectRecord[] {
  if (typeof sessionStorage === 'undefined') return [];
  try {
    const raw = sessionStorage.getItem(OBJECTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? (parsed as MockObjectRecord[]) : [];
  } catch {
    return [];
  }
}

function findRecord(workspace: string, id: string): MockObjectRecord | null {
  const stored = loadStoredObjects().find(
    (item) => item.id === id && recordWorkspace(item) === workspace,
  );
  if (stored) return stored;
  const seed = CRM_SEED_OBJECTS.find((item) => item.id === id && recordWorkspace(item) === workspace);
  return seed ?? null;
}

function recordIsArchived(record: MockObjectRecord): boolean {
  return record.data.archived === true;
}

// ------------------------------------------------------------ store helpers

function playbooksFor(workspace: string): StoredPlaybook[] {
  return store().playbooks.filter((item) => item.workspace === workspace);
}

function runsFor(workspace: string): StoredRun[] {
  return store().runs.filter((item) => item.workspace === workspace);
}

function findPlaybook(workspace: string, id: string): StoredPlaybook | null {
  return playbooksFor(workspace).find((item) => item.id === id) ?? null;
}

function findPlaybookByKey(workspace: string, key: string): StoredPlaybook | null {
  return playbooksFor(workspace).find((item) => item.key === key) ?? null;
}

function findRun(workspace: string, id: string): StoredRun | null {
  return runsFor(workspace).find((item) => item.id === id) ?? null;
}

function savePlaybook(playbook: StoredPlaybook): void {
  const data = store();
  const index = data.playbooks.findIndex((item) => item.id === playbook.id && item.workspace === playbook.workspace);
  if (index >= 0) data.playbooks[index] = playbook;
  else data.playbooks.push(playbook);
  saveStoreAll(data);
}

function saveRun(run: StoredRun): void {
  const data = store();
  const index = data.runs.findIndex((item) => item.id === run.id && item.workspace === run.workspace);
  if (index >= 0) data.runs[index] = run;
  else data.runs.push(run);
  saveStoreAll(data);
}

function playbookView(playbook: StoredPlaybook, openRuns: number): Playbook {
  const { workspace: _workspace, ...rest } = playbook;
  void _workspace;
  return { ...rest, open_runs: openRuns };
}

function openRunCount(workspace: string, playbookId: string): number {
  return runsFor(workspace).filter((run) => run.playbook_id === playbookId && run.state === 'OPEN').length;
}

function runView(run: StoredRun): PlaybookRun {
  const { workspace: _workspace, ...rest } = run;
  void _workspace;
  return rest;
}

function recordLabel(record: MockObjectRecord | null, id: string): string {
  if (!record) return `record ${id.slice(0, 8)}`;
  const data = record.data;
  for (const key of ['name', 'title', 'email']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return `record ${id.slice(0, 8)}`;
}

// ------------------------------------------------------------ starters

// Installs the starters whose key is missing. Safe to repeat, like the real
// repository. Returns the number inserted. Shared with the setup mock, which
// installs starters when a run first finishes.
export function mockInstallStarterPlaybooks(workspace: string): number {
  const data = store();
  const existing = new Set(playbooksFor(workspace).map((item) => item.key));
  let installed = 0;
  for (const starter of STARTER_PLAYBOOKS) {
    if (existing.has(starter.key)) continue;
    data.playbooks.push({
      id: crypto.randomUUID(),
      key: starter.key,
      title: starter.title,
      description: starter.description,
      applies_to: starter.applies_to,
      steps: starter.steps.map((step) => ({ title: step.title, ...(step.detail ? { detail: step.detail } : {}) })),
      source: 'starter',
      archived: false,
      open_runs: 0,
      workspace,
    });
    installed += 1;
  }
  if (installed > 0) saveStoreAll(data);
  return installed;
}

// Used by the agent mock for the playbook.start step preview.
export function mockPlaybookTitleForKey(workspace: string, key: string): string | null {
  return findPlaybookByKey(workspace, key)?.title ?? null;
}

// Used by the agent mock for playbook.start validation at proposal time.
// Returns an error message, or null when the start is allowed.
export function mockCheckPlaybookStart(workspace: string, playbookKey: string, objectId: string): string | null {
  const playbook = findPlaybookByKey(workspace, playbookKey);
  if (!playbook || playbook.archived) return 'The playbook was not found.';
  const record = findRecord(workspace, objectId);
  if (!record || recordIsArchived(record)) return 'The record was not found.';
  if (playbook.applies_to !== null && playbook.applies_to !== record.type_key) {
    return 'This playbook is for a different kind of record.';
  }
  const open = runsFor(workspace).some(
    (run) => run.playbook_id === playbook.id && run.object_id === objectId && run.state === 'OPEN',
  );
  if (open) return 'This playbook is already running on that record.';
  return null;
}

// Used by the agent mock executor: starts a run like POST /runs does, or
// throws a plain Error the executor turns into a failed step.
export function mockStartPlaybookRunForAgent(
  workspace: string,
  playbookKey: string,
  objectId: string,
): { playbook_run_id: string } {
  const playbook = findPlaybookByKey(workspace, playbookKey);
  if (!playbook || playbook.archived) throw new Error('The playbook was not found.');
  const record = findRecord(workspace, objectId);
  if (!record || recordIsArchived(record)) throw new Error('The record was not found.');
  if (playbook.applies_to !== null && playbook.applies_to !== record.type_key) {
    throw new Error('This playbook is for a different kind of record.');
  }
  const clash = runsFor(workspace).some(
    (run) => run.playbook_id === playbook.id && run.object_id === objectId && run.state === 'OPEN',
  );
  if (clash) throw new Error('This playbook is already running on that record.');
  const run = buildRun(workspace, playbook, record, null);
  saveRun(run);
  return { playbook_run_id: run.id };
}

// Used by the agent mock undo: cancels only when the run is still OPEN and
// no step was ticked, like the contract says.
export function mockCancelPlaybookRunForAgent(workspace: string, runId: string): 'cancelled' | 'skipped' {
  const run = findRun(workspace, runId);
  if (!run || run.state !== 'OPEN') return 'skipped';
  if (run.steps.some((step) => step.done)) return 'skipped';
  run.state = 'CANCELLED';
  run.finished_at = new Date().toISOString();
  saveRun(run);
  return 'cancelled';
}

// ------------------------------------------------------------ run helpers

function buildRun(
  workspace: string,
  playbook: StoredPlaybook,
  record: MockObjectRecord,
  dueAt: string | null,
): StoredRun {
  const now = new Date().toISOString();
  return {
    id: crypto.randomUUID(),
    playbook_id: playbook.id,
    playbook_key: playbook.key,
    playbook_title: playbook.title,
    object_id: record.id,
    object_label: recordLabel(record, record.id),
    object_type: record.type_key,
    state: 'OPEN',
    steps: playbook.steps.map((step) => ({
      title: step.title,
      ...(step.detail ? { detail: step.detail } : {}),
      done: false,
      done_by: null,
      done_at: null,
    })),
    started_by: MOCK_CURRENT_PRINCIPAL_ID,
    started_at: now,
    finished_at: null,
    due_at: dueAt,
    workspace,
  };
}

// ------------------------------------------------------------ validation

function validationError(message: string) {
  return errorBody('VALIDATION_ERROR', message, 422);
}

function parseSteps(raw: unknown): PlaybookStepDef[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) return null;
  const steps: PlaybookStepDef[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const step = item as Record<string, unknown>;
    const title = typeof step.title === 'string' ? step.title.trim() : '';
    if (title === '' || title.length > 140) return null;
    const detail = typeof step.detail === 'string' ? step.detail.trim() : '';
    if (detail.length > 300) return null;
    steps.push(detail === '' ? { title } : { title, detail });
  }
  return steps;
}

function parseAppliesTo(raw: unknown): Playbook['applies_to'] | undefined {
  if (raw === null) return null;
  if (typeof raw === 'string' && APPLIES_TO.has(raw)) return raw as Playbook['applies_to'];
  return undefined;
}

// ------------------------------------------------------------------ routes

export const playbookHandlers: RequestHandler[] = [
  http.get(/\/v1\/playbooks$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const includeArchived = new URL(request.url).searchParams.get('include_archived') === 'true';
    const rows = playbooksFor(gate.workspace)
      .filter((item) => includeArchived || !item.archived)
      .sort((a, b) => {
        if (a.archived !== b.archived) return a.archived ? 1 : -1;
        return a.title.localeCompare(b.title);
      })
      .map((item) => playbookView(item, openRunCount(gate.workspace, item.id)));
    return ok(rows);
  }),

  http.post(/\/v1\/playbooks$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const idem = requireIdem(request);
    if (idem) return idem;
    const body = await parseBody(request);
    const key = typeof body.key === 'string' ? body.key.trim() : '';
    if (!KEY_PATTERN.test(key)) return validationError('key must match ^[a-z][a-z0-9-]{1,59}$.');
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (title === '' || title.length > 120) return validationError('title must be 1 to 120 characters.');
    const description = typeof body.description === 'string' ? body.description.trim().slice(0, 500) : '';
    const appliesTo = parseAppliesTo(body.applies_to);
    if (appliesTo === undefined) return validationError('applies_to must be a record type or null.');
    const steps = parseSteps(body.steps);
    if (!steps) return validationError('steps must be 1 to 20 items with a title of 1 to 140 characters.');
    if (findPlaybookByKey(gate.workspace, key)) {
      return errorBody('CONFLICT', 'A playbook with this key already exists.', 409);
    }
    const playbook: StoredPlaybook = {
      id: crypto.randomUUID(),
      key,
      title,
      description,
      applies_to: appliesTo,
      steps,
      source: 'custom',
      archived: false,
      open_runs: 0,
      workspace: gate.workspace,
    };
    savePlaybook(playbook);
    return ok(playbookView(playbook, 0));
  }),

  http.post(/\/v1\/playbooks\/starters$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const installed = mockInstallStarterPlaybooks(gate.workspace);
    return ok({ installed, total: STARTER_TOTAL });
  }),

  http.patch(/\/v1\/playbooks\/[^/]+$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const playbook = findPlaybook(gate.workspace, playbookIdFrom(request));
    if (!playbook) return errorBody('NOT_FOUND', 'Playbook not found.', 404);
    const body = await parseBody(request);
    if (body.title !== undefined) {
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      if (title === '' || title.length > 120) return validationError('title must be 1 to 120 characters.');
      playbook.title = title;
    }
    if (body.description !== undefined) {
      if (typeof body.description !== 'string' || body.description.length > 500) {
        return validationError('description must be at most 500 characters.');
      }
      playbook.description = body.description.trim();
    }
    if (body.steps !== undefined) {
      const steps = parseSteps(body.steps);
      if (!steps) return validationError('steps must be 1 to 20 items with a title of 1 to 140 characters.');
      playbook.steps = steps;
    }
    if (body.archived !== undefined) {
      if (typeof body.archived !== 'boolean') return validationError('archived must be true or false.');
      playbook.archived = body.archived;
    }
    savePlaybook(playbook);
    return ok(playbookView(playbook, openRunCount(gate.workspace, playbook.id)));
  }),

  http.post(/\/v1\/playbooks\/[^/]+\/runs$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const idem = requireIdem(request);
    if (idem) return idem;
    const playbook = findPlaybook(gate.workspace, playbookIdFrom(request));
    if (!playbook || playbook.archived) return errorBody('NOT_FOUND', 'Playbook not found.', 404);
    const body = await parseBody(request);
    const objectId = typeof body.object_id === 'string' ? body.object_id : '';
    if (objectId === '') return validationError('object_id is required.');
    const record = findRecord(gate.workspace, objectId);
    if (!record || recordIsArchived(record)) return errorBody('NOT_FOUND', 'Record not found.', 404);
    if (playbook.applies_to !== null && playbook.applies_to !== record.type_key) {
      return validationError('This playbook is meant for a different kind of record.');
    }
    const dueAt = typeof body.due_at === 'string' && body.due_at !== '' ? body.due_at : null;
    const clash = runsFor(gate.workspace).some(
      (run) => run.playbook_id === playbook.id && run.object_id === record.id && run.state === 'OPEN',
    );
    if (clash) {
      return errorBody('CONFLICT', 'This playbook is already running on that record.', 409);
    }
    const run = buildRun(gate.workspace, playbook, record, dueAt);
    saveRun(run);
    return ok(runView(run));
  }),

  http.get(/\/v1\/playbook-runs$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const url = new URL(request.url);
    const objectId = url.searchParams.get('object_id');
    const state = url.searchParams.get('state');
    const mine = url.searchParams.get('mine') === 'true';
    const limitParam = Number(url.searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 50;
    const cursor = Number.parseInt(url.searchParams.get('cursor') ?? '0', 10) || 0;
    let rows = runsFor(gate.workspace)
      .slice()
      .sort((a, b) => b.started_at.localeCompare(a.started_at) || b.id.localeCompare(a.id));
    if (objectId) rows = rows.filter((run) => run.object_id === objectId);
    if (state === 'OPEN' || state === 'DONE' || state === 'CANCELLED') {
      rows = rows.filter((run) => run.state === state);
    }
    if (mine) rows = rows.filter((run) => run.started_by === MOCK_CURRENT_PRINCIPAL_ID);
    const page = rows.slice(cursor, cursor + limit);
    const next = cursor + limit;
    return respond({
      data: page.map(runView),
      meta: { request_id: requestId(), next_cursor: next < rows.length ? String(next) : null },
    });
  }),

  http.patch(/\/v1\/playbook-runs\/[^/]+\/steps\/\d+$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const run = findRun(gate.workspace, playbookRunIdFrom(request));
    if (!run) return errorBody('NOT_FOUND', 'Playbook run not found.', 404);
    if (run.state !== 'OPEN') return errorBody('CONFLICT', 'Only an open run can be changed.', 409);
    const index = stepIndexFrom(request);
    if (index === null || index < 0 || index >= run.steps.length) {
      return validationError('The step number is out of range.');
    }
    const body = await parseBody(request);
    if (typeof body.done !== 'boolean') return validationError('done must be true or false.');
    const step = run.steps[index];
    if (step) {
      step.done = body.done;
      step.done_by = body.done ? MOCK_CURRENT_PRINCIPAL_ID : null;
      step.done_at = body.done ? new Date().toISOString() : null;
    }
    const allDone = run.steps.every((item) => item.done);
    if (allDone) {
      run.state = 'DONE';
      run.finished_at = new Date().toISOString();
    }
    saveRun(run);
    return ok(runView(run));
  }),

  http.post(/\/v1\/playbook-runs\/[^/]+\/cancel$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const run = findRun(gate.workspace, playbookRunIdFrom(request));
    if (!run) return errorBody('NOT_FOUND', 'Playbook run not found.', 404);
    if (run.state !== 'OPEN') return errorBody('CONFLICT', 'Only an open run can be stopped.', 409);
    run.state = 'CANCELLED';
    run.finished_at = new Date().toISOString();
    saveRun(run);
    return ok(runView(run));
  }),
];

// ------------------------------------------------------------------ shared

function requestId(): string {
  return crypto.randomUUID();
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function ok(data: unknown, status = 200) {
  return respond({ data, meta: { request_id: requestId() } }, status);
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function workspaceGate(request: Request): { workspace: string } | { error: ReturnType<typeof respond> } {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return { error: errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400) };
  }
  if (workspace === FORBIDDEN_WORKSPACE_ID) {
    return { error: errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403) };
  }
  return { workspace };
}

function requireIdem(request: Request) {
  if (!request.headers.get('Idempotency-Key')) {
    return errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.', 400);
  }
  return null;
}

function playbookIdFrom(request: Request): string {
  return new URL(request.url).pathname.split('/').filter(Boolean)[2] ?? '';
}

function playbookRunIdFrom(request: Request): string {
  return new URL(request.url).pathname.split('/').filter(Boolean)[2] ?? '';
}

function stepIndexFrom(request: Request): number | null {
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  const raw = segments[4] ?? '';
  const index = Number.parseInt(raw, 10);
  return Number.isInteger(index) ? index : null;
}

async function parseBody(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.json().catch(() => null)) as unknown;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}
