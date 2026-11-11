import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';
import { detectedSourceForFilename } from './handlers-import.ts';
import { mockInstallStarterPlaybooks, mockPlaybookTitleForKey } from './handlers-playbooks.ts';

// Mock handlers for the M11d one-click setup run (contract v16). A run holds
// one item per import. Each read of a RUNNING run advances every working item
// one tick, like the mock worker: after two ticks the item resolves against
// the shared import state through handlers.ts helpers, so the import page and
// workspace list stay consistent. File names with "messy" end needs_review,
// names with "broken" end failed; everything else completes.

type Schema = components['schemas'];
type SetupRun = Schema['SetupRun'];
type SetupItem = Schema['SetupItem'];

const STORE_KEY = 'bc-mock-setup-runs-v1';
const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';
const TICKS_TO_FINISH = 2;

// Allowed at create per the contract: CREATED through AWAITING_APPROVAL.
// APPROVED, IMPORTING and later are refused. The mock's connector sync writes
// its imports already COMPLETE, so a COMPLETE import whose name marks it as a
// connector product is accepted too and resolves complete on the first pass.
const CREATABLE_IMPORT_STATES = new Set([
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

type StoredItem = SetupItem & { polls?: number };
type StoredRun = Omit<SetupRun, 'items'> & {
  items: StoredItem[];
  workspace?: string;
  byType: Record<string, number>;
};

type SetupStore = { runs: StoredRun[] };

function emptyStore(): SetupStore {
  return { runs: [] };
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

function store(): SetupStore {
  const loaded = loadStore<SetupStore>(STORE_KEY, emptyStore());
  if (!Array.isArray(loaded.runs)) loaded.runs = [];
  return loaded;
}

function saveStoreAll(value: SetupStore): void {
  saveStore(STORE_KEY, value);
}

export function resetSetupMocks(): void {
  saveStore(STORE_KEY, emptyStore());
}

function runsFor(workspace: string): StoredRun[] {
  return store().runs.filter((run) => run.workspace === workspace);
}

function findRun(workspace: string, id: string): StoredRun | null {
  return runsFor(workspace).find((run) => run.id === id) ?? null;
}

function saveRun(run: StoredRun): void {
  const data = store();
  const index = data.runs.findIndex((item) => item.id === run.id && item.workspace === run.workspace);
  if (index >= 0) data.runs[index] = run;
  else data.runs.push(run);
  saveStoreAll(data);
}

function runView(run: StoredRun): SetupRun {
  return {
    id: run.id,
    state: run.state,
    created_by: run.created_by,
    created_at: run.created_at,
    finished_at: run.finished_at,
    undone_at: run.undone_at,
    items: run.items.map(({ polls: _polls, ...item }) => {
      void _polls;
      return item;
    }),
    summary: run.summary,
    readiness: run.readiness,
    suggestions: run.suggestions,
  };
}

// ------------------------------------------------------------------ helpers

function itemOutcome(label: string): 'complete' | 'needs_review' | 'failed' {
  const name = label.toLowerCase();
  if (name.includes('messy')) return 'needs_review';
  if (name.includes('broken')) return 'failed';
  return 'complete';
}

function isConnectorImport(filename: string): boolean {
  return detectedSourceForFilename(filename) !== null;
}

function setupSourceFor(filename: string): SetupItem['source'] {
  return detectedSourceForFilename(filename)?.system ?? 'file';
}

// Readiness findings mapped to starter playbooks, weakest first. Reasons are
// plain sentences with no record values, like the contract asks.
const SUGGESTION_CANDIDATES: ReadonlyArray<{ key: string; reason: string }> = [
  { key: 'data-import-review', reason: 'Check the counts and a few records from this import.' },
  { key: 'missing-contact-details', reason: 'Some contacts have no email address or a broken one.' },
  { key: 'duplicate-contact-cleanup', reason: 'Some contacts look like the same person twice.' },
  { key: 'link-contact-to-company', reason: 'Some contacts are not linked to a company.' },
  { key: 'stale-deal-revive', reason: 'Some open deals have gone quiet.' },
];

// Suggestions point only at installed, active playbooks, like the API.
function buildSuggestions(workspace: string, hasComplete: boolean): SetupRun['suggestions'] {
  if (!hasComplete) return [];
  const out: NonNullable<SetupRun['suggestions']> = [];
  for (const candidate of SUGGESTION_CANDIDATES) {
    const title = mockPlaybookTitleForKey(workspace, candidate.key);
    if (!title) continue;
    out.push({ playbook_key: candidate.key, title, reason: candidate.reason });
    if (out.length >= 5) break;
  }
  return out;
}

// ------------------------------------------------------------------ advance

async function advanceRun(run: StoredRun): Promise<void> {
  if (run.state !== 'RUNNING') return;
  const workspace = run.workspace ?? 'mock-workspace';
  const storeModule = await import('./handlers.ts');
  let anyComplete = run.items.some((item) => item.status === 'complete');
  for (const item of run.items) {
    if (item.status !== 'working') continue;
    item.polls = (item.polls ?? 0) + 1;
    if ((item.polls ?? 0) < TICKS_TO_FINISH) continue;
    const outcome = itemOutcome(item.label);
    const finished = storeModule.mockFinishImportForSetup(workspace, item.import_id, outcome);
    if (!finished) {
      item.status = 'failed';
      item.reasons = ['The import could not be finished. Open it to see what happened.'];
      item.records = null;
      continue;
    }
    if (outcome === 'needs_review') {
      item.status = 'needs_review';
      item.records = null;
      item.reasons = [
        'Some rows were set aside. Review them on the import page.',
        'A few values did not match the checks. Fix them or import anyway.',
      ];
    } else if (outcome === 'failed') {
      item.status = 'failed';
      item.records = null;
      item.reasons = ['The import failed while reading the file. Check the file and try again.'];
    } else {
      item.status = 'complete';
      item.records = finished.records;
      item.reasons = [];
      item.notes = /contacts/i.test(item.label) ? ['Left out, no matching field: contact_id.'] : [];
      for (const [type, count] of Object.entries(finished.recordsByType)) {
        run.byType[type] = (run.byType[type] ?? 0) + count;
      }
      anyComplete = true;
    }
  }

  const working = run.items.some((item) => item.status === 'working');
  const needsReview = run.items.some((item) => item.status === 'needs_review');
  const allFailed = run.items.every((item) => item.status === 'failed');
  run.state = working ? 'RUNNING' : needsReview ? 'NEEDS_REVIEW' : allFailed ? 'FAILED' : 'DONE';
  if (run.state !== 'RUNNING' && run.finished_at === null) {
    run.finished_at = new Date().toISOString();
  }

  if (run.state === 'DONE' || run.state === 'NEEDS_REVIEW') {
    // Installing starters is idempotent; the API does it once when the run
    // first finishes for an admin, which the mock principal always is.
    mockInstallStarterPlaybooks(workspace);
    const importsComplete = run.items.filter((item) => item.status === 'complete').length;
    run.summary = anyComplete
      ? {
          records_by_type: { ...run.byType },
          imports_complete: importsComplete,
          imports_total: run.items.length,
        }
      : null;
    run.readiness = anyComplete ? { overall_level: 3, overall_label: 'Usable' } : null;
    run.suggestions = buildSuggestions(workspace, anyComplete);
  } else if (anyComplete) {
    const importsComplete = run.items.filter((item) => item.status === 'complete').length;
    run.summary = {
      records_by_type: { ...run.byType },
      imports_complete: importsComplete,
      imports_total: run.items.length,
    };
    run.readiness = { overall_level: 3, overall_label: 'Usable' };
    run.suggestions = buildSuggestions(workspace, true);
  }
}

// ------------------------------------------------------------------ routes

export const setupHandlers: RequestHandler[] = [
  http.post(/\/v1\/setup\/runs$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const idem = requireIdem(request);
    if (idem) return idem;
    const body = await parseBody(request);
    const importIds = body.import_ids;
    if (
      !Array.isArray(importIds) ||
      importIds.length < 1 ||
      importIds.length > 10 ||
      importIds.some((id) => typeof id !== 'string' || id === '') ||
      new Set(importIds).size !== importIds.length
    ) {
      return errorBody('VALIDATION_ERROR', 'import_ids must be 1 to 10 unique ids.', 422);
    }
    const storeModule = await import('./handlers.ts');
    const items: StoredItem[] = [];
    for (const importId of importIds as string[]) {
      const found = storeModule.mockFindImportForSetup(gate.workspace, importId);
      if (!found) {
        return errorBody('NOT_FOUND', 'An import was not found in this workspace.', 404);
      }
      const already = runsFor(gate.workspace).some((run) =>
        run.items.some((item) => item.import_id === importId),
      );
      if (already) {
        return errorBody('CONFLICT', 'An import already belongs to a setup run.', 409);
      }
      const connectorComplete = found.state === 'COMPLETE' && isConnectorImport(found.filename);
      if (!CREATABLE_IMPORT_STATES.has(found.state) && !connectorComplete) {
        return errorBody('CONFLICT', 'An import is already finished or cannot join a setup run.', 409);
      }
      items.push({
        import_id: importId,
        label: found.filename,
        source: setupSourceFor(found.filename),
        status: 'working',
        reasons: [],
        records: null,
        notes: [],
      });
    }
    const now = new Date().toISOString();
    const run: StoredRun = {
      id: crypto.randomUUID(),
      state: 'RUNNING',
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      created_at: now,
      finished_at: null,
      undone_at: null,
      items,
      summary: null,
      readiness: null,
      suggestions: [],
      workspace: gate.workspace,
      byType: {},
    };
    saveRun(run);
    // One advance pass up front, like the API, so the response already shows
    // progress instead of every item stuck on working.
    await advanceRun(run);
    saveRun(run);
    return ok(runView(run));
  }),

  http.get(/\/v1\/setup\/runs$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const limitParam = Number(new URL(request.url).searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 20) : 10;
    const rows = runsFor(gate.workspace)
      .slice()
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, limit)
      .map(runView);
    return ok(rows);
  }),

  http.get(/\/v1\/setup\/runs\/[^/]+$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const run = findRun(gate.workspace, setupRunIdFrom(request));
    if (!run) return errorBody('NOT_FOUND', 'Setup run not found.', 404);
    await advanceRun(run);
    saveRun(run);
    return ok(runView(run));
  }),

  http.post(/\/v1\/setup\/runs\/[^/]+\/undo$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const run = findRun(gate.workspace, setupRunIdFrom(request));
    if (!run) return errorBody('NOT_FOUND', 'Setup run not found.', 404);
    if (run.state !== 'DONE' && run.state !== 'NEEDS_REVIEW') {
      return errorBody('CONFLICT', 'Only a finished run can be undone.', 409);
    }
    const storeModule = await import('./handlers.ts');
    const workspace = run.workspace ?? 'mock-workspace';
    for (const item of run.items) {
      if (item.status === 'complete') {
        storeModule.mockRollbackImportForSetup(workspace, item.import_id);
      } else if (item.status === 'working') {
        storeModule.mockCancelImportForSetup(workspace, item.import_id);
      }
      item.status = 'undone';
      item.reasons = [];
      item.records = null;
      item.polls = 0;
    }
    run.state = 'UNDONE';
    run.undone_at = new Date().toISOString();
    run.summary = null;
    run.readiness = null;
    run.suggestions = [];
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

function setupRunIdFrom(request: Request): string {
  return new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
}

async function parseBody(request: Request): Promise<Record<string, unknown>> {
  const body = (await request.json().catch(() => null)) as unknown;
  return body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : {};
}
