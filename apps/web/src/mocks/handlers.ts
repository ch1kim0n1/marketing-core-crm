import { http, HttpResponse } from 'msw';
import { stableStringify } from '@bc/domain';

import type { components } from '@bc/contracts';

import {
  fixtureByFilename,
  fixtureByKey,
  type MockFixture,
  type ObjectSeed,
} from './fixtures.ts';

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
const REJECTED_PAGE_SIZE = 25;
const OBJECTS_PAGE_DEFAULT = 50;
const OBJECTS_PAGE_MAX = 100;

// Workspace id that always answers 403, used to exercise permission states.
export const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';

export const OBJECT_TYPE_IDS = {
  contact: '11111111-1111-4111-8111-111111111111',
  company: '22222222-2222-4222-8222-222222222222',
  deal: '33333333-3333-4333-8333-333333333333',
} as const;

// Relation type ids mirror tests/fixtures/object-types.v1.json relation_types.
export const RELATION_TYPE_IDS = {
  contact_company: '44444444-4444-4444-8444-444444444444',
} as const;

const OBJECT_TYPE_KEYS = Object.keys(OBJECT_TYPE_IDS) as (keyof typeof OBJECT_TYPE_IDS)[];

export type MockRelation = {
  id: string;
  relation_type_id: string;
  source_id: string;
  target_id: string;
  created_at: string;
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

const imports = loadImports();
let objects = loadObjects();
let relations = loadRelations();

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
  objects = [];
  relations = [];
  persistImports();
  persistObjects();
  persistRelations();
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
  writeRelations();
  persistObjects();
  persistRelations();
}

// contact_company relations mirror relation type contact_company in
// tests/fixtures/object-types.v1.json: contact is the source, company the
// target. Links resolve through the company external id stored on the contact.
function writeRelations(): void {
  const companyByExternalId = new Map<string, MockObjectRecord>();
  for (const record of objects) {
    if (record.type_key === 'company' && typeof record.data.external_id === 'string') {
      companyByExternalId.set(record.data.external_id, record);
    }
  }
  const linked = new Set(relations.map((relation) => `${relation.source_id}:${relation.target_id}`));
  for (const record of objects) {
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

export const handlers = [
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

  // ---------------------------------------------------------- objects
  http.get(/\/v1\/objects\/[^/]+\/relations$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const objectId = objectIdFrom(request);
    if (!objects.some((item) => item.id === objectId)) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    const data = relations.filter((relation) => relation.source_id === objectId || relation.target_id === objectId);
    return ok(data);
  }),

  http.get(/\/v1\/objects\/[^/]+$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = objects.find((item) => item.id === objectIdFrom(request));
    if (!record) {
      return errorBody('NOT_FOUND', 'Object not found.', 404);
    }
    const { type_key: _ignored, ...rest } = record;
    void _ignored;
    return ok(rest);
  }),

  http.get(/\/v1\/objects$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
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
    let rows = objects;
    if (typeId) {
      const wanted = OBJECT_TYPE_KEYS.find((key) => OBJECT_TYPE_IDS[key] === typeId);
      rows = wanted ? rows.filter((item) => item.type_key === wanted) : [];
    }
    if (filter) {
      rows = rows.filter((item) => matchesFilter(item.data, filter));
    }
    const offset = cursor ? Number.parseInt(cursor, 10) || 0 : 0;
    const page = rows.slice(offset, offset + limit);
    const nextOffset = offset + limit;
    const nextCursor = nextOffset < rows.length ? String(nextOffset) : null;
    const data = page.map((record) => {
      const { type_key: _ignored, ...rest } = record;
      void _ignored;
      return rest;
    });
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
    };
    objects.push(record);
    persistObjects();
    const { type_key: _ignored, ...rest } = record;
    void _ignored;
    return ok(rest);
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
    if (!fixture) {
      return ok(genericProfile(record));
    }
    const data = {
      ...fixture.profile,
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
      default:
        return false;
    }
  }
  return true;
}

function genericProfile(record: MockImport) {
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
