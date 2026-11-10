import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type {
  Capability,
  ImportState,
  MappingIr,
  QueueItem,
  TenantContext,
  TenantTx,
} from '@bc/contracts';

import { stableStringify } from '../../src/idempotency.ts';
import {
  ALL_CAPABILITIES,
  call,
  createTestApp,
  PRINCIPAL_A,
  TENANT_A,
  TENANT_B,
  type TestApp,
} from '../helpers.ts';

let ctx: TestApp;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.app.close();
});

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

const CSV_BYTES = new TextEncoder().encode('email,name\na@example.com,Ada\n');
const CSV_SHA = sha256Hex(CSV_BYTES);

async function createImport(
  token: string = ctx.tokens.alice,
  options: { sizeBytes?: number; sha256?: string; idem?: string; workspace?: string } = {},
) {
  return call(ctx.app, {
    method: 'POST',
    path: '/v1/imports',
    ...authed(token, options.workspace ?? TENANT_A),
    body: {
      filename: 'contacts.csv',
      size_bytes: options.sizeBytes ?? CSV_BYTES.byteLength,
      sha256: options.sha256 ?? CSV_SHA,
    },
    idempotencyKey: options.idem ?? `imp-${randomUUID()}`,
  });
}

function artifactIdFromUploadUrl(uploadUrl: string): string {
  const encoded = uploadUrl.slice('memory://artifacts/'.length).split('?')[0] as string;
  return decodeURIComponent(encoded).split('/')[3] as string;
}

async function driveImportToUploaded(): Promise<{ importId: string; artifactId: string }> {
  const created = await createImport();
  expect(created.statusCode).toBe(200);
  const body = created.json().data as { import_id: string; upload_url: string };
  const artifactId = artifactIdFromUploadUrl(body.upload_url);
  const key = `tenant/${TENANT_A}/imports/${artifactId}/raw`;
  await ctx.store.artifacts.put(key, CSV_BYTES);
  const done = await call(ctx.app, {
    method: 'POST',
    path: `/v1/imports/${body.import_id}/complete-upload`,
    ...authed(ctx.tokens.alice),
    body: { sha256: CSV_SHA },
    idempotencyKey: `up-${randomUUID()}`,
  });
  expect(done.statusCode).toBe(200);
  return { importId: body.import_id, artifactId };
}

function tenantCtx(tenantId: string = TENANT_A): TenantContext {
  return {
    tenantId,
    principalId: PRINCIPAL_A,
    requestId: 'test-driver-0001',
    capabilities: new Set<Capability>(ALL_CAPABILITIES),
  };
}

async function withTenant<T>(tenantId: string, fn: (tx: TenantTx) => Promise<T>): Promise<T> {
  return ctx.store.uow.withTenant(tenantCtx(tenantId), fn);
}

async function transitionJob(
  importId: string,
  from: ImportState,
  to: ImportState,
  tenantId: string = TENANT_A,
): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const job = await ctx.store.imports.getJob(tx, importId);
    if (job === null) throw new Error('job missing');
    await ctx.store.imports.transition(tx, importId, {
      from,
      to,
      expectedRevision: job.job_revision,
      actor: PRINCIPAL_A,
    });
  });
}

// The queue is shared across the whole test app, so drain every claimable item
// and pick the ones for the import under test.
async function queueItemsFor(importId: string): Promise<QueueItem[]> {
  const found: QueueItem[] = [];
  for (;;) {
    const item = await ctx.store.importQueue.claim(120);
    if (item === null) break;
    if (item.import_id === importId) found.push(item);
  }
  return found;
}

async function jobRevision(importId: string, tenantId: string = TENANT_A): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const job = await ctx.store.imports.getJob(tx, importId);
    if (job === null) throw new Error('job missing');
    return job.job_revision;
  });
}

async function driveToMappingProposed(importId: string): Promise<void> {
  await transitionJob(importId, 'UPLOADED', 'SCANNING');
  await transitionJob(importId, 'SCANNING', 'PROFILED');
  await transitionJob(importId, 'PROFILED', 'MAPPING_PROPOSED');
}

