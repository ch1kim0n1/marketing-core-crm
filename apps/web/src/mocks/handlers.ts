import { http, HttpResponse, type RequestHandler } from 'msw';

import { authHandlers } from './handlers-auth.ts';
import { agentHandlers, resetAgentMocks } from './handlers-agent.ts';
import { applyRollbackToRecords, detectedSourceForFilename, importHandlers } from './handlers-import.ts';
import { screensHandlers } from './handlers-screens.ts';
import { shellHandlers } from './handlers-shell.ts';
import { tourHandlers } from './handlers-tour.ts';
import { connectorHandlers, resetConnectorMocks } from './handlers-connectors.ts';
import { readinessHandlers, resetReadinessMocks } from './handlers-readiness.ts';
import { playbookHandlers, resetPlaybookMocks } from './handlers-playbooks.ts';
import { resetSetupMocks, setupHandlers } from './handlers-setup.ts';
import { recordHandlers } from './handlers-record.ts';
import { exportMockCustomFields, integrationHandlers, resetIntegrationMocks } from './handlers-integrations.ts';
import { mockAiEnabled, resetWorkspaceMocks, workspaceHandlers } from './handlers-workspace.ts';
import { stableStringify } from '@bc/domain';

import type { components } from '@bc/contracts';

import {
  fixtureByFilename,
  fixtureByKey,
  type MockFixture,
  type ObjectSeed,
} from './fixtures.ts';
import {
  BULK_WORKSPACE_ID,
  CRM_SEED_OBJECTS,
  CRM_SEED_RELATIONS,
  bulkContactById,
  bulkContactRecords,
  recordWorkspace,
} from './crm-seed.ts';

type Schema = components['schemas'];
type MappingIR = Schema['MappingIR'];
type Validation = Schema['Validation'];
type ImportState =
  | 'CREATED'
  | 'UPLOADING'
  | 'UPLOADED'
  | 'SCANNING'
  | 'PROFILED'
  | 'MAPPING_PROPOSED'
  | 'REVIEW_REQUIRED'
  | 'VALIDATING'
  | 'VALIDATED'
  | 'AWAITING_APPROVAL'
  | 'APPROVED'
  | 'IMPORTING'
  | 'RECONCILING'
  | 'COMPLETE'
  | 'FAILED'
  | 'CANCEL_REQUESTED'
  | 'CANCELLED'
  | 'NEEDS_REVIEW';

type WorkerPending =
  | { kind: 'profile' }
  | { kind: 'validate'; step: number; run: Validation }
  | { kind: 'execute'; step: number }
  | { kind: 'cancel' };

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const SUPPORTED_EXTENSIONS = new Set(['.csv', '.json']);
const IMPORTS_KEY = 'bc-mock-imports-v2';
const OBJECTS_KEY = 'bc-mock-objects-v1';
const RELATIONS_KEY = 'bc-mock-relations-v1';
const EXPORT_JOBS_KEY = 'bc-mock-export-jobs-v1';
// Same key handlers-import.ts uses for rollback results, so import summaries
// show rolled_back_at no matter which mock path performed the rollback.
const IMPORT_ROLLBACKS_KEY = 'bc-mock-import-rollbacks-v1';
const REJECTED_PAGE_SIZE = 25;
const OBJECTS_PAGE_DEFAULT = 50;
const OBJECTS_PAGE_MAX = 100;

// Workspace id that always answers 403, used to exercise permission states.
export const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';

export const OBJECT_TYPE_IDS = {
  contact: '11111111-1111-4111-8111-111111111111',
  company: '22222222-2222-4222-8222-222222222222',
  deal: '33333333-3333-4333-8333-333333333333',
  lead: '55555555-5555-4555-8555-555555555555',
  pipeline: '66666666-6666-4666-8666-666666666666',
  segment: '77777777-7777-4777-8777-777777777777',
  view: '88888888-8888-4888-8888-888888888888',
  campaign: '99999999-9999-4999-8999-999999999999',
  activity: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
} as const;

// Relation type ids mirror tests/fixtures/object-types.v1.json and
// tests/fixtures/crm-types.v1.json relation_types.
export const RELATION_TYPE_IDS = {
  contact_company: '44444444-4444-4444-8444-444444444444',
  deal_contact: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  deal_company: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  lead_contact: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  campaign_segment: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  activity_contact: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
} as const;

const OBJECT_TYPE_KEYS = Object.keys(OBJECT_TYPE_IDS) as (keyof typeof OBJECT_TYPE_IDS)[];

export type MockRelation = {
  id: string;
  relation_type_id: string;
  source_id: string;
  target_id: string;
  created_at: string;
  workspace?: string;
};

export type MockObjectRecord = {
  id: string;
  type_id: string;
  type_key: string;
  data: Record<string, unknown>;
  version: number;
  source_ref: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
  workspace?: string;
};

export type MockImport = {
  id: string;
  artifactId: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  fixtureKey: string;
  state: ImportState;
  stageProgress: number;
  jobRevision: number;
  mappingRevision: number;
  mapping: { revision: number; ir: MappingIR; ir_sha256: string } | null;
  latestRun: Validation | null;
  acknowledgedWarnings: string[];
  approval: {
    token: string;
    mappingSha256: string;
    validationSha256: string;
    expiresAt: string;
    consumed: boolean;
  } | null;
  pending: WorkerPending | null;
  error: { code: string; message: string } | null;
  objectsWritten: boolean;
  latestRunRunCount?: number;
  rolledBackAt?: string | null;
  rollbackResult?: { import_id: string; archived: number; kept: number; rolled_back_at: string } | null;
  workspace?: string;
  createdAt: string;
  updatedAt: string;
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
    // Storage full or blocked; state still lives in memory for this session.
  }
}

function loadImports(): Map<string, MockImport> {
  const map = new Map<string, MockImport>();
  const entries = loadJson<[string, MockImport][]>(IMPORTS_KEY);
  if (entries) {
    for (const [id, record] of entries) {
      if (record && typeof record.id === 'string') map.set(id, record);
    }
  }
  return map;
}

function loadObjects(): MockObjectRecord[] {
  return loadJson<MockObjectRecord[]>(OBJECTS_KEY) ?? [];
}

function loadRelations(): MockRelation[] {
  return loadJson<MockRelation[]>(RELATIONS_KEY) ?? [];
}

type MockExportJob = {
  id: string;
  workspace: string;
  state: 'QUEUED' | 'RUNNING' | 'READY' | 'FAILED' | 'EXPIRED';
  fail: boolean;
  checksum: string;
  createdAt: string;
  expiresAt: string;
};

function loadExportJobs(): Map<string, MockExportJob> {
  const map = new Map<string, MockExportJob>();
  const entries = loadJson<[string, MockExportJob][]>(EXPORT_JOBS_KEY);
  if (entries) {
    for (const [id, job] of entries) {
      if (job && typeof job.id === 'string') map.set(id, job);
    }
  }
  return map;
}

const imports = loadImports();
const exportJobs = loadExportJobs();
let objects = loadObjects();
let relations = loadRelations();

function persistExportJobs(): void {
  saveJson(EXPORT_JOBS_KEY, [...exportJobs.entries()]);
}

function persistImports(): void {
  saveJson(IMPORTS_KEY, [...imports.entries()]);
}

function persistObjects(): void {
  saveJson(OBJECTS_KEY, objects);
}

function persistRelations(): void {
  saveJson(RELATIONS_KEY, relations);
}

export function resetMockState(): void {
  imports.clear();
  exportJobs.clear();
  objects = [];
  relations = [];
  persistImports();
  persistExportJobs();
  persistObjects();
  persistRelations();
  resetIntegrationMocks();
  resetWorkspaceMocks();
  resetAgentMocks();
  resetConnectorMocks();
  resetReadinessMocks();
  resetPlaybookMocks();
  resetSetupMocks();
}

let objectSequence = 0;

function nextObjectId(): string {
  objectSequence += 1;
  return `obj-${Date.now().toString(36)}-${objectSequence}`;
}

function requestId(): string {
  return crypto.randomUUID();
}

function meta(): { request_id: string } {
  return { request_id: requestId() };
}

function respond(body: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId(), ...extraHeaders },
  });
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function ok(data: unknown) {
  return respond({ data, meta: meta() });
}

function requireWorkspace(request: Request): ReturnType<typeof respond> | null {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400);
  }
  if (workspace === FORBIDDEN_WORKSPACE_ID) {
    return errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403);
  }
  return null;
}

function requireIdempotency(request: Request): ReturnType<typeof respond> | null {
  if (!request.headers.get('Idempotency-Key')) {
    return errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.', 400);
  }
  return null;
}

function importIdFrom(request: Request): string {
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  return segments[2] ?? '';
}

function objectIdFrom(request: Request): string {
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  return segments[2] ?? '';
}

// ------------------------------------------------------- workspace scoping

function requestWorkspace(request: Request): string {
  return request.headers.get('X-Workspace-ID') ?? '';
}

function isBulkWorkspace(request: Request): boolean {
  return requestWorkspace(request) === BULK_WORKSPACE_ID;
}

function storedObjectsFor(workspace: string, typeKey?: string): MockObjectRecord[] {
  return objects.filter(
    (item) => recordWorkspace(item) === workspace && (!typeKey || item.type_key === typeKey),
  );
}

// Seeds carry no workspace field, so recordWorkspace maps them to the default
// mock workspace. Other workspaces see only their own stored records.
function seedObjectsFor(workspace: string, typeKey?: string): MockObjectRecord[] {
  return CRM_SEED_OBJECTS.filter(
    (item) => recordWorkspace(item) === workspace && (!typeKey || item.type_key === typeKey),
  );
}

