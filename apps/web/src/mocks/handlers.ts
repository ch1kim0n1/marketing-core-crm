import { http, HttpResponse } from 'msw';

import type { components } from '@bc/contracts';

import { fixtureByFilename, fixtureByKey, type MockFixture, type SuggestedMapping } from './fixtures.ts';

type Schema = components['schemas'];
type MappingIR = Schema['MappingIR'];
type Validation = Schema['Validation'];

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const SUPPORTED_EXTENSIONS = new Set(['.csv', '.json']);
const STORAGE_KEY = 'bc-mock-imports-v1';

export type MockImportState =
  | 'AWAITING_UPLOAD'
  | 'PROFILE_READY'
  | 'MAPPING_REVIEW'
  | 'VALIDATED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type MockImport = {
  id: string;
  filename: string;
  sizeBytes: number;
  sha256: string;
  fixtureKey: string;
  state: MockImportState;
  revisions: { revision: number; mapping_ir: MappingIR; mapping_hash: string }[];
  validation: Validation | null;
  approvalToken: string | null;
  encodingAck: boolean;
  error: { code: string; message: string } | null;
  createdAt: string;
};

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function loadImports(): Map<string, MockImport> {
  const map = new Map<string, MockImport>();
  if (!isBrowser()) return map;
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return map;
    const entries = JSON.parse(raw) as [string, MockImport][];
    for (const [id, record] of entries) map.set(id, record);
  } catch {
    // Corrupt mock state is dropped; the mock starts clean.
  }
  return map;
}

function saveImports(map: Map<string, MockImport>): void {
  if (!isBrowser()) return;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify([...map.entries()]));
  } catch {
    // Storage full or blocked; state still lives in memory for this session.
  }
}

const imports = loadImports();

function persist(): void {
  saveImports(imports);
}

export function resetMockImports(): void {
  imports.clear();
  persist();
}

function meta(): { request_id: string } {
  return { request_id: crypto.randomUUID() };
}

function errorBody(code: string, message: string) {
  return { error: { code, message, request_id: crypto.randomUUID() } };
}

function requireWorkspace(request: Request): ReturnType<typeof HttpResponse.json> | null {
  if (!request.headers.get('X-Workspace-ID')) {
    return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.'), { status: 400 });
  }
  return null;
}

function importIdFrom(request: Request): string {
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  return segments[2] ?? '';
}

function findImport(id: string): MockImport | undefined {
  return imports.get(id);
}

function fixtureFor(record: MockImport): MockFixture | undefined {
  return fixtureByKey(record.fixtureKey);
}

function stageProgress(state: MockImportState): number {
  switch (state) {
    case 'AWAITING_UPLOAD':
      return 0.1;
    case 'PROFILE_READY':
      return 0.4;
    case 'MAPPING_REVIEW':
      return 0.6;
    case 'VALIDATED':
      return 0.8;
    case 'COMPLETED':
      return 1;
    default:
      return 0;
  }
}