function validIr(artifactId: string): MappingIr {
  return {
    version: '1',
    source: { artifact_id: artifactId, table: 'contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [{ source: 'email', target: 'email', transform: 'identity' }],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
  };
}

async function postMapping(importId: string, artifactId: string, idem?: string) {
  const revision = await jobRevision(importId);
  return call(ctx.app, {
    method: 'POST',
    path: `/v1/imports/${importId}/mapping`,
    ...authed(ctx.tokens.alice),
    body: { mapping_ir: validIr(artifactId), expected_revision: revision },
    idempotencyKey: idem ?? `map-${randomUUID()}`,
  });
}

async function seedProfileAndValidation(importId: string): Promise<{ mappingHash: string; validationHash: string; mappingRevisionId: string }> {
  const mapping = await postMapping(importId, await artifactIdOf(importId));
  expect(mapping.statusCode).toBe(200);
  const mappingBody = mapping.json().data as { mapping_hash: string; id: string };

  const revision = await jobRevision(importId);
  const validate = await call(ctx.app, {
    method: 'POST',
    path: `/v1/imports/${importId}/validate`,
    ...authed(ctx.tokens.alice),
    body: { expected_revision: revision },
    idempotencyKey: `val-${randomUUID()}`,
  });
  expect(validate.statusCode).toBe(200);

  await transitionJob(importId, 'VALIDATING', 'VALIDATED');
  await transitionJob(importId, 'VALIDATED', 'AWAITING_APPROVAL');

  const validationHash = await withTenant(TENANT_A, async (tx) => {
    const plan = await ctx.store.imports.saveCompiledPlan(tx, {
      import_id: importId,
      mapping_revision_id: mappingBody.id,
      compiler_version: 'mapping-compiler/1',
      compiled_sha256: 'a'.repeat(64),
      artifact_sha256: CSV_SHA,
      target_type_id: randomUUID(),
      compiled_json: {} as never,
    });
    const summary = {
      parsed: 2,
      valid: 2,
      quarantined: 0,
      skipped: 0,
      unresolved_relations: 0,
      warnings: [],
      warning_counts: {},
      errors: [],
      unmapped_columns: [],
    };
    const run = await ctx.store.imports.saveValidationRun(tx, {
      import_id: importId,
      compiled_plan_id: plan.id,
      validation_sha256: sha256Hex(
        stableStringify({ compiled_sha256: plan.compiled_sha256, summary }),
      ),
      status: 'VALID',
      summary,
    });
    return run.validation_sha256;
  });

  return { mappingHash: mappingBody.mapping_hash, validationHash, mappingRevisionId: mappingBody.id };
}

async function artifactIdOf(importId: string, tenantId: string = TENANT_A): Promise<string> {
  return withTenant(tenantId, async (tx) => {
    const job = await ctx.store.imports.getJob(tx, importId);
    if (job === null) throw new Error('job missing');
    return job.artifact_id;
  });
}

async function driveToAwaitingApproval(): Promise<{ importId: string; mappingHash: string; validationHash: string }> {
  const { importId, artifactId } = await driveImportToUploaded();
  await driveToMappingProposed(importId);
  void artifactId;
  const hashes = await seedProfileAndValidation(importId);
  return { importId, mappingHash: hashes.mappingHash, validationHash: hashes.validationHash };
}

async function approveImport(importId: string, mappingHash: string, validationHash: string, token: string = ctx.tokens.alice) {
  return call(ctx.app, {
    method: 'POST',
    path: `/v1/imports/${importId}/approve`,
    ...authed(token),
    body: { mapping_hash: mappingHash, validation_hash: validationHash },
    idempotencyKey: `app-${randomUUID()}`,
  });
}

describe('POST /v1/imports', () => {
  it('creates an import and returns an upload url', async () => {
    const res = await createImport();
    expect(res.statusCode).toBe(200);
    const body = res.json().data as Record<string, unknown>;
    expect(body.import_id).toBeTruthy();
    expect(body.upload_url).toContain('memory://');
    expect(body.expires_at).toBeTruthy();
    expect(res.json().meta.request_id).toBe(res.headers['x-request-id']);
  });

  it('rejects a missing bearer token with 401', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      workspace: TENANT_A,
      body: { filename: 'a.csv', size_bytes: 10, sha256: CSV_SHA },
      idempotencyKey: 'no-auth-1',
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects a caller without import:create with 403', async () => {
    const res = await createImport(ctx.tokens.carol);
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  });

  it('rejects an invalid body with 400', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      ...authed(ctx.tokens.alice),
      body: { filename: 'a.csv', size_bytes: 'big', sha256: 'not-hex' },
      idempotencyKey: 'bad-body-1',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects size_bytes above the limit with 413', async () => {
    const res = await createImport(ctx.tokens.alice, { sizeBytes: 5000 });
    expect(res.statusCode).toBe(413);
    expect(res.json().error.code).toBe('UPLOAD_TOO_LARGE');
  });

  it('replays the same response for the same idempotency key and body', async () => {
    const body = { filename: 'replay.csv', size_bytes: CSV_BYTES.byteLength, sha256: CSV_SHA };
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: 'f09a-same',
    });
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      ...authed(ctx.tokens.alice),
      body,
      idempotencyKey: 'f09a-same',
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toEqual(first.json());
  });

  it('rejects the same idempotency key with a different body', async () => {
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      ...authed(ctx.tokens.alice),
      body: { filename: 'a.csv', size_bytes: 10, sha256: CSV_SHA },
      idempotencyKey: 'f09b-diff',
    });
    expect(first.statusCode).toBe(200);
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      ...authed(ctx.tokens.alice),
      body: { filename: 'b.csv', size_bytes: 10, sha256: CSV_SHA },
      idempotencyKey: 'f09b-diff',
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('IDEMPOTENCY_CONFLICT');
  });

  it('stores the request id as the job correlation id', async () => {
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/imports',
      ...authed(ctx.tokens.alice),
      headers: { 'x-request-id': 'corr-test-0001' },
      body: { filename: 'corr.csv', size_bytes: CSV_BYTES.byteLength, sha256: CSV_SHA },
      idempotencyKey: `corr-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    const importId = res.json().data.import_id as string;
    const correlation = await withTenant(TENANT_A, async (tx) => {
      const job = await ctx.store.imports.getJob(tx, importId);
      return job?.metadata.correlation_id;
    });
    expect(correlation).toBe('corr-test-0001');
  });
});

describe('POST /v1/imports/{id}/complete-upload', () => {
  it('moves the job to UPLOADED and enqueues profile', async () => {
    const { importId, artifactId } = await driveImportToUploaded();
    void artifactId;
    const status = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(status.json().data.state).toBe('UPLOADED');

    const items = await queueItemsFor(importId);
    expect(items.some((item) => item.task === 'profile')).toBe(true);
  });

  it('rejects a checksum mismatch with 400 and keeps the job UPLOADING', async () => {
    const created = await createImport();
    const importId = created.json().data.import_id as string;
    const artifactId = artifactIdFromUploadUrl(created.json().data.upload_url as string);
    await ctx.store.artifacts.put(`tenant/${TENANT_A}/imports/${artifactId}/raw`, CSV_BYTES);
    const wrong = '0'.repeat(64);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/complete-upload`,
      ...authed(ctx.tokens.alice),
      body: { sha256: wrong },
      idempotencyKey: `up-bad-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
    const status = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(status.json().data.state).toBe('UPLOADING');
  });

  it('rejects a missing object with 400', async () => {
    const created = await createImport();
    const importId = created.json().data.import_id as string;
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/complete-upload`,
      ...authed(ctx.tokens.alice),
      body: { sha256: CSV_SHA },
      idempotencyKey: `up-miss-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a wrong-state call with 409 INVALID_IMPORT_STATE', async () => {
    const { importId } = await driveImportToUploaded();
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/complete-upload`,
      ...authed(ctx.tokens.alice),
      body: { sha256: CSV_SHA },
      idempotencyKey: `up-again-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_IMPORT_STATE');
  });
});

describe('GET /v1/imports/{id} and profile', () => {
  it('returns the import status shape', async () => {
    const { importId, artifactId } = await driveImportToUploaded();
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.id).toBe(importId);
    expect(data.artifact_id).toBe(artifactId);
    expect(data.state).toBe('UPLOADED');
    expect(data.job_revision).toBeGreaterThan(0);
    expect(data.counts).toBeTypeOf('object');
    expect(data.filename).toBe('contacts.csv');
    expect(data.warnings).toEqual([]);
  });

  it('returns 404 for another tenant import', async () => {
    const { importId } = await driveImportToUploaded();
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}`,
      token: ctx.tokens.bob,
      workspace: TENANT_B,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('returns 404 for the profile before it exists and the profile after', async () => {
    const { importId } = await driveImportToUploaded();
    const early = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/profile`,
      ...authed(ctx.tokens.alice),
    });
    expect(early.statusCode).toBe(404);

    const profile = {
      artifact_sha256: CSV_SHA,
      parser_version: 'parser/1',
      tables: [],
      warnings: ['ENCODING_NOT_UTF8'],
    };
    await withTenant(TENANT_A, async (tx) => {
      await ctx.store.imports.patchMetadata(tx, importId, { profile });
    });
    const late = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/profile`,
      ...authed(ctx.tokens.alice),
    });
    expect(late.statusCode).toBe(200);
    expect(late.json().data.artifact_sha256).toBe(CSV_SHA);
  });
});