// Stored records first, then deterministic seeds, then the generated bulk
// contacts for the 10k tenant. A seed copied into storage by a write is
// skipped so it never appears twice. Order is stable so offset cursors are safe.
function objectsForType(workspace: string, typeKey: string, includeBulk: boolean): MockObjectRecord[] {
  const stored = storedObjectsFor(workspace, typeKey);
  const storedIds = new Set(stored.map((item) => item.id));
  const rows = [...stored, ...seedObjectsFor(workspace, typeKey).filter((item) => !storedIds.has(item.id))];
  if (includeBulk && typeKey === 'contact') rows.push(...bulkContactRecords());
  return rows;
}

function allObjectsFor(workspace: string, includeBulk: boolean): MockObjectRecord[] {
  const stored = storedObjectsFor(workspace);
  const storedIds = new Set(stored.map((item) => item.id));
  const rows = [...stored, ...seedObjectsFor(workspace).filter((item) => !storedIds.has(item.id))];
  if (includeBulk) rows.push(...bulkContactRecords());
  return rows;
}

function findObjectRecord(workspace: string, id: string, includeBulk = true): MockObjectRecord | null {
  const stored = objects.find((item) => item.id === id && recordWorkspace(item) === workspace);
  if (stored) return stored;
  const seed = CRM_SEED_OBJECTS.find((item) => item.id === id && recordWorkspace(item) === workspace);
  if (seed) return seed;
  if (includeBulk && isBulkWorkspaceId(workspace)) {
    return bulkContactById(id);
  }
  return null;
}

/** M10: read-only access for the record and integration mock handlers. */
export function mockFindObject(workspace: string, id: string): MockObjectRecord | null {
  return findObjectRecord(workspace, id, false);
}

// M11c: a finished connector sync creates one normal import per table. The
// mock builds them already COMPLETE against the shared fixtures so the run's
// import links resolve to a real import page.
export function mockCreateConnectorImport(
  workspace: string,
  filename: string,
  fixtureKey: string,
): string {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  imports.set(id, {
    id,
    artifactId: crypto.randomUUID(),
    filename,
    sizeBytes: 0,
    sha256: fakeHash('connector'),
    fixtureKey,
    state: 'COMPLETE',
    stageProgress: 1,
    jobRevision: 2,
    mappingRevision: 1,
    mapping: null,
    latestRun: null,
    acknowledgedWarnings: [],
    approval: null,
    pending: null,
    error: null,
    objectsWritten: true,
    workspace,
    createdAt: now,
    updatedAt: now,
  });
  persistImports();
  return id;
}

/** M10: relations touching an object (stored plus seeded), as the relations route returns them. */
export function mockRelationsFor(workspace: string, objectId: string): MockRelation[] {
  const stored = relations.filter(
    (relation) =>
      recordWorkspace(relation) === workspace &&
      (relation.source_id === objectId || relation.target_id === objectId),
  );
  const seeded = CRM_SEED_RELATIONS.filter(
    (relation) => relation.source_id === objectId || relation.target_id === objectId,
  );
  return [...stored, ...seeded];
}

// ------------------------------------------------------------- M11d setup

const SETUP_TERMINAL_STATES = new Set(['COMPLETE', 'NEEDS_REVIEW', 'FAILED', 'CANCELLED', 'CANCEL_REQUESTED']);

/** M11d: import lookup for setup run creation. Returns null outside the workspace. */
export function mockFindImportForSetup(
  workspace: string,
  importId: string,
): { id: string; filename: string; state: string } | null {
  const record = imports.get(importId);
  if (!record || (record.workspace ?? 'mock-workspace') !== workspace) return null;
  return { id: record.id, filename: record.filename, state: record.state };
}

function countImportObjects(workspace: string, importId: string): { records: number; recordsByType: Record<string, number> } {
  const byType: Record<string, number> = {};
  let records = 0;
  for (const item of objects) {
    if (recordWorkspace(item) !== workspace) continue;
    if (item.source_ref?.import_id !== importId) continue;
    records += 1;
    byType[item.type_key] = (byType[item.type_key] ?? 0) + 1;
  }
  return { records, recordsByType: byType };
}

/**
 * M11d: drives an import to the state a finished setup item needs, without
 * walking the wizard steps. COMPLETE imports only get their fixture objects
 * materialized and counted (connector syncs create them that way). Returns
 * null when the import is missing, in another workspace, or already in a
 * state the outcome cannot produce.
 */
export function mockFinishImportForSetup(
  workspace: string,
  importId: string,
  outcome: 'complete' | 'needs_review' | 'failed',
): { records: number; recordsByType: Record<string, number> } | null {
  const record = imports.get(importId);
  if (!record || (record.workspace ?? 'mock-workspace') !== workspace) return null;
  if (record.state === 'COMPLETE') {
    writeObjects(record);
    persistObjects();
    persistImports();
    return countImportObjects(workspace, importId);
  }
  if (SETUP_TERMINAL_STATES.has(record.state)) return null;
  if (outcome === 'complete') {
    record.state = 'COMPLETE';
    record.stageProgress = 1;
    record.error = null;
  } else if (outcome === 'needs_review') {
    record.state = 'NEEDS_REVIEW';
    record.stageProgress = 0.9;
    record.error = null;
  } else {
    record.state = 'FAILED';
    record.stageProgress = 0;
    record.error = { code: 'IMPORT_FAILED', message: 'The import failed while reading the file.' };
  }
  record.pending = null;
  bumpRevision(record);
  if (outcome !== 'failed') writeObjects(record);
  persistImports();
  return countImportObjects(workspace, importId);
}

/** M11d: undo rolls back the records a COMPLETE import created, like POST /v1/imports/{id}/rollback. */
export function mockRollbackImportForSetup(
  workspace: string,
  importId: string,
): { archived: number; kept: number } | null {
  const record = imports.get(importId);
  if (!record || (record.workspace ?? 'mock-workspace') !== workspace) return null;
  if (record.state !== 'COMPLETE') return null;
  const rollbacks = loadJson<Record<string, { import_id: string; archived: number; kept: number; rolled_back_at: string }>>(
    IMPORT_ROLLBACKS_KEY,
  ) ?? {};
  const prior = rollbacks[importId];
  if (prior) return { archived: prior.archived, kept: prior.kept };
  const { kept, archivedIds, archived, keptCount } = applyRollbackToRecords(objects, importId);
  objects = kept;
  if (archivedIds.size > 0) {
    relations = relations.filter(
      (relation) => !archivedIds.has(relation.source_id) && !archivedIds.has(relation.target_id),
    );
  }
  persistObjects();
  persistRelations();
  const rolledBackAt = new Date().toISOString();
  const result = { import_id: importId, archived, kept: keptCount, rolled_back_at: rolledBackAt };
  rollbacks[importId] = result;
  saveJson(IMPORT_ROLLBACKS_KEY, rollbacks);
  record.rolledBackAt = rolledBackAt;
  record.rollbackResult = result;
  touch(record);
  persistImports();
  return { archived, kept: keptCount };
}

/** M11d: undo cancels items still working through the same path as import cancel. */
export function mockCancelImportForSetup(workspace: string, importId: string): boolean {
  const record = imports.get(importId);
  if (!record || (record.workspace ?? 'mock-workspace') !== workspace) return false;
  if (SETUP_TERMINAL_STATES.has(record.state) || record.state === 'APPROVED' || record.state === 'IMPORTING' || record.state === 'RECONCILING') {
    return false;
  }
  record.state = 'CANCELLED';
  record.stageProgress = 0;
  record.pending = null;
  bumpRevision(record);
  persistImports();
  return true;
}

function isBulkWorkspaceId(workspace: string): boolean {
  return workspace === BULK_WORKSPACE_ID;
}

function countContactsMatching(workspace: string, filter: FilterNode | null): number {
  const rows = objectsForType(workspace, 'contact', isBulkWorkspaceId(workspace));
  return rows.filter((item) => !filter || matchesFilter(item.data, filter)).length;
}

function serializeObject(record: MockObjectRecord, workspace: string): Record<string, unknown> {
  const { type_key: _typeKey, workspace: _workspace, ...rest } = record;
  void _typeKey;
  void _workspace;
  const data = { ...(rest.data as Record<string, unknown>) };
  // member_count is derived at read time so it stays correct as contacts
  // change. It is a mock convenience the real API may expose differently.
  if (record.type_key === 'segment' && data.filter_ast && typeof data.filter_ast === 'object') {
    data.member_count = countContactsMatching(workspace, data.filter_ast as FilterNode);
  }
  return { ...rest, data };
}

function serializeRelation(relation: MockRelation): Record<string, unknown> {
  const { workspace: _workspace, ...rest } = relation;
  void _workspace;
  return rest;
}

// ------------------------------------------------------------- filter ast

const FILTER_CMPS = new Set([
  'eq',
  'neq',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_null',
  'not_null',
]);
const FILTER_FIELD_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const FILTER_MAX_CLAUSES = 50;
const FILTER_MAX_DEPTH = 4;

// Returns an error reason or null. Mirrors the crm-endpoints contract rules
// for filter_ast: op and|or, cmp from the FilterClause list, field pattern,
// depth <= 4, <= 50 clauses, is_null and not_null take no value.
function validateFilterAst(node: unknown, depth: number, counter: { count: number }): string | null {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return 'filter_ast must be an object';
  }
  const candidate = node as Record<string, unknown>;
  if (candidate.op !== 'and' && candidate.op !== 'or') {
    return 'filter_ast.op must be "and" or "or"';
  }
  if (depth > FILTER_MAX_DEPTH) {
    return 'filter_ast is nested too deeply';
  }
  if (!Array.isArray(candidate.clauses) || candidate.clauses.length === 0) {
    return 'filter_ast.clauses must be a non-empty array';
  }
  for (const clause of candidate.clauses) {
    counter.count += 1;
    if (counter.count > FILTER_MAX_CLAUSES) {
      return 'filter_ast has too many clauses';
    }
    if (clause && typeof clause === 'object' && !Array.isArray(clause)) {
      const inner = clause as Record<string, unknown>;
      if ((inner.op === 'and' || inner.op === 'or') && Array.isArray(inner.clauses)) {
        const error = validateFilterAst(inner, depth + 1, counter);
        if (error) return error;
        continue;
      }
    }
    if (!clause || typeof clause !== 'object' || Array.isArray(clause)) {
      return 'Each filter clause must be an object';
    }
    const item = clause as Record<string, unknown>;
    if (typeof item.field !== 'string' || !FILTER_FIELD_PATTERN.test(item.field)) {
      return 'filter clause field must match [a-z_][a-z0-9_]{0,62}';
    }
    if (typeof item.cmp !== 'string' || !FILTER_CMPS.has(item.cmp)) {
      return 'filter clause cmp is not supported';
    }
    if (item.cmp === 'is_null' || item.cmp === 'not_null') {
      if ('value' in item) return 'is_null and not_null take no value';
    } else if (!('value' in item)) {
      return 'filter clause needs a value';
    }
  }
  return null;
}