function statusData(record: MockImport) {
  const counts: Record<string, number> = { mapping_revisions: record.revisions.length };
  if (record.validation) {
    counts.parsed = record.validation.parsed;
    counts.valid = record.validation.valid;
    counts.quarantined = record.validation.quarantined;
    counts.unresolved_relations = record.validation.unresolved_relations;
  }
  const errors = record.error ? [record.error] : [];
  return {
    state: record.state,
    stage_progress: stageProgress(record.state),
    counts,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function resolveFixtureKey(filename: string): string {
  const known = fixtureByFilename(filename);
  if (known) return known.key;
  const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
  if (ext === '.json') return 'unparseable-json';
  return 'generic-csv';
}

export const handlers = [
  http.post(/\/v1\/imports$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const body = (await request.json()) as { filename?: string; size_bytes?: number; sha256?: string };
    const filename = body.filename ?? '';
    const sizeBytes = body.size_bytes ?? 0;
    const sha256 = body.sha256 ?? '';
    if (!filename || !Number.isFinite(sizeBytes) || !/^[0-9a-f]{64}$/i.test(sha256)) {
      return HttpResponse.json(
        errorBody('VALIDATION_ERROR', 'filename, size_bytes and a 64 character sha256 are required.'),
        { status: 422 },
      );
    }
    if (sizeBytes > MAX_UPLOAD_BYTES) {
      return HttpResponse.json(
        errorBody('UPLOAD_TOO_LARGE', `Files must be ${MAX_UPLOAD_BYTES} bytes or smaller.`),
        { status: 413 },
      );
    }
    const ext = filename.includes('.') ? filename.slice(filename.lastIndexOf('.')).toLowerCase() : '';
    if (!SUPPORTED_EXTENSIONS.has(ext)) {
      return HttpResponse.json(
        errorBody('VALIDATION_ERROR', 'Supported formats are .csv and .json.'),
        { status: 422 },
      );
    }
    const id = crypto.randomUUID();
    const record: MockImport = {
      id,
      filename,
      sizeBytes,
      sha256: sha256.toLowerCase(),
      fixtureKey: resolveFixtureKey(filename),
      state: 'AWAITING_UPLOAD',
      revisions: [],
      validation: null,
      approvalToken: null,
      encodingAck: false,
      error: null,
      createdAt: new Date().toISOString(),
    };
    imports.set(id, record);
    persist();
    return HttpResponse.json(
      {
        data: {
          import_id: id,
          upload_url: `/v1/imports/${id}/upload`,
          expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
        },
        meta: meta(),
      },
      { status: 200 },
    );
  }),

  http.get(/\/v1\/imports\/[^/]+$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    return HttpResponse.json({ data: statusData(record), meta: meta() });
  }),

  http.post(/\/v1\/imports\/[^/]+\/complete-upload$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    const body = (await request.json()) as { sha256?: string; encoding_ack?: string };
    if (body.sha256 && body.sha256.toLowerCase() !== record.sha256) {
      return HttpResponse.json(errorBody('IDEMPOTENCY_CONFLICT', 'Checksum does not match the created import.'), { status: 409 });
    }
    if (body.encoding_ack === 'windows-1252') {
      record.encodingAck = true;
    }
    if (record.state === 'AWAITING_UPLOAD' || record.state === 'PROFILE_READY') {
      record.state = 'PROFILE_READY';
    }
    persist();
    return HttpResponse.json({ data: { status: 'uploaded' }, meta: meta() });
  }),

  http.get(/\/v1\/imports\/[^/]+\/profile$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    const fixture = fixtureFor(record);
    if (record.fixtureKey === 'unparseable-json' || fixture?.profileError) {
      record.state = 'FAILED';
      record.error = {
        code: 'INVALID_JSON',
        message: 'The file is not valid JSON. Check the file and try again.',
      };
      persist();
      return HttpResponse.json(errorBody('INVALID_JSON', record.error.message), { status: 422 });
    }
    if (!fixture) {
      return genericProfile(record);
    }
    const data = {
      ...fixture.profile,
      suggested_mappings: fixture.suggestedMappings.map((mapping) => ({
        ...mapping,
        source: { ...mapping.source, artifact_id: record.id },
      })),
    };
    return HttpResponse.json({ data, meta: meta() });
  }),

  http.post(/\/v1\/imports\/[^/]+\/mapping$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    if (record.state === 'FAILED' || record.state === 'CANCELLED' || record.state === 'COMPLETED') {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', `Cannot map an import in state ${record.state}.`), { status: 409 });
    }
    const body = (await request.json()) as {
      mapping_ir?: MappingIR;
      expected_revision?: number;
      encoding_ack?: string;
    };
    const mapping = body.mapping_ir;
    if (!mapping || mapping.version !== '1' || !mapping.target_type) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'mapping_ir version 1 with a target_type is required.'), { status: 422 });
    }
    const fixture = fixtureFor(record);
    const needsEncodingAck = fixture?.profile.warnings.includes('ENCODING_NOT_UTF8') ?? false;
    if (needsEncodingAck && !record.encodingAck && body.encoding_ack !== 'windows-1252') {
      return HttpResponse.json(
        errorBody('VALIDATION_ERROR', 'This file is not UTF-8. Confirm the encoding acknowledgement to continue.'),
        { status: 422, headers: { 'X-Error-Code': 'ENCODING_NOT_UTF8' } },
      );
    }
    if (body.encoding_ack === 'windows-1252') {
      record.encodingAck = true;
    }
    const expected = body.expected_revision ?? 0;
    if (expected !== record.revisions.length) {
      return HttpResponse.json(
        errorBody('VALIDATION_ERROR', `Expected revision ${expected} but the import is at revision ${record.revisions.length}.`),
        { status: 409 },
      );
    }
    const revision = record.revisions.length + 1;
    const mappingHash = `map-${record.id}-${revision}`;
    record.revisions.push({ revision, mapping_ir: mapping, mapping_hash: mappingHash });
    record.state = 'MAPPING_REVIEW';
    persist();
    return HttpResponse.json(
      {
        data: {
          id: crypto.randomUUID(),
          revision,
          mapping_ir: mapping,
          mapping_hash: mappingHash,
          created_at: new Date().toISOString(),
        },
        meta: meta(),
      },
      { status: 200 },
    );
  }),

  http.post(/\/v1\/imports\/[^/]+\/validate$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    if (record.revisions.length === 0) {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', 'Submit a mapping revision before validating.'), { status: 409 });
    }
    const fixture = fixtureFor(record);
    if (fixture?.profileError || record.fixtureKey === 'unparseable-json') {
      record.state = 'FAILED';
      record.error = { code: 'INVALID_JSON', message: 'The file is not valid JSON. Check the file and try again.' };
      persist();
      return HttpResponse.json(errorBody('INVALID_JSON', record.error.message), { status: 422 });
    }
    record.validation = fixture
      ? { ...fixture.validation, id: crypto.randomUUID() }
      : {
          id: crypto.randomUUID(),
          validation_hash: `val-${record.id}`,
          status: 'VALID',
          parsed: 0,
          valid: 0,
          quarantined: 0,
          skipped: 0,
          unresolved_relations: 0,
          warnings: [],
          errors: [],
        };
    record.state = 'VALIDATED';
    persist();
    return HttpResponse.json(
      {
        data: { job_id: crypto.randomUUID(), state: 'succeeded', job_revision: 1 },
        meta: meta(),
      },
      { status: 200 },
    );
  }),

  http.get(/\/v1\/imports\/[^/]+\/validation$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    if (!record.validation) {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', 'No validation has run yet.'), { status: 409 });
    }
    return HttpResponse.json({ data: record.validation, meta: meta() });
  }),

  http.post(/\/v1\/imports\/[^/]+\/approve$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    const body = (await request.json()) as { mapping_hash?: string; validation_hash?: string };
    const currentMapping = record.revisions.at(-1);
    if (!currentMapping || !record.validation) {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', 'Mapping and validation are required before approval.'), { status: 409 });
    }
    if (body.mapping_hash !== currentMapping.mapping_hash || body.validation_hash !== record.validation.validation_hash) {
      return HttpResponse.json(errorBody('IDEMPOTENCY_CONFLICT', 'Hashes do not match the current mapping and validation.'), { status: 409 });
    }
    if (record.validation.status === 'FAILED') {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', 'Validation failed; fix the mapping and validate again.'), { status: 409 });
    }
    record.approvalToken = crypto.randomUUID();
    persist();
    return HttpResponse.json(
      {
        data: {
          id: crypto.randomUUID(),
          expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          approval_token: record.approvalToken,
        },
        meta: meta(),
      },
      { status: 200 },
    );
  }),

  http.post(/\/v1\/imports\/[^/]+\/execute$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    const body = (await request.json()) as { approval_token?: string };
    if (!record.approvalToken || body.approval_token !== record.approvalToken) {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', 'A valid approval token is required.'), { status: 409 });
    }
    record.state = 'COMPLETED';
    persist();
    return HttpResponse.json(
      {
        data: { job_id: crypto.randomUUID(), state: 'succeeded', job_revision: 2 },
        meta: meta(),
      },
      { status: 200 },
    );
  }),

  http.get(/\/v1\/imports\/[^/]+\/reconciliation$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    const fixture = fixtureFor(record);
    const data = fixture
      ? { ...fixture.reconciliation, import_id: record.id }
      : {
          import_id: record.id,
          parsed: 0,
          imported: 0,
          quarantined: 0,
          explicitly_skipped: 0,
          relations_created: 0,
          unresolved_relations: 0,
          complete: record.state === 'COMPLETED',
        };
    return HttpResponse.json({ data, meta: meta() });
  }),

  http.get(/\/v1\/imports\/[^/]+\/rejected-rows$/, ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    return HttpResponse.json({ data: [], meta: meta() });
  }),

  http.post(/\/v1\/imports\/[^/]+\/cancel$/, async ({ request }) => {
    const workspaceError = requireWorkspace(request);
    if (workspaceError) return workspaceError;
    if (!request.headers.get('Idempotency-Key')) {
      return HttpResponse.json(errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.'), { status: 400 });
    }
    const record = findImport(importIdFrom(request));
    if (!record) {
      return HttpResponse.json(errorBody('NOT_FOUND', 'Import not found.'), { status: 404 });
    }
    if (record.state === 'COMPLETED') {
      return HttpResponse.json(errorBody('INVALID_IMPORT_STATE', 'A completed import cannot be cancelled.'), { status: 409 });
    }
    record.state = 'CANCELLED';
    persist();
    return HttpResponse.json(
      { data: { job_id: crypto.randomUUID(), state: 'cancelled', job_revision: 1 }, meta: meta() },
      { status: 200 },
    );
  }),
];

// Fallback profile for CSV uploads the mock does not know. The mock cannot
// read file bytes (the API only carries metadata), so unknown CSVs get a
// generic single-table profile instead of pretending to parse them.
function genericProfile(record: MockImport): ReturnType<typeof HttpResponse.json> {
  const data = {
    artifact_sha256: record.sha256,
    parser_version: 'mock-parser-0.1',
    tables: [
      {
        key: 'sheet1',
        row_count: 0,
        columns: [
          { name: 'column_1', inferred_type: 'string', null_ratio: 0, unique_ratio: 0, evidence: ['Generic placeholder column.'] },
        ],
        key_candidates: [],
        relation_candidates: [],
      },
    ],
    warnings: ['UNRECOGNIZED_FIXTURE'],
    suggested_mappings: [] as SuggestedMapping[],
  };
  return HttpResponse.json({ data, meta: meta() });
}