describe('POST /v1/imports/{id}/mapping', () => {
  it('stores a mapping revision and returns its hash', async () => {
    const { importId } = await driveImportToUploaded();
    await driveToMappingProposed(importId);
    const artifactId = await artifactIdOf(importId);
    const res = await postMapping(importId, artifactId);
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.revision).toBe(1);
    expect(data.mapping_hash).toMatch(/^[a-f0-9]{64}$/);
    expect((data.mapping_ir as { source: { artifact_id: string } }).source.artifact_id).toBe(artifactId);

    const status = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(status.json().data.state).toBe('REVIEW_REQUIRED');
    expect(status.json().data.current_mapping_revision).toBe(1);
  });

  it('rejects an IR for a different artifact with 400', async () => {
    const { importId } = await driveImportToUploaded();
    await driveToMappingProposed(importId);
    const revision = await jobRevision(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/mapping`,
      ...authed(ctx.tokens.alice),
      body: { mapping_ir: validIr(randomUUID()), expected_revision: revision },
      idempotencyKey: `map-bad-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a malformed IR with 400', async () => {
    const { importId, artifactId } = await driveImportToUploaded();
    await driveToMappingProposed(importId);
    const revision = await jobRevision(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/mapping`,
      ...authed(ctx.tokens.alice),
      body: {
        mapping_ir: { ...validIr(artifactId), fields: [] },
        expected_revision: revision,
      },
      idempotencyKey: `map-mal-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects a stale expected_revision with 409 VERSION_CONFLICT', async () => {
    const { importId, artifactId } = await driveImportToUploaded();
    await driveToMappingProposed(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/mapping`,
      ...authed(ctx.tokens.alice),
      body: { mapping_ir: validIr(artifactId), expected_revision: 999 },
      idempotencyKey: `map-stale-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('VERSION_CONFLICT');
  });

  it('rejects a wrong-state call with 409 INVALID_IMPORT_STATE', async () => {
    const { importId, artifactId } = await driveImportToUploaded();
    const revision = await jobRevision(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/mapping`,
      ...authed(ctx.tokens.alice),
      body: { mapping_ir: validIr(artifactId), expected_revision: revision },
      idempotencyKey: `map-state-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('INVALID_IMPORT_STATE');
  });
});

describe('POST /v1/imports/{id}/validate and GET validation', () => {
  it('moves the job to VALIDATING and enqueues validate', async () => {
    const { importId } = await driveImportToUploaded();
    await driveToMappingProposed(importId);
    const artifactId = await artifactIdOf(importId);
    await postMapping(importId, artifactId);

    const revision = await jobRevision(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/validate`,
      ...authed(ctx.tokens.alice),
      body: { expected_revision: revision, acknowledge_warnings: ['ENCODING_NOT_UTF8'] },
      idempotencyKey: `val-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.state).toBe('VALIDATING');

    const items = await queueItemsFor(importId);
    expect(items.some((item) => item.task === 'validate')).toBe(true);

    const acked = await withTenant(TENANT_A, async (tx) => {
      const job = await ctx.store.imports.getJob(tx, importId);
      return job?.metadata.acknowledged_warnings;
    });
    expect(acked).toEqual(['ENCODING_NOT_UTF8']);
  });

  it('returns the latest validation run', async () => {
    const { importId, mappingHash, validationHash } = await driveToAwaitingApproval();
    void mappingHash;
    void validationHash;
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/validation`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.status).toBe('VALID');
    expect(data.validation_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(data.parsed).toBe(2);
  });

  it('returns 404 before any validation run exists', async () => {
    const { importId } = await driveImportToUploaded();
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/validation`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(404);
  });
});

describe('POST /v1/imports/{id}/approve and execute', () => {
  it('approves and executes with a valid token', async () => {
    const { importId, mappingHash, validationHash } = await driveToAwaitingApproval();

    const approve = await approveImport(importId, mappingHash, validationHash);
    expect(approve.statusCode).toBe(200);
    const approval = approve.json().data as { approval_token: string; expires_at: string; id: string };
    expect(approval.approval_token.length).toBeGreaterThan(20);

    const status = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}`,
      ...authed(ctx.tokens.alice),
    });
    expect(status.json().data.state).toBe('APPROVED');

    const execute = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/execute`,
      ...authed(ctx.tokens.alice),
      body: { approval_token: approval.approval_token },
      idempotencyKey: `exe-${randomUUID()}`,
    });
    expect(execute.statusCode).toBe(200);
    expect(execute.json().data.state).toBe('IMPORTING');

    const items = await queueItemsFor(importId);
    expect(items.some((item) => item.task === 'execute')).toBe(true);
  });

  it('rejects approve with an old mapping_hash with 409', async () => {
    const { importId, validationHash } = await driveToAwaitingApproval();
    const res = await approveImport(importId, 'f'.repeat(64), validationHash);
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('VERSION_CONFLICT');
  });

  it('rejects approve with an old validation_hash with 409', async () => {
    const { importId, mappingHash } = await driveToAwaitingApproval();
    const res = await approveImport(importId, mappingHash, 'e'.repeat(64));
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('VERSION_CONFLICT');
  });

  it('rejects execute with an unknown token with 409', async () => {
    const { importId, mappingHash, validationHash } = await driveToAwaitingApproval();
    await approveImport(importId, mappingHash, validationHash);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/execute`,
      ...authed(ctx.tokens.alice),
      body: { approval_token: 'not-a-real-token' },
      idempotencyKey: `exe-bad-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(409);
  });

  it('rejects a second execute of a consumed token with 409', async () => {
    const { importId, mappingHash, validationHash } = await driveToAwaitingApproval();
    const approve = await approveImport(importId, mappingHash, validationHash);
    const token = (approve.json().data as { approval_token: string }).approval_token;
    const first = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/execute`,
      ...authed(ctx.tokens.alice),
      body: { approval_token: token },
      idempotencyKey: `exe-1-${randomUUID()}`,
    });
    expect(first.statusCode).toBe(200);
    const second = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/execute`,
      ...authed(ctx.tokens.alice),
      body: { approval_token: token },
      idempotencyKey: `exe-2-${randomUUID()}`,
    });
    expect(second.statusCode).toBe(409);
  });

  it('requires import:approve for approve and import:execute for execute', async () => {
    const { importId, mappingHash, validationHash } = await driveToAwaitingApproval();
    const approve = await approveImport(importId, mappingHash, validationHash, ctx.tokens.carol);
    expect(approve.statusCode).toBe(403);

    const good = await approveImport(importId, mappingHash, validationHash);
    const token = (good.json().data as { approval_token: string }).approval_token;
    const execute = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/execute`,
      ...authed(ctx.tokens.carol),
      body: { approval_token: token },
      idempotencyKey: `exe-cap-${randomUUID()}`,
    });
    expect(execute.statusCode).toBe(403);
  });
});

describe('POST /v1/imports/{id}/cancel', () => {
  it('cancels a non-running import', async () => {
    const { importId } = await driveImportToUploaded();
    const revision = await jobRevision(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/cancel`,
      ...authed(ctx.tokens.alice),
      body: { expected_revision: revision },
      idempotencyKey: `cxl-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.state).toBe('CANCELLED');
  });

  it('requests cancellation for a running import', async () => {
    const { importId, mappingHash, validationHash } = await driveToAwaitingApproval();
    const approve = await approveImport(importId, mappingHash, validationHash);
    const token = (approve.json().data as { approval_token: string }).approval_token;
    const execute = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/execute`,
      ...authed(ctx.tokens.alice),
      body: { approval_token: token },
      idempotencyKey: `exe-cxl-${randomUUID()}`,
    });
    expect(execute.statusCode).toBe(200);
    const revision = await jobRevision(importId);
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/cancel`,
      ...authed(ctx.tokens.alice),
      body: { expected_revision: revision },
      idempotencyKey: `cxl-run-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.state).toBe('CANCEL_REQUESTED');
  });

  it('rejects a stale expected_revision with 409', async () => {
    const { importId } = await driveImportToUploaded();
    const res = await call(ctx.app, {
      method: 'POST',
      path: `/v1/imports/${importId}/cancel`,
      ...authed(ctx.tokens.alice),
      body: { expected_revision: 0 },
      idempotencyKey: `cxl-stale-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('VERSION_CONFLICT');
  });
});

describe('GET /v1/imports/{id}/reconciliation and rejected-rows', () => {
  it('returns reconciliation counts', async () => {
    const { importId } = await driveImportToUploaded();
    await withTenant(TENANT_A, async (tx) => {
      await ctx.store.imports.insertStagingRows(tx, importId, [
        {
          table_key: 'contacts',
          row_number: 1,
          source_row_key: 'rk-1',
          payload: {},
          status: 'VALID',
          errors: [],
        },
      ]);
    });
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/reconciliation`,
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.import_id).toBe(importId);
    expect(data.complete).toBe(false);
  });

  it('pages rejected rows with a cursor', async () => {
    const { importId } = await driveImportToUploaded();
    const rows = Array.from({ length: 55 }, (_, index) => ({
      table_key: 'contacts',
      row_number: index + 1,
      source_row_key: `key-${index}`,
      payload: {},
      status: index % 2 === 0 ? ('REJECTED' as const) : ('QUARANTINED' as const),
      errors: [
        {
          table_key: 'contacts',
          row_number: index + 1,
          error_code: index % 2 === 0 ? 'DUPLICATE_KEY' : 'SCHEMA_VIOLATION',
          remediation: 'Fix the row and re-import',
        },
      ],
    }));
    await withTenant(TENANT_A, async (tx) => {
      await ctx.store.imports.insertStagingRows(tx, importId, rows);
    });

    const first = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/rejected-rows`,
      ...authed(ctx.tokens.alice),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json();
    expect(firstBody.data).toHaveLength(50);
    expect(firstBody.data[0].error_code).toBe('DUPLICATE_KEY');
    expect(firstBody.data[0].remediation).toBe('Fix the row and re-import');
    expect(firstBody.data[0].source_row_key).toBe('key-0');
    expect(firstBody.meta.next_cursor).toBeTruthy();

    const second = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${importId}/rejected-rows?cursor=${encodeURIComponent(firstBody.meta.next_cursor)}`,
      ...authed(ctx.tokens.alice),
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data).toHaveLength(5);
    expect(second.json().meta.next_cursor).toBeNull();
  });
});

describe('import routes auth and request id', () => {
  it('generates a request id when the inbound value is invalid', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: `/v1/imports/${randomUUID()}`,
      token: ctx.tokens.alice,
      workspace: TENANT_A,
      headers: { 'x-request-id': 'bad id!' },
    });
    expect(res.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.json().error.request_id).toBe(res.headers['x-request-id']);
  });
});