function filterAstError(node: unknown): string | null {
  return validateFilterAst(node, 1, { count: 0 });
}

function filterError(reason: string) {
  return respond(
    {
      error: {
        code: 'VALIDATION_ERROR',
        message: reason,
        request_id: requestId(),
        details: [{ path: 'filter_ast', reason }],
      },
    },
    422,
  );
}

function findImport(id: string): MockImport | undefined {
  return imports.get(id);
}

function fixtureFor(record: MockImport): MockFixture | undefined {
  return fixtureByKey(record.fixtureKey);
}

function touch(record: MockImport): void {
  record.updatedAt = new Date().toISOString();
}

function bumpRevision(record: MockImport): void {
  record.jobRevision += 1;
  touch(record);
}

async function sha256HexText(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fakeHash(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, '')}${crypto.randomUUID().replace(/-/g, '')}`.slice(0, 64);
}

// The mock has no worker process. Each GET of the import status advances the
// simulated worker by one deterministic step, which keeps refresh-safe state
// transitions visible to polling clients.
function advanceWorker(record: MockImport): void {
  const pending = record.pending;
  if (!pending) return;
  if (pending.kind === 'profile') {
    const fixture = fixtureFor(record);
    if (fixture?.profileError || record.fixtureKey === 'unparseable-json') {
      record.state = 'FAILED';
      record.stageProgress = 0;
      record.error = {
        code: fixture?.profileError?.code ?? 'INVALID_JSON',
        message: fixture?.profileError?.message ?? 'The file could not be read.',
      };
    } else {
      record.state = 'MAPPING_PROPOSED';
      record.stageProgress = 0.4;
    }
    record.pending = null;
    bumpRevision(record);
    return;
  }
  if (pending.kind === 'validate') {
    pending.step += 1;
    if (pending.step === 1) {
      record.latestRun = pending.run;
      record.state = 'VALIDATED';
      record.stageProgress = 0.72;
      bumpRevision(record);
      if (pending.run.status === 'FAILED') {
        record.pending = null;
      }
      return;
    }
    record.state = 'AWAITING_APPROVAL';
    record.stageProgress = 0.85;
    record.pending = null;
    bumpRevision(record);
    return;
  }
  if (pending.kind === 'execute') {
    pending.step += 1;
    const steps = [0.2, 0.45, 0.68, 0.88];
    if (pending.step <= steps.length) {
      record.state = 'IMPORTING';
      record.stageProgress = steps[pending.step - 1] ?? 0.5;
      bumpRevision(record);
      return;
    }
    if (pending.step === steps.length + 1) {
      record.state = 'RECONCILING';
      record.stageProgress = 0.95;
      bumpRevision(record);
      return;
    }
    record.state = 'COMPLETE';
    record.stageProgress = 1;
    record.pending = null;
    bumpRevision(record);
    writeObjects(record);
    return;
  }
  if (pending.kind === 'cancel') {
    record.state = 'CANCELLED';
    record.stageProgress = 0;
    record.pending = null;
    bumpRevision(record);
  }
}

function typeKeyForSeed(seed: ObjectSeed): keyof typeof OBJECT_TYPE_IDS {
  return seed.type_key;
}

function tableKeyForType(typeKey: string): string {
  return typeKey === 'company' ? 'companies' : typeKey === 'deal' ? 'deals' : 'contacts';
}

function writeObjects(record: MockImport): void {
  if (record.objectsWritten) return;
  record.objectsWritten = true;
  const fixture = fixtureFor(record);
  const seeds = fixture?.objects ?? [];
  const perTypeCount = new Map<string, number>();
  const workspace = record.workspace ?? 'mock-workspace';
  for (const seed of seeds) {
    const typeKey = typeKeyForSeed(seed);
    const typeId = OBJECT_TYPE_IDS[typeKey];
    const rowNumber = (perTypeCount.get(typeKey) ?? 0) + 1;
    perTypeCount.set(typeKey, rowNumber);
    const now = new Date().toISOString();
    objects.push({
      id: nextObjectId(),
      type_id: typeId,
      type_key: typeKey,
      data: { ...seed.data },
      version: 1,
      workspace,
      source_ref: {
        import_id: record.id,
        artifact_sha256: record.sha256,
        table_key: tableKeyForType(typeKey),
        row_number: rowNumber,
        source_row_key: fakeHash('row'),
        mapping_revision_id: record.mapping?.revision ?? 0,
      },
      created_at: now,
      updated_at: now,
    });
  }
  writeRelations(workspace);
  persistObjects();
  persistRelations();
}

// contact_company relations mirror relation type contact_company in
// tests/fixtures/object-types.v1.json: contact is the source, company the
// target. Links resolve through the company external id stored on the contact.
function writeRelations(workspace: string): void {
  const companyByExternalId = new Map<string, MockObjectRecord>();
  for (const record of objects) {
    if (recordWorkspace(record) !== workspace) continue;
    if (record.type_key === 'company' && typeof record.data.external_id === 'string') {
      companyByExternalId.set(record.data.external_id, record);
    }
  }
  const linked = new Set(relations.map((relation) => `${relation.source_id}:${relation.target_id}`));
  for (const record of objects) {
    if (recordWorkspace(record) !== workspace) continue;
    if (record.type_key !== 'contact') continue;
    const ref = record.data.company_external_id ?? record.data.company_id;
    if (typeof ref !== 'string' || !ref) continue;
    const company = companyByExternalId.get(ref);
    if (!company) continue;
    const key = `${record.id}:${company.id}`;
    if (linked.has(key)) continue;
    linked.add(key);
    relations.push({
      id: crypto.randomUUID(),
      relation_type_id: RELATION_TYPE_IDS.contact_company,
      source_id: record.id,
      target_id: company.id,
      created_at: new Date().toISOString(),
      workspace,
    });
  }
}

function stageProgressFor(record: MockImport): number {
  if (record.pending || record.state === 'IMPORTING' || record.state === 'RECONCILING') {
    return record.stageProgress;
  }
  switch (record.state) {
    case 'UPLOADING':
      return 0.05;
    case 'UPLOADED':
      return 0.15;
    case 'MAPPING_PROPOSED':
      return 0.4;
    case 'REVIEW_REQUIRED':
      return 0.55;
    case 'VALIDATING':
      return 0.65;
    case 'VALIDATED':
      return 0.75;
    case 'AWAITING_APPROVAL':
      return 0.82;
    case 'APPROVED':
      return 0.88;
    case 'COMPLETE':
      return 1;
    default:
      return record.stageProgress;
  }
}

function statusData(record: MockImport) {
  const fixture = fixtureFor(record);
  const recon = fixture?.reconciliation;
  const run = record.latestRun;
  const finished = record.state === 'COMPLETE' || record.state === 'NEEDS_REVIEW' || record.state === 'RECONCILING';
  const counts: Record<string, number> = finished
    ? {
        parsed: recon?.parsed ?? 0,
        imported: recon?.imported ?? 0,
        quarantined: recon?.quarantined ?? 0,
        explicitly_skipped: recon?.explicitly_skipped ?? 0,
        relations_created: recon?.relations_created ?? 0,
        unresolved_relations: recon?.unresolved_relations ?? 0,
        undisposed: 0,
      }
    : run
      ? {
          parsed: run.parsed,
          imported: 0,
          quarantined: run.quarantined + run.skipped,
          explicitly_skipped: run.skipped,
          relations_created: 0,
          unresolved_relations: run.unresolved_relations,
          undisposed: Math.max(0, run.parsed - run.quarantined - run.skipped),
        }
      : {
          parsed: 0,
          imported: 0,
          quarantined: 0,
          explicitly_skipped: 0,
          relations_created: 0,
          unresolved_relations: 0,
          undisposed: 0,
        };
  const warnings = run ? run.warnings : (fixture?.profile.warnings ?? []);
  const errors =
    record.state === 'FAILED' && record.error
      ? [{ code: record.error.code, message: record.error.message }]
      : run && run.errors.length > 0
        ? (run.errors as unknown as Record<string, never>[])
        : undefined;
  return {
    id: record.id,
    state: record.state,
    job_revision: record.jobRevision,
    current_mapping_revision: record.mappingRevision,
    artifact_id: record.artifactId,
    stage_progress: stageProgressFor(record),
    counts,
    ...(errors ? { errors } : {}),
    ...(record.mapping
      ? {
          current_mapping: {
            revision: record.mapping.revision,
            mapping_ir: record.mapping.ir,
            mapping_hash: record.mapping.ir_sha256,
          },
        }
      : {}),
    filename: record.filename,
    warnings,
    prior_import_id: null,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
  };
}

function resolveFixtureKey(filename: string): string {
  const known = fixtureByFilename(filename);
  if (known) return known.key;
  const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
  if (ext === '.json') return 'unparseable-json';
  return 'generic-csv';
}

function validationRunFor(record: MockImport, acknowledge: string[]): Validation {
  const fixture = fixtureFor(record);
  const base = fixture?.validation;
  const needsEncodingAck = (fixture?.profile.warnings ?? []).includes('ENCODING_NOT_UTF8');
  const acked = acknowledge.includes('ENCODING_NOT_UTF8');
  const runNumber = (record.latestRunRunCount ?? 0) + 1;
  record.latestRunRunCount = runNumber;
  if (needsEncodingAck && !acked) {
    return {
      id: crypto.randomUUID(),
      validation_hash: fakeHash('val'),
      status: 'FAILED',
      parsed: base?.parsed ?? 0,
      valid: base?.valid ?? 0,
      quarantined: base?.quarantined ?? 0,
      skipped: base?.skipped ?? 0,
      unresolved_relations: base?.unresolved_relations ?? 0,
      warnings: fixture?.profile.warnings ?? [],
      warning_counts: {},
      errors: [
        {
          table_key: '',
          row_number: 0,
          error_code: 'ENCODING_NOT_UTF8',
          remediation: 'This file is not UTF-8 encoded. Confirm the encoding and check again.',
        } as unknown as Record<string, never>,
      ],
      unmapped_columns: base?.unmapped_columns ?? [],
    };
  }
  if (!base) {
    return {
      id: crypto.randomUUID(),
      validation_hash: fakeHash('val'),
      status: 'VALID',
      parsed: 0,
      valid: 0,
      quarantined: 0,
      skipped: 0,
      unresolved_relations: 0,
      warnings: [],
      errors: [],
    };
  }
  return {
    ...base,
    id: crypto.randomUUID(),
    validation_hash: fakeHash('val'),
  };
}

function parseJsonBody(request: Request): Promise<Record<string, unknown>> {
  return request.json().then((value) => (value && typeof value === 'object' ? (value as Record<string, unknown>) : {}));
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// ------------------------------------------------------------- crm helpers

const STAGE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

function validatePipelineStages(stages: unknown[] | null): string | null {
  if (!stages || stages.length < 1 || stages.length > 30) {
    return 'stages must contain 1 to 30 entries.';
  }
  const keys = new Set<string>();
  const positions = new Set<number>();
  for (const stage of stages) {
    if (!stage || typeof stage !== 'object' || Array.isArray(stage)) {
      return 'Each stage must be an object.';
    }
    const item = stage as Record<string, unknown>;
    const key = asString(item.key);
    const name = asString(item.name);
    const position = typeof item.position === 'number' ? item.position : Number.NaN;
    if (!STAGE_KEY_PATTERN.test(key)) {
      return 'stage key must match ^[a-z][a-z0-9_]{0,63}$.';
    }
    if (!name || name.length > 128) {
      return 'stage name must be 1 to 128 characters.';
    }
    if (!Number.isInteger(position)) {
      return 'stage position must be an integer.';
    }
    if (keys.has(key) || positions.has(position)) {
      return 'stage keys and positions must be unique.';
    }
    keys.add(key);
    positions.add(position);
  }
  return null;
}

function pipelineStages(pipeline: MockObjectRecord): { key: string; name: string; position: number }[] {
  const stages = pipeline.data.stages;
  return Array.isArray(stages)
    ? (stages as { key: string; name: string; position: number }[]).slice().sort((a, b) => a.position - b.position)
    : [];
}

// The selected pipeline is the tenant's oldest pipeline, matching the
// crm-endpoints contract.
function oldestPipeline(workspace: string): MockObjectRecord | null {
  const stored = storedObjectsFor(workspace, 'pipeline');
  const storedIds = new Set(stored.map((item) => item.id));
  const pipelines = [
    ...stored,
    ...seedObjectsFor(workspace, 'pipeline').filter((item) => !storedIds.has(item.id)),
  ].sort((a, b) =>
    a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at.localeCompare(b.created_at),
  );
  return pipelines[0] ?? null;
}

function pipelineResponse(record: MockObjectRecord): Record<string, unknown> {
  const data = record.data as { name?: string; stages?: unknown };
  return {
    id: record.id,
    name: data.name ?? '',
    stages: pipelineStages(record),
  };
}

function dealStageKey(record: MockObjectRecord): string | null {
  const stage = record.data.stage;
  return typeof stage === 'string' && stage ? stage : null;
}

// Seeds are shared immutable fixtures. Before mutating one, copy it into the
// stored array so writes stay workspace scoped and session storage safe.
function ensureStored(workspace: string, record: MockObjectRecord): MockObjectRecord {
  const existing = objects.find((item) => item.id === record.id);
  if (existing) return existing;
  const copy: MockObjectRecord = { ...record, data: { ...record.data }, workspace };
  objects.push(copy);
  return copy;
}

function segmentResponse(record: MockObjectRecord, workspace: string): Record<string, unknown> {
  const data = record.data as { name?: string; filter_ast?: unknown };
  const filter = data.filter_ast && typeof data.filter_ast === 'object' ? (data.filter_ast as FilterNode) : null;
  return {
    id: record.id,
    name: data.name ?? '',
    filter_ast: data.filter_ast && typeof data.filter_ast === 'object' ? data.filter_ast : {},
    member_count: countContactsMatching(workspace, filter),
  };
}

function viewResponse(record: MockObjectRecord): Record<string, unknown> {
  const data = record.data as Record<string, unknown>;
  return {
    id: record.id,
    type: data.type ?? 'contact',
    filter_ast:
      data.filter_ast && typeof data.filter_ast === 'object' ? data.filter_ast : {},
    sort: Array.isArray(data.sort) ? data.sort : [],
    columns: Array.isArray(data.columns) ? data.columns : [],
  };
}

const METRIC_KEYS = [
  'contacts_total',
  'companies_total',
  'leads_open_count',
  'deals_open_count',
  'deals_open_value_minor',
  'deals_won_count',
  'deals_won_value_minor',
  'campaigns_active_count',
];

const METRIC_DEFINITIONS: Record<string, string> = {
  contacts_total: 'Counts every contact record in this workspace.',
  companies_total: 'Counts every company record in this workspace.',
  leads_open_count: 'Counts lead records whose status is not won, lost or closed.',
  deals_open_count: 'Counts deal records whose stage is not won or lost.',
  deals_open_value_minor: 'Adds up the value of open deals. Shows no total when the deals use different currencies.',
  deals_won_count: 'Counts deal records whose stage is won.',
  deals_won_value_minor: 'Adds up the value of won deals. Shows no total when the deals use different currencies.',
  campaigns_active_count: 'Counts campaign records whose status is active.',
};

const METRIC_UNITS: Record<string, 'count' | 'minor_currency'> = {
  contacts_total: 'count',
  companies_total: 'count',
  leads_open_count: 'count',
  deals_open_count: 'count',
  deals_open_value_minor: 'minor_currency',
  deals_won_count: 'count',
  deals_won_value_minor: 'minor_currency',
  campaigns_active_count: 'count',
};

const DAY_MS = 86_400_000;

function tzDateParts(timeZone: string, utcMs: number): { y: number; m: number; d: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { y: get('year'), m: get('month'), d: get('day') };
}

function tzOffsetMs(timeZone: string, utcMs: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  let hour = get('hour');
  if (hour === 24) hour = 0;
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), hour, get('minute'), get('second'));
  return asUtc - utcMs;
}

// Returns the UTC instant of local midnight `days - 1` days before today in
// the given timezone, so a 7d window covers seven calendar days including
// today. 'all' returns null (no lower bound).
function metricWindowStart(window: string, timeZone: string, now: Date): number | null {
  if (window === 'all') return null;
  const days = window === '7d' ? 7 : 30;
  const target = new Date(now.getTime() - (days - 1) * DAY_MS);
  const { y, m, d } = tzDateParts(timeZone, target.getTime());
  let utc = Date.UTC(y, m - 1, d);
  for (let i = 0; i < 3; i += 1) {
    utc = Date.UTC(y, m - 1, d) - tzOffsetMs(timeZone, utc);
  }
  return utc;
}

function isTerminalStage(stage: string | null): boolean {
  return stage === 'won' || stage === 'lost';
}

function metricNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function computeMetric(
  key: string,
  rows: MockObjectRecord[],
  window: string,
  timezone: string,
): Record<string, unknown> {
  const freshnessAt = new Date().toISOString();
  const base = {
    key,
    window,
    timezone,
    freshness_at: freshnessAt,
    unit: METRIC_UNITS[key] ?? 'count',
  };
  const definition = METRIC_DEFINITIONS[key] ?? '';
  const ofType = (typeKey: string) => rows.filter((item) => item.type_key === typeKey);
  const coverageFor = (counted: MockObjectRecord[], field: string | null): number => {
    if (!field || counted.length === 0) return 1;
    const withField = counted.filter((item) => item.data[field] !== null && item.data[field] !== undefined).length;
    return withField / counted.length;
  };

  switch (key) {
    case 'contacts_total': {
      const counted = ofType('contact');
      return { ...base, value: counted.length, definition, source_coverage: 1 };
    }
    case 'companies_total': {
      const counted = ofType('company');
      return { ...base, value: counted.length, definition, source_coverage: 1 };
    }
    case 'leads_open_count': {
      const open = ofType('lead').filter((item) => {
        const status = item.data.status;
        return status !== 'won' && status !== 'lost' && status !== 'closed';
      });
      return {
        ...base,
        value: open.length,
        definition,
        source_coverage: coverageFor(open, 'status'),
      };
    }
    case 'deals_open_count':
    case 'deals_open_value_minor': {
      const open = ofType('deal').filter((item) => !isTerminalStage(dealStageKey(item)));
      if (key === 'deals_open_count') {
        return {
          ...base,
          value: open.length,
          definition,
          source_coverage: coverageFor(open, 'stage'),
        };
      }
      const withAmount = open.filter((item) => metricNumber(item.data.amount_minor) !== null);
      const currencies = new Set(withAmount.map((item) => String(item.data.currency ?? '')));
      const mixed = currencies.size > 1 || (withAmount.length > 0 && currencies.has(''));
      const sum = mixed ? null : withAmount.reduce((acc, item) => acc + (metricNumber(item.data.amount_minor) ?? 0), 0);
      const singleCurrency = mixed ? null : [...currencies][0] || null;
      const valueDefinition = mixed
        ? `${definition} Counted deals use mixed currencies, so no single total is shown.`
        : singleCurrency
          ? `${definition} Totals are in ${singleCurrency}.`
          : definition;
      return {
        ...base,
        value: sum,
        definition: valueDefinition,
        source_coverage: coverageFor(open, 'amount_minor'),
      };
    }
    case 'deals_won_count':
    case 'deals_won_value_minor': {
      const won = ofType('deal').filter((item) => dealStageKey(item) === 'won');
      if (key === 'deals_won_count') {
        return {
          ...base,
          value: won.length,
          definition,
          source_coverage: coverageFor(won, 'stage'),
        };
      }
      const withAmount = won.filter((item) => metricNumber(item.data.amount_minor) !== null);
      const currencies = new Set(withAmount.map((item) => String(item.data.currency ?? '')));
      const mixed = currencies.size > 1 || (withAmount.length > 0 && currencies.has(''));
      const sum = mixed ? null : withAmount.reduce((acc, item) => acc + (metricNumber(item.data.amount_minor) ?? 0), 0);
      const singleCurrency = mixed ? null : [...currencies][0] || null;
      const valueDefinition = mixed
        ? `${definition} Counted deals use mixed currencies, so no single total is shown.`
        : singleCurrency
          ? `${definition} Totals are in ${singleCurrency}.`
          : definition;
      return {
        ...base,
        value: sum,
        definition: valueDefinition,
        source_coverage: coverageFor(won, 'amount_minor'),
      };
    }
    case 'campaigns_active_count': {
      const active = ofType('campaign').filter((item) => item.data.status === 'active');
      return {
        ...base,
        value: active.length,
        definition,
        source_coverage: coverageFor(active, 'status'),
      };
    }
    default:
      return { ...base, value: null, definition, source_coverage: 0 };
  }
}

// ------------------------------------------------------------- assistant

const ASSISTANT_MAX_CITATIONS = 3;
const ASSISTANT_QUESTION_TYPES = new Set([
  'contact',
  'company',
  'deal',
  'lead',
  'campaign',
  'segment',
  'activity',
]);
const ASSISTANT_STOPWORDS = new Set([
  'the',
  'and',
  'for',
  'are',
  'who',
  'what',
  'which',
  'when',
  'where',
  'how',
  'does',
  'did',
  'you',
  'your',
  'can',
  'could',
  'should',
  'would',
  'about',
  'with',
  'from',
  'that',
  'this',
  'there',
  'their',
  'they',
  'them',
  'then',
  'than',
  'into',
  'over',
  'any',
  'all',
  'our',
  'out',
  'its',
  'his',
  'her',
  'she',
  'him',
  'not',
  'but',
  'have',
  'has',
  'had',
  'was',
  'were',
  'will',
  'shall',
  'may',
  'might',
  'must',
  'tell',
  'show',
  'give',
  'list',
]);

function assistantQuestionWords(question: string): string[] {
  const words = question.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  return [...new Set(words)]
    .filter((word) => word.length >= 3 && !ASSISTANT_STOPWORDS.has(word))
    .slice(0, 8);
}

function singularWord(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('s')) return word.slice(0, -1);
  return word;
}

function assistantScore(record: MockObjectRecord, words: string[]): number {
  let score = 0;
  if (words.some((word) => singularWord(word) === singularWord(record.type_key))) score += 3;
  const text = JSON.stringify(record.data).toLowerCase();
  for (const word of words) {
    if (text.includes(word)) score += 1;
  }
  return score;
}

function assistantValueText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function assistantFields(record: MockObjectRecord, words: string[]): string[] {
  const data = record.data as Record<string, unknown>;
  const matched = Object.keys(data).filter((key) => {
    const text = JSON.stringify(data[key] ?? '').toLowerCase();
    return words.some((word) => text.includes(word));
  });
  if (matched.length > 0) return matched.slice(0, 6);
  return Object.keys(data).slice(0, 3);
}

function assistantSnippet(record: MockObjectRecord): string {
  const data = record.data as Record<string, unknown>;
  const preferred = ['name', 'title', 'domain', 'email', 'stage', 'status', 'industry', 'channel'];
  const keys = preferred.filter((key) => key in data);
  const extras = Object.keys(data)
    .filter((key) => !keys.includes(key))
    .slice(0, 3);
  const parts = [...keys, ...extras]
    .slice(0, 6)
    .map((key) => `${key}=${assistantValueText(data[key])}`);
  return `[${record.id}] ${record.type_key} ${parts.join('; ')}`.slice(0, 300);
}

function assistantAbstain(reason: string, answer: string) {
  return {
    answer,
    abstained: true,
    abstain_reason: reason,
    citations: [] as Record<string, never>[],
    queried_at: new Date().toISOString(),
  };
}

const NO_EVIDENCE_ANSWER = 'I could not find an answer in the records you can see.';

// ------------------------------------------------------------ export jobs

function exportJobResponse(job: MockExportJob) {
  const terminal = job.state === 'READY' || job.state === 'EXPIRED';
  return {
    id: job.id,
    state: job.state,
    download_url: job.state === 'READY' ? `/v1/exports/${job.id}/download` : null,
    checksum_sha256: terminal ? job.checksum : null,
    expires_at: terminal ? job.expiresAt : null,
  };
}

// ------------------------------------------------------------------ audit

const AUDIT_TEMPLATES: { capability: string; target_type: string; outcome: string }[] = [
  { capability: 'object:create', target_type: 'contact', outcome: 'success' },
  { capability: 'object:update', target_type: 'deal', outcome: 'success' },
  { capability: 'object:create', target_type: 'company', outcome: 'success' },
  { capability: 'object:archive', target_type: 'contact', outcome: 'success' },
  { capability: 'relation:create', target_type: 'relation', outcome: 'success' },
  { capability: 'import:create', target_type: 'import', outcome: 'success' },
  { capability: 'import:execute', target_type: 'import', outcome: 'success' },
  { capability: 'import:approve', target_type: 'import', outcome: 'success' },
  { capability: 'schema:write', target_type: 'object_type', outcome: 'success' },
  { capability: 'audit:read', target_type: 'audit', outcome: 'success' },
  { capability: 'agent:plan', target_type: 'assistant', outcome: 'success' },
  { capability: 'agent:execute', target_type: 'assistant', outcome: 'success' },
  { capability: 'object:update', target_type: 'deal', outcome: 'denied' },
];

const AUDIT_ACTORS = [
  '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a01',
  '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a02',
  '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a03',
];

function buildAuditEvents() {
  const base = Date.parse('2026-11-01T12:00:00.000Z');
  const events: Record<string, unknown>[] = [];
  for (let index = 0; index < 60; index += 1) {
    const template = AUDIT_TEMPLATES[index % AUDIT_TEMPLATES.length]!;
    const hasTarget = index % 7 !== 3;
    events.push({
      id: `6a1b2c3d-0000-4000-8000-${String(index).padStart(12, '0')}`,
      actor_id: AUDIT_ACTORS[index % AUDIT_ACTORS.length] ?? null,
      capability: template.capability,
      target_type: template.target_type,
      target_id: hasTarget
        ? `7b2c3d4e-0000-4000-8000-${String(index).padStart(12, '0')}`
        : null,
      request_id: `req-${String(index).padStart(6, '0')}`,
      outcome: template.outcome,
      created_at: new Date(base - index * 3_600_000).toISOString(),
    });
  }
  return events;
}

const AUDIT_EVENTS = buildAuditEvents();

export const handlers: RequestHandler[] = [
  // Other lanes' mock handlers (rollback, restore) write objects and relations to session
  // storage. Re-read it before record reads so the live arrays never go stale in a session.
  // Returning nothing lets the real handler below answer.
  http.all(/\/v1\/(objects|relations|crm)(\/|$)/, () => {
    objects = loadObjects();
    relations = loadRelations();
    return undefined;
  }),
  // ---------------------------------------------------------- object types
  http.get(/\/v1\/object-types$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const data = OBJECT_TYPE_KEYS.map((key) => ({
      id: OBJECT_TYPE_IDS[key],
      key,
      version: 1,
      schema_json: {},
      status: 'published',
    }));
    return ok(data);
  }),

  // ------------------------------------------------------------ relations
  http.post(/\/v1\/relations$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const relationTypeId = asString(body.relation_type_id);
    const sourceId = asString(body.source_id);
    const targetId = asString(body.target_id);
    const workspace = requestWorkspace(request);
    const knownRelationType = Object.values(RELATION_TYPE_IDS).includes(
      relationTypeId as (typeof RELATION_TYPE_IDS)[keyof typeof RELATION_TYPE_IDS],
    );
    if (!knownRelationType || !sourceId || !targetId) {
      return errorBody('VALIDATION_ERROR', 'relation_type_id, source_id and target_id are required.', 422);
    }
    if (!findObjectRecord(workspace, sourceId) || !findObjectRecord(workspace, targetId)) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    const relation: MockRelation = {
      id: crypto.randomUUID(),
      relation_type_id: relationTypeId,
      source_id: sourceId,
      target_id: targetId,
      created_at: new Date().toISOString(),
      workspace,
    };
    relations.push(relation);
    persistRelations();
    return ok(serializeRelation(relation));
  }),

  http.get(/\/v1\/objects\/[^/]+\/relations$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const objectId = objectIdFrom(request);
    if (!findObjectRecord(workspace, objectId)) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    const stored = relations.filter(
      (relation) =>
        recordWorkspace(relation) === workspace &&
        (relation.source_id === objectId || relation.target_id === objectId),
    );
    const seeded = CRM_SEED_RELATIONS.filter(
      (relation) => relation.source_id === objectId || relation.target_id === objectId,
    );
    const data = [...stored, ...seeded].map(serializeRelation);
    return ok(data);
  }),

  http.get(/\/v1\/objects\/[^/]+$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const record = findObjectRecord(workspace, objectIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    return ok(serializeObject(record, workspace));
  }),

  http.get(/\/v1\/objects$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const url = new URL(request.url);
    const typeId = url.searchParams.get('type_id');
    const cursor = url.searchParams.get('cursor');
    const limitParam = Number(url.searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0
      ? Math.min(limitParam, OBJECTS_PAGE_MAX)
      : OBJECTS_PAGE_DEFAULT;
    const filterParam = url.searchParams.get('filter');
    let filter: FilterNode | null = null;
    if (filterParam) {
      try {
        filter = JSON.parse(filterParam) as FilterNode;
      } catch {
        return errorBody('VALIDATION_ERROR', 'filter must be a JSON encoded filter.', 422);
      }
    }
    const includeBulk = isBulkWorkspace(request);
    let rows: MockObjectRecord[];
    if (typeId) {
      const wanted = OBJECT_TYPE_KEYS.find((key) => OBJECT_TYPE_IDS[key] === typeId);
      rows = wanted ? objectsForType(workspace, wanted, includeBulk) : [];
    } else {
      rows = allObjectsFor(workspace, includeBulk);
    }
    if (filter) {
      rows = rows.filter((item) => matchesFilter(item.data, filter));
    }
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const page = rows.slice(offset, offset + limit);
    const nextOffset = offset + limit;
    const nextCursor = nextOffset < rows.length ? String(nextOffset) : null;
    const data = page.map((record) => serializeObject(record, workspace));
    return respond({ data, meta: { ...meta(), next_cursor: nextCursor } });
  }),

  http.post(/\/v1\/objects$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const typeId = asString(body.type_id);
    const typeKey = OBJECT_TYPE_KEYS.find((key) => OBJECT_TYPE_IDS[key] === typeId);
    if (!typeKey || !body.data || typeof body.data !== 'object') {
      return errorBody('VALIDATION_ERROR', 'type_id and data are required.', 422);
    }
    // M11a: archived custom fields refuse new writes.
    const createData = body.data as Record<string, unknown>;
    const archivedWrite = Object.keys(createData).some(
      (key) =>
        key.startsWith('cf_') &&
        exportMockCustomFields(requestWorkspace(request), typeKey).some(
          (field) => field.property === key && field.archived,
        ),
    );
    if (archivedWrite) {
      return errorBody('VALIDATION_ERROR', 'This field is archived.', 400);
    }
    const now = new Date().toISOString();
    const record: MockObjectRecord = {
      id: nextObjectId(),
      type_id: typeId,
      type_key: typeKey,
      data: body.data as Record<string, unknown>,
      version: 1,
      source_ref: null,
      created_at: now,
      updated_at: now,
      workspace: requestWorkspace(request),
    };
    objects.push(record);
    persistObjects();
    return ok(serializeObject(record, record.workspace ?? ''));
  }),

  // ------------------------------------------------------------- crm routes
  http.post(/\/v1\/crm\/pipelines$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const name = asString(body.name);
    const stages = Array.isArray(body.stages) ? body.stages : null;
    const stageError = validatePipelineStages(stages);
    if (!name || name.length > 128 || stageError) {
      return respond(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: !name || name.length > 128 ? 'name must be 1 to 128 characters.' : stageError!,
            request_id: requestId(),
            details: [{ path: !name || name.length > 128 ? 'name' : 'stages', reason: 'invalid pipeline definition' }],
          },
        },
        422,
      );
    }
    const now = new Date().toISOString();
    const record: MockObjectRecord = {
      id: crypto.randomUUID(),
      type_id: OBJECT_TYPE_IDS.pipeline,
      type_key: 'pipeline',
      data: {
        name,
        stages: [...(stages as { key: string; name: string; position: number }[])].sort(
          (a, b) => a.position - b.position,
        ),
      },
      version: 1,
      source_ref: null,
      created_at: now,
      updated_at: now,
      workspace: requestWorkspace(request),
    };
    objects.push(record);
    persistObjects();
    return ok(pipelineResponse(record));
  }),

  http.post(/\/v1\/crm\/deals\/[^/]+\/transition$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const workspace = requestWorkspace(request);
    const dealId = new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
    const record = findObjectRecord(workspace, dealId);
    if (!record) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    if (record.type_key !== 'deal') {
      return errorBody('VALIDATION_ERROR', 'Only deal records can change stage.', 422);
    }
    const body = await parseJsonBody(request);
    const toStage = asString(body.to_stage);
    const expectedVersion = asNumber(body.expected_version);
    const pipeline = oldestPipeline(workspace);
    if (!pipeline) {
      return errorBody('VALIDATION_ERROR', 'Create a pipeline first', 422);
    }
    const stages = pipelineStages(pipeline);
    if (!stages.some((stage) => stage.key === toStage)) {
      return respond(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: `Unknown stage "${toStage}" for this pipeline.`,
            request_id: requestId(),
            details: [{ path: 'to_stage', reason: 'Unknown stage for this pipeline.' }],
          },
        },
        422,
      );
    }
    if (expectedVersion !== record.version) {
      return respond(
        {
          error: {
            code: 'VERSION_CONFLICT',
            message: 'Someone else changed this deal.',
            request_id: requestId(),
            details: [
              {
                path: 'expected_version',
                reason: 'The deal version is stale.',
                current: serializeObject(record, workspace),
              },
            ],
          },
        },
        409,
      );
    }
    const currentStage = dealStageKey(record);
    if (currentStage === toStage) {
      return ok(serializeObject(record, workspace));
    }
    const stored = ensureStored(workspace, record);
    stored.data = { ...stored.data, stage: toStage };
    stored.version += 1;
    stored.updated_at = new Date().toISOString();
    persistObjects();
    return ok(serializeObject(stored, workspace));
  }),

  http.post(/\/v1\/crm\/segments$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const name = asString(body.name);
    if (!name || name.length > 128) {
      return respond(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'name must be 1 to 128 characters.',
            request_id: requestId(),
            details: [{ path: 'name', reason: 'name is required' }],
          },
        },
        422,
      );
    }
    const astError = filterAstError(body.filter_ast);
    if (astError) return filterError(astError);
    const workspace = requestWorkspace(request);
    const filterAst = body.filter_ast as FilterNode;
    const record: MockObjectRecord = {
      id: crypto.randomUUID(),
      type_id: OBJECT_TYPE_IDS.segment,
      type_key: 'segment',
      data: { name, filter_ast: filterAst, target_type: 'contact' },
      version: 1,
      source_ref: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      workspace,
    };
    objects.push(record);
    persistObjects();
    return ok(segmentResponse(record, workspace));
  }),

  http.get(/\/v1\/crm\/segments\/[^/]+\/members$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const segmentId = new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
    const segment = findObjectRecord(workspace, segmentId, false);
    if (!segment || segment.type_key !== 'segment') {
      return errorBody('NOT_FOUND', 'Segment not found.', 404);
    }
    const filterAst = segment.data.filter_ast;
    const filter = filterAst && typeof filterAst === 'object' ? (filterAst as FilterNode) : null;
    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor');
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const pageSize = 50;
    const rows = objectsForType(workspace, 'contact', isBulkWorkspaceId(workspace))
      .filter((item) => !filter || matchesFilter(item.data, filter))
      .sort((a, b) =>
        a.created_at === b.created_at ? a.id.localeCompare(b.id) : a.created_at.localeCompare(b.created_at),
      );
    const page = rows.slice(offset, offset + pageSize);
    const nextOffset = offset + pageSize;
    const nextCursor = nextOffset < rows.length ? String(nextOffset) : null;
    const data = page.map((record) => serializeObject(record, workspace));
    return respond({ data, meta: { ...meta(), next_cursor: nextCursor, member_count: rows.length } });
  }),

  http.get(/\/v1\/crm\/views$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const workspace = requestWorkspace(request);
    const url = new URL(request.url);
    const type = url.searchParams.get('type');
    const rows = storedObjectsFor(workspace, 'view')
      .filter((item) => !type || item.data.type === type)
      .sort((a, b) =>
        a.created_at === b.created_at ? b.id.localeCompare(a.id) : b.created_at.localeCompare(a.created_at),
      )
      .map((item) => viewResponse(item));
    return ok(rows);
  }),

  http.post(/\/v1\/crm\/views$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const type = asString(body.type);
    if (!OBJECT_TYPE_KEYS.includes(type as keyof typeof OBJECT_TYPE_IDS)) {
      return respond(
        {
          error: {
            code: 'VALIDATION_ERROR',
            message: 'type must be a known object type key.',
            request_id: requestId(),
            details: [{ path: 'type', reason: 'unknown object type' }],
          },
        },
        422,
      );
    }
    const astError = filterAstError(body.filter_ast);
    if (astError) return filterError(astError);
    if (!Array.isArray(body.sort) || !Array.isArray(body.columns)) {
      return errorBody('VALIDATION_ERROR', 'sort and columns must be arrays.', 422);
    }
    const columns = (body.columns as unknown[]).filter((item): item is string => typeof item === 'string');
    const now = new Date().toISOString();
    const record: MockObjectRecord = {
      id: crypto.randomUUID(),
      type_id: OBJECT_TYPE_IDS.view,
      type_key: 'view',
      data: {
        type,
        filter_ast: body.filter_ast,
        sort: body.sort,
        columns,
        owner: 'mock-principal',
      },
      version: 1,
      source_ref: null,
      created_at: now,
      updated_at: now,
      workspace: requestWorkspace(request),
    };
    objects.push(record);
    persistObjects();
    return ok(viewResponse(record));
  }),

  http.get(/\/v1\/crm\/metrics$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const url = new URL(request.url);
    const metric = url.searchParams.get('metric') ?? '';
    if (!METRIC_KEYS.includes(metric)) {
      return errorBody('VALIDATION_ERROR', 'Unknown metric.', 400);
    }
    const windowParam = url.searchParams.get('window') ?? 'all';
    if (!['all', '7d', '30d'].includes(windowParam)) {
      return errorBody('VALIDATION_ERROR', 'window must be all, 7d or 30d.', 400);
    }
    const timezone = url.searchParams.get('timezone') ?? 'UTC';
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    } catch {
      return errorBody('VALIDATION_ERROR', 'timezone must be an IANA name.', 400);
    }
    const workspace = requestWorkspace(request);
    const start = metricWindowStart(windowParam, timezone, new Date());
    const rows = allObjectsFor(workspace, isBulkWorkspaceId(workspace)).filter(
      (item) => start === null || Date.parse(item.created_at) >= start,
    );
    const result = computeMetric(metric, rows, windowParam, timezone);
    return ok(result);
  }),

  // ---------------------------------------------------------- imports
  http.post(/\/v1\/imports$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const filename = asString(body.filename);
    const sizeBytes = asNumber(body.size_bytes);
    const sha256 = asString(body.sha256).toLowerCase();
    if (!filename || !Number.isFinite(sizeBytes) || !/^[0-9a-f]{64}$/i.test(sha256)) {
      return errorBody('VALIDATION_ERROR', 'filename, size_bytes and a 64 character sha256 are required.', 422);
    }
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      return errorBody('UPLOAD_TOO_LARGE', `Files must be ${MAX_UPLOAD_BYTES} bytes or smaller.`, 413);
    }
    const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
    if (!SUPPORTED_EXTENSIONS.has(ext)) {
      return errorBody('VALIDATION_ERROR', 'Supported formats are .csv and .json.', 422);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const record: MockImport = {
      id,
      artifactId: crypto.randomUUID(),
      filename,
      sizeBytes,
      sha256,
      fixtureKey: resolveFixtureKey(filename),
      state: 'UPLOADING',
      stageProgress: 0.05,
      jobRevision: 1,
      mappingRevision: 0,
      mapping: null,
      latestRun: null,
      acknowledgedWarnings: [],
      approval: null,
      pending: null,
      error: null,
      objectsWritten: false,
      workspace: requestWorkspace(request),
      createdAt: now,
      updatedAt: now,
    };
    imports.set(id, record);
    persistImports();
    return respond(
      {
        data: {
          import_id: id,
          upload_url: `/v1/imports/${id}/upload`,
          expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        },
        meta: meta(),
      },
      200,
    );
  }),

  http.get(/\/v1\/imports\/[^/]+$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    advanceWorker(record);
    persistImports();
    return ok(statusData(record));
  }),

  http.post(/\/v1\/imports\/[^/]+\/complete-upload$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const body = await parseJsonBody(request);
    const sha = asString(body.sha256).toLowerCase();
    if (sha && sha !== record.sha256) {
      return errorBody('VALIDATION_ERROR', 'Checksum does not match the created import.', 422);
    }
    if (record.state === 'UPLOADING') {
      record.state = 'UPLOADED';
      record.stageProgress = 0.15;
      record.pending = { kind: 'profile' };
      bumpRevision(record);
      persistImports();
    }
    return ok({ status: 'uploaded' });
  }),

  http.get(/\/v1\/imports\/[^/]+\/profile$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    if (record.state === 'FAILED') {
      return errorBody('NOT_FOUND', 'Import profile is not available.', 404);
    }
    if (['UPLOADING', 'UPLOADED', 'CREATED'].includes(record.state)) {
      return errorBody('INVALID_IMPORT_STATE', 'The profile is not ready yet.', 409);
    }
    const fixture = fixtureFor(record);
    if (fixture?.profileError || record.fixtureKey === 'unparseable-json') {
      return errorBody(
        fixture?.profileError?.code ?? 'INVALID_JSON',
        fixture?.profileError?.message ?? 'The file is not valid JSON. Check the file and try again.',
        422,
      );
    }
    // The real profiler detects HubSpot and Pipedrive exports from column
    // headers; the mock keys off the file name instead (contract v12 section 8).
    const detected = detectedSourceForFilename(record.filename);
    if (!fixture) {
      const profile = genericProfile(record);
      if (detected) {
        for (const table of profile.tables) table.detected_source = detected;
      }
      return ok(profile);
    }
    const data = {
      ...fixture.profile,
      tables: detected
        ? fixture.profile.tables.map((table) => ({ ...table, detected_source: detected }))
        : fixture.profile.tables,
      suggested_mappings: fixture.suggestedMappings.map((mapping) => ({
        ...mapping,
        source: { ...mapping.source, artifact_id: record.artifactId },
      })),
    };
    return ok(data);
  }),

  http.post(/\/v1\/imports\/[^/]+\/mapping$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const body = await parseJsonBody(request);
    const expected = asNumber(body.expected_revision);
    if (expected !== record.jobRevision) {
      return errorBody('VERSION_CONFLICT', 'The import changed since you loaded it. Refresh and try again.', 409);
    }
    if (!['MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATED', 'AWAITING_APPROVAL'].includes(record.state)) {
      return errorBody('INVALID_IMPORT_STATE', `Cannot save a mapping while the import is ${record.state}.`, 409);
    }
    const mapping = body.mapping_ir as MappingIR | undefined;
    if (!mapping || mapping.version !== '1' || !mapping.target_type) {
      return errorBody('VALIDATION_ERROR', 'mapping_ir version 1 with a target_type is required.', 422);
    }
    if (mapping.source?.artifact_id && mapping.source.artifact_id !== record.artifactId) {
      return errorBody('VALIDATION_ERROR', 'The mapping does not match this import.', 422);
    }
    record.mappingRevision += 1;
    record.mapping = {
      revision: record.mappingRevision,
      ir: mapping,
      ir_sha256: await sha256HexText(stableStringify(mapping)),
    };
    record.state = 'REVIEW_REQUIRED';
    record.stageProgress = 0.55;
    bumpRevision(record);
    persistImports();
    return ok({
      id: crypto.randomUUID(),
      revision: record.mapping.revision,
      mapping_ir: mapping,
      mapping_hash: record.mapping.ir_sha256,
      created_at: new Date().toISOString(),
    });
  }),

  http.post(/\/v1\/imports\/[^/]+\/validate$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const body = await parseJsonBody(request);
    const expected = asNumber(body.expected_revision);
    if (expected !== record.jobRevision) {
      return errorBody('VERSION_CONFLICT', 'The import changed since you loaded it. Refresh and try again.', 409);
    }
    if (!['REVIEW_REQUIRED', 'VALIDATED', 'AWAITING_APPROVAL'].includes(record.state)) {
      return errorBody('INVALID_IMPORT_STATE', `Cannot validate while the import is ${record.state}.`, 409);
    }
    if (!record.mapping) {
      return errorBody('INVALID_IMPORT_STATE', 'Save a mapping before validating.', 409);
    }
    const acknowledge = Array.isArray(body.acknowledge_warnings)
      ? body.acknowledge_warnings.filter((item): item is string => typeof item === 'string')
      : [];
    record.acknowledgedWarnings = acknowledge;
    const run = validationRunFor(record, acknowledge);
    record.state = 'VALIDATING';
    record.stageProgress = 0.65;
    record.pending = { kind: 'validate', step: 0, run };
    bumpRevision(record);
    persistImports();
    return ok({ job_id: record.id, state: 'VALIDATING', job_revision: record.jobRevision });
  }),

  http.get(/\/v1\/imports\/[^/]+\/validation$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    if (!record.latestRun) {
      return errorBody('NOT_FOUND', 'Import validation is not available yet.', 404);
    }
    return ok(record.latestRun);
  }),

  http.post(/\/v1\/imports\/[^/]+\/approve$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const body = await parseJsonBody(request);
    const mappingHash = asString(body.mapping_hash);
    const validationHash = asString(body.validation_hash);
    if (record.state !== 'AWAITING_APPROVAL') {
      return errorBody('INVALID_IMPORT_STATE', `Cannot approve while the import is ${record.state}.`, 409);
    }
    if (!record.mapping || record.mapping.ir_sha256 !== mappingHash) {
      return errorBody('VERSION_CONFLICT', 'The mapping changed. Review it and approve again.', 409);
    }
    if (!record.latestRun || record.latestRun.validation_hash !== validationHash) {
      return errorBody('VERSION_CONFLICT', 'The validation changed. Check again and approve again.', 409);
    }
    if (record.latestRun.status === 'FAILED') {
      return errorBody('INVALID_IMPORT_STATE', 'Validation failed. Fix the problems and check again.', 409);
    }
    const token = crypto.randomUUID();
    record.approval = {
      token,
      mappingSha256: mappingHash,
      validationSha256: validationHash,
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      consumed: false,
    };
    record.state = 'APPROVED';
    record.stageProgress = 0.88;
    bumpRevision(record);
    persistImports();
    return ok({
      id: crypto.randomUUID(),
      expires_at: record.approval.expiresAt,
      approval_token: token,
    });
  }),

  http.post(/\/v1\/imports\/[^/]+\/execute$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const body = await parseJsonBody(request);
    const token = asString(body.approval_token);
    if (record.state !== 'APPROVED') {
      return errorBody('INVALID_IMPORT_STATE', `Cannot run while the import is ${record.state}.`, 409);
    }
    if (!record.approval || record.approval.consumed || record.approval.token !== token) {
      return errorBody('VERSION_CONFLICT', 'The approval is missing, expired or already used.', 409);
    }
    if (
      record.approval.mappingSha256 !== record.mapping?.ir_sha256 ||
      record.approval.validationSha256 !== record.latestRun?.validation_hash
    ) {
      return errorBody('VERSION_CONFLICT', 'The approval no longer matches the current mapping or validation.', 409);
    }
    record.approval.consumed = true;
    record.state = 'IMPORTING';
    record.stageProgress = 0.2;
    record.pending = { kind: 'execute', step: 0 };
    bumpRevision(record);
    persistImports();
    return ok({ job_id: record.id, state: 'IMPORTING', job_revision: record.jobRevision });
  }),

  http.post(/\/v1\/imports\/[^/]+\/cancel$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const body = await parseJsonBody(request);
    const expected = asNumber(body.expected_revision);
    if (expected !== record.jobRevision) {
      return errorBody('VERSION_CONFLICT', 'The import changed since you loaded it. Refresh and try again.', 409);
    }
    if (['COMPLETE', 'FAILED', 'CANCELLED', 'NEEDS_REVIEW'].includes(record.state)) {
      return errorBody('INVALID_IMPORT_STATE', `Cannot cancel an import in state ${record.state}.`, 409);
    }
    if (record.state === 'IMPORTING' || record.state === 'RECONCILING') {
      record.state = 'CANCEL_REQUESTED';
      record.pending = { kind: 'cancel' };
    } else {
      record.state = 'CANCELLED';
      record.stageProgress = 0;
    }
    bumpRevision(record);
    persistImports();
    return ok({ job_id: record.id, state: record.state, job_revision: record.jobRevision });
  }),

  http.get(/\/v1\/imports\/[^/]+\/reconciliation$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const fixture = fixtureFor(record);
    const data = fixture
      ? { ...fixture.reconciliation, import_id: record.id, complete: record.state === 'COMPLETE' }
      : {
          import_id: record.id,
          parsed: 0,
          imported: 0,
          quarantined: 0,
          explicitly_skipped: 0,
          relations_created: 0,
          unresolved_relations: 0,
          complete: record.state === 'COMPLETE',
        };
    return ok(data);
  }),

  http.get(/\/v1\/imports\/[^/]+\/rejected-rows$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Import not found.', 404);
    }
    const fixture = fixtureFor(record);
    const rows = fixture?.rejectedRows ?? [];
    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor');
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const page = rows.slice(offset, offset + REJECTED_PAGE_SIZE);
    const nextOffset = offset + REJECTED_PAGE_SIZE;
    const nextCursor = nextOffset < rows.length ? String(nextOffset) : null;
    const data = page.map((row, index) => ({
      table_key: row.table_key,
      row_number: row.row_number,
      error_code: row.error_code,
      remediation: row.remediation,
      source_row_key: fakeHash(`rej-${offset + index}`),
    }));
    return respond({ data, meta: { ...meta(), next_cursor: nextCursor } });
  }),

  // ------------------------------------------------------------- assistant
  http.post(/\/v1\/assistant\/ask$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!mockAiEnabled(requestWorkspace(request))) {
      return errorBody('AI_DISABLED', 'AI is turned off for this workspace.', 403);
    }
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const question = asString(body.question).trim();
    if (!question || question.length > 1000) {
      return errorBody('VALIDATION_ERROR', 'question must be 1 to 1000 characters.', 422);
    }
    const lower = question.toLowerCase();
    if (lower.includes('nothing')) {
      return ok(assistantAbstain('no_evidence', NO_EVIDENCE_ANSWER));
    }
    if (lower.includes('offline')) {
      return ok(assistantAbstain('model_unavailable', ''));
    }
    const words = assistantQuestionWords(question);
    const scored = allObjectsFor(requestWorkspace(request), isBulkWorkspaceId(requestWorkspace(request)))
      .filter((record) => ASSISTANT_QUESTION_TYPES.has(record.type_key))
      .map((record, index) => ({ record, index, score: assistantScore(record, words) }))
      .filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .slice(0, ASSISTANT_MAX_CITATIONS);
    if (scored.length === 0) {
      return ok(assistantAbstain('no_evidence', NO_EVIDENCE_ANSWER));
    }
    const count = scored.length;
    return ok({
      answer: `I found ${count} record${count === 1 ? '' : 's'} in your workspace that match your question.`,
      abstained: false,
      citations: scored.map(({ record }) => ({
        object_id: record.id,
        object_type: record.type_key,
        fields: assistantFields(record, words),
        snippet: assistantSnippet(record),
      })),
      queried_at: new Date().toISOString(),
    });
  }),

  // ------------------------------------------------------------ exports
  http.post(/\/v1\/exports$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const idemError = requireIdempotency(request);
    if (idemError) return idemError;
    const body = await parseJsonBody(request);
    const format = asString(body.format);
    if (format !== 'jsonl' && format !== 'csv_bundle') {
      return errorBody('VALIDATION_ERROR', 'format must be jsonl or csv_bundle.', 422);
    }
    const now = Date.now();
    const job: MockExportJob = {
      id: crypto.randomUUID(),
      workspace: requestWorkspace(request),
      state: 'QUEUED',
      // An Idempotency-Key of mock-fail-export makes the job fail, for manual
      // testing of the failed state. Unit tests override the handlers instead.
      fail: request.headers.get('Idempotency-Key') === 'mock-fail-export',
      checksum: fakeHash('exp'),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 24 * 60 * 60 * 1000).toISOString(),
    };
    exportJobs.set(job.id, job);
    persistExportJobs();
    return ok(exportJobResponse(job));
  }),

  http.get(/\/v1\/exports\/[^/]+\/download$/, ({ request }) => {
    const id = importIdFrom(request);
    const job = exportJobs.get(id);
    if (!job || job.state !== 'READY') {
      return errorBody('NOT_FOUND', 'The export download is not available.', 404);
    }
    return new HttpResponse('Business Core mock export archive.\n', {
      headers: {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="export-${job.id}.zip"`,
      },
    });
  }),

  http.get(/\/v1\/exports\/[^/]+$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const job = exportJobs.get(importIdFrom(request));
    if (!job || job.workspace !== requestWorkspace(request)) {
      return errorBody('NOT_FOUND', 'Export not found.', 404);
    }
    if (job.state !== 'FAILED' && job.state !== 'EXPIRED' && Date.parse(job.expiresAt) <= Date.now()) {
      job.state = 'EXPIRED';
    } else if (job.state === 'QUEUED') {
      job.state = 'RUNNING';
    } else if (job.state === 'RUNNING') {
      job.state = job.fail ? 'FAILED' : 'READY';
    }
    persistExportJobs();
    return ok(exportJobResponse(job));
  }),

  // ------------------------------------------------------------- members
  // M11a: member reads and writes live in handlers-workspace.ts (stateful).

  // ---------------------------------------------------------------- audit
  http.get(/\/v1\/audit$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const url = new URL(request.url);
    const resourceId = url.searchParams.get('resource_id');
    const cursor = url.searchParams.get('cursor');
    const limitParam = Number(url.searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0
      ? Math.min(limitParam, 100)
      : 25;
    const rows = resourceId
      ? AUDIT_EVENTS.filter((event) => event.target_id === resourceId)
      : AUDIT_EVENTS;
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const page = rows.slice(offset, offset + limit);
    const nextOffset = offset + limit;
    const nextCursor = nextOffset < rows.length ? String(nextOffset) : null;
    return respond({ data: page, meta: { ...meta(), next_cursor: nextCursor } });
  }),
  ...tourHandlers,
  ...shellHandlers,
  ...importHandlers,
  ...screensHandlers,
  ...authHandlers,
  ...recordHandlers,
  ...integrationHandlers,
  ...workspaceHandlers,
  ...agentHandlers,
  ...connectorHandlers,
  ...readinessHandlers,
  ...playbookHandlers,
  ...setupHandlers,
];

type FilterNode =
  | { op: 'and' | 'or'; clauses: FilterNode[] }
  | { field: string; cmp: string; value?: unknown };

function matchesFilter(data: Record<string, unknown>, node: FilterNode): boolean {
  if ('op' in node && node.op) {
    const results = node.clauses.map((clause) => matchesFilter(data, clause));
    return node.op === 'and' ? results.every(Boolean) : results.some(Boolean);
  }
  if ('field' in node) {
    const actual = data[node.field];
    switch (node.cmp) {
      case 'eq':
        return actual === node.value;
      case 'neq':
        return actual !== node.value;
      case 'contains':
        return typeof actual === 'string' && typeof node.value === 'string'
          ? actual.toLowerCase().includes(node.value.toLowerCase())
          : false;
      case 'is_null':
        return actual === null || actual === undefined;
      case 'not_null':
        return actual !== null && actual !== undefined;
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        const cmp = compareFilterValues(actual, node.value);
        if (cmp === null) return false;
        switch (node.cmp) {
          case 'gt':
            return cmp > 0;
          case 'gte':
            return cmp >= 0;
          case 'lt':
            return cmp < 0;
          default:
            return cmp <= 0;
        }
      }
      default:
        return false;
    }
  }
  return true;
}

// Orders filter values for gt/gte/lt/lte. Numbers compare numerically when
// both sides are numeric, otherwise both sides compare as strings. Returns
// null when the actual value is missing.
function filterNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function compareFilterValues(actual: unknown, expected: unknown): number | null {
  if (actual === null || actual === undefined) return null;
  const actualNumber = filterNumber(actual);
  const expectedNumber = filterNumber(expected);
  if (actualNumber !== null && expectedNumber !== null) return actualNumber - expectedNumber;
  const left = String(actual);
  const right = String(expected);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function genericProfile(record: MockImport): Schema['ImportProfile'] & { suggested_mappings: Schema['MappingIR'][] } {
  return {
    artifact_sha256: record.sha256,
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'sheet1',
        row_count: 0,
        columns: [
          {
            name: 'column_1',
            inferred_type: 'string',
            null_ratio: 0,
            unique_ratio: 0,
            evidence: ['Generic placeholder column.'],
          },
        ],
        key_candidates: [],
        relation_candidates: [],
      },
    ],
    warnings: ['UNRECOGNIZED_FIXTURE'],
    suggested_mappings: [] as Schema['MappingIR'][],
  };
}
