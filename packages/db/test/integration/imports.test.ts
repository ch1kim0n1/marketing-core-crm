import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type {
  CompiledPlan,
  ImportJob,
  ImportJobMetadata,
  MappingIr,
  SourceArtifact,
  StagingRowInput,
  ValidationSummary,
} from '@bc/contracts';

import {
  createMemoryArtifactStore,
  createS3ArtifactStore,
  envOr,
} from '../../src/index.ts';
import { ctxFor, setupTestDb, type TenantFixture, type TestDb } from './helpers.ts';

// M3 import persistence tests. Runs as bc_runtime against a throwaway
// database created by setupTestDb; the superuser admin client is used only
// for queue lock manipulation and audit assertions.

let testDb: TestDb;

beforeAll(async () => {
  testDb = await setupTestDb();
}, 120_000);

afterAll(async () => {
  await testDb?.close();
});

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code} but the call succeeded`);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

interface ImportFixture {
  artifact: SourceArtifact;
  job: ImportJob;
}

async function createImport(
  fixture: TenantFixture,
  requestId: string,
  metadata: ImportJobMetadata = {},
): Promise<ImportFixture> {
  const { db } = testDb;
  const ctx = ctxFor(fixture, requestId);
  return db.uow.withTenant(ctx, async (tx) => {
    const artifact = await db.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256: sha256(`artifact-${requestId}`),
      uploaded_by: fixture.principalId,
      filename: `${requestId}.csv`,
      size_bytes: 128,
    });
    const job = await db.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: fixture.principalId,
      metadata,
    });
    return { artifact, job };
  });
}

function minimalIr(artifactId: string): MappingIr {
  return {
    version: '1',
    source: { artifact_id: artifactId, table: 'contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [
      {
        source: 'email',
        target: 'email',
        transform: 'identity',
      },
    ],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
  };
}

function minimalPlan(importId: string, mappingRevisionId: string, typeId: string): CompiledPlan {
  return {
    compiler_version: 'mapping-compiler/1',
    ir_sha256: sha256('ir'),
    artifact_sha256: sha256('artifact'),
    table: 'contacts',
    target_type_id: typeId,
    target_type_key: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
    unmapped_columns: [],
  };
}

function minimalSummary(): ValidationSummary {
  return {
    parsed: 0,
    valid: 0,
    quarantined: 0,
    skipped: 0,
    unresolved_relations: 0,
    warnings: [],
    warning_counts: {},
    errors: [],
    unmapped_columns: [],
  };
}

function stagingInput(tableKey: string, rowNumber: number, status: StagingRowInput['status']): StagingRowInput {
  return {
    table_key: tableKey,
    row_number: rowNumber,
    source_row_key: sha256(`${tableKey}:${rowNumber}`),
    payload: { source: { name: `row ${rowNumber}` }, data: { name: `row ${rowNumber}` } },
    status,
    errors: status === 'VALID' ? [] : [{ table_key: tableKey, row_number: rowNumber, error_code: 'SCHEMA_VIOLATION', remediation: 'Fix the value' }],
  };
}

describe('import job transitions', () => {
  it('applies an allowed transition, bumps job_revision and writes one audit row', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'trans-1', { correlation_id: 'corr-1' });
    expect(job.state).toBe('CREATED');
    expect(job.job_revision).toBe(0);

    const moved = await testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-1b'), (tx) =>
      testDb.db.imports.transition(tx, job.id, {
        from: 'CREATED',
        to: 'UPLOADING',
        expectedRevision: 0,
        actor: tenantA.principalId,
      }),
    );
    expect(moved.state).toBe('UPLOADING');
    expect(moved.job_revision).toBe(1);

    const { rows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND capability = 'import.transition' AND target_id = $2`,
      [tenantA.tenantId, job.id],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('merges metadataPatch without losing existing keys', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'trans-meta', { correlation_id: 'keep-me' });
    const moved = await testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-meta-b'), (tx) =>
      testDb.db.imports.transition(tx, job.id, {
        from: 'CREATED',
        to: 'UPLOADING',
        expectedRevision: 0,
        actor: tenantA.principalId,
        metadataPatch: { stage_progress: 0.25 },
      }),
    );
    expect(moved.metadata.correlation_id).toBe('keep-me');
    expect(moved.metadata.stage_progress).toBe(0.25);

    await testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-meta-c'), (tx) =>
      testDb.db.imports.patchMetadata(tx, job.id, { acknowledged_warnings: ['ENCODING_NOT_UTF8'] }),
    );
    const after = await testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-meta-d'), (tx) =>
      testDb.db.imports.getJob(tx, job.id),
    );
    expect(after?.job_revision).toBe(1);
    expect(after?.metadata.acknowledged_warnings).toEqual(['ENCODING_NOT_UTF8']);
    expect(after?.metadata.correlation_id).toBe('keep-me');
  });

  it('rejects a stale expectedRevision with VERSION_CONFLICT and writes no audit row', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'trans-stale');
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-stale-a'), (tx) =>
      testDb.db.imports.transition(tx, job.id, {
        from: 'CREATED',
        to: 'UPLOADING',
        expectedRevision: 0,
        actor: tenantA.principalId,
      }),
    );
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-stale-b'), (tx) =>
        testDb.db.imports.transition(tx, job.id, {
          from: 'UPLOADING',
          to: 'UPLOADED',
          expectedRevision: 0,
          actor: tenantA.principalId,
        }),
      ),
      'VERSION_CONFLICT',
    );
    const { rows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND capability = 'import.transition' AND target_id = $2`,
      [tenantA.tenantId, job.id],
    );
    expect(rows[0]?.n).toBe('1');
  });

  it('rejects a disallowed step with INVALID_IMPORT_STATE', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'trans-bad');
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-bad-a'), (tx) =>
        testDb.db.imports.transition(tx, job.id, {
          from: 'CREATED',
          to: 'COMPLETE',
          expectedRevision: 0,
          actor: tenantA.principalId,
        }),
      ),
      'INVALID_IMPORT_STATE',
    );
    const after = await testDb.db.uow.withTenant(ctxFor(tenantA, 'trans-bad-b'), (tx) =>
      testDb.db.imports.getJob(tx, job.id),
    );
    expect(after?.state).toBe('CREATED');
    expect(after?.job_revision).toBe(0);
  });

  it('hides another tenant job as NOT_FOUND', async () => {
    const { tenantA, tenantB } = testDb;
    const { job } = await createImport(tenantA, 'trans-x');
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantB, 'trans-x-b'), (tx) =>
        testDb.db.imports.transition(tx, job.id, {
          from: 'CREATED',
          to: 'UPLOADING',
          expectedRevision: 0,
          actor: tenantB.principalId,
        }),
      ),
      'NOT_FOUND',
    );
    const hidden = await testDb.db.uow.withTenant(ctxFor(tenantB, 'trans-x-c'), (tx) =>
      testDb.db.imports.getJob(tx, job.id),
    );
    expect(hidden).toBeNull();
  });
});

describe('staging rows', () => {
  it('inserts idempotently on source_row_key and returns rows in input order', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'stage-1');
    const inputs = [
      stagingInput('contacts', 2, 'VALID'),
      stagingInput('contacts', 1, 'QUARANTINED'),
      stagingInput('contacts', 3, 'VALID'),
    ];
    const first = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-1a'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, inputs),
    );
    expect(first.map((row) => row.row_number)).toEqual([2, 1, 3]);
    expect(first.every((row) => typeof row.id === 'string')).toBe(true);

    const second = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-1b'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, inputs),
    );
    expect(second.map((row) => row.id)).toEqual(first.map((row) => row.id));

    const { rows } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.staging_rows WHERE import_id = $1',
      [job.id],
    );
    expect(rows[0]?.n).toBe('3');
  });

  it('lists valid rows ordered and marks rows imported', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'stage-2');
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-2a'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [
        stagingInput('t', 5, 'VALID'),
        stagingInput('t', 1, 'VALID'),
        stagingInput('t', 3, 'REJECTED'),
      ]),
    );
    const valid = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-2b'), (tx) =>
      testDb.db.imports.listValidRows(tx, job.id, 10),
    );
    expect(valid.map((row) => row.row_number)).toEqual([1, 5]);

    await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-2c'), (tx) =>
      testDb.db.imports.markRowImported(tx, valid[0]!.id),
    );
    const after = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-2d'), (tx) =>
      testDb.db.imports.listValidRows(tx, job.id, 10),
    );
    expect(after.map((row) => row.row_number)).toEqual([5]);
  });

  it('paginates rejected rows with an opaque keyset cursor', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'stage-3');
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-3a'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [
        stagingInput('beta', 1, 'REJECTED'),
        stagingInput('alpha', 2, 'QUARANTINED'),
        stagingInput('beta', 3, 'QUARANTINED'),
        stagingInput('gamma', 4, 'VALID'),
      ]),
    );
    const page1 = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-3b'), (tx) =>
      testDb.db.imports.listRejectedRows(tx, job.id, { limit: 2 }),
    );
    expect(page1.items.map((row) => `${row.table_key}:${row.row_number}`)).toEqual([
      'alpha:2',
      'beta:1',
    ]);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-3c'), (tx) =>
      testDb.db.imports.listRejectedRows(tx, job.id, { limit: 2, cursor: page1.nextCursor! }),
    );
    expect(page2.items.map((row) => `${row.table_key}:${row.row_number}`)).toEqual(['beta:3']);
    expect(page2.nextCursor).toBeNull();
  });

  it('allows clearStaging before importing and rejects it once importing', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'stage-4');
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-4a'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [stagingInput('t', 1, 'VALID')]),
    );
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-4b'), (tx) =>
      testDb.db.imports.clearStaging(tx, job.id),
    );
    const remaining = await testDb.db.uow.withTenant(ctxFor(tenantA, 'stage-4c'), (tx) =>
      testDb.db.imports.listValidRows(tx, job.id, 10),
    );
    expect(remaining).toEqual([]);

    // Walk the job to IMPORTING through allowed transitions, then clear must fail.
    const ctx = ctxFor(tenantA, 'stage-4d');
    const path: Array<[string, string]> = [
      ['CREATED', 'UPLOADING'],
      ['UPLOADING', 'UPLOADED'],
      ['UPLOADED', 'SCANNING'],
      ['SCANNING', 'PROFILED'],
      ['PROFILED', 'MAPPING_PROPOSED'],
      ['MAPPING_PROPOSED', 'REVIEW_REQUIRED'],
      ['REVIEW_REQUIRED', 'VALIDATING'],
      ['VALIDATING', 'VALIDATED'],
      ['VALIDATED', 'AWAITING_APPROVAL'],
      ['AWAITING_APPROVAL', 'APPROVED'],
      ['APPROVED', 'IMPORTING'],
    ];
    let revision = 0;
    for (const [from, to] of path) {
      const moved = await testDb.db.uow.withTenant(ctxFor(tenantA, `stage-4-${to}`), (tx) =>
        testDb.db.imports.transition(tx, job.id, {
          from: from as never,
          to: to as never,
          expectedRevision: revision,
          actor: tenantA.principalId,
        }),
      );
      revision = moved.job_revision;
    }
    await expectDomainError(
      testDb.db.uow.withTenant(ctx, (tx) => testDb.db.imports.clearStaging(tx, job.id)),
      'INVALID_IMPORT_STATE',
    );
  });
});

describe('mapping, plans, validation and approvals', () => {
  it('versions mapping revisions and serves the current one', async () => {
    const { tenantA } = testDb;
    const { artifact, job } = await createImport(tenantA, 'map-1');
    const first = await testDb.db.uow.withTenant(ctxFor(tenantA, 'map-1a'), (tx) =>
      testDb.db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('ir-1'),
        created_by: tenantA.principalId,
      }),
    );
    expect(first.revision).toBe(1);
    const second = await testDb.db.uow.withTenant(ctxFor(tenantA, 'map-1b'), (tx) =>
      testDb.db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('ir-2'),
        created_by: tenantA.principalId,
      }),
    );
    expect(second.revision).toBe(2);
    const current = await testDb.db.uow.withTenant(ctxFor(tenantA, 'map-1c'), (tx) =>
      testDb.db.imports.getCurrentMapping(tx, job.id),
    );
    expect(current?.id).toBe(second.id);
    expect(current?.ir_sha256).toBe(sha256('ir-2'));
  });

  it('saves and reads compiled plans and the latest validation run', async () => {
    const { tenantA } = testDb;
    const { artifact, job } = await createImport(tenantA, 'plan-1');
    const mapping = await testDb.db.uow.withTenant(ctxFor(tenantA, 'plan-1a'), (tx) =>
      testDb.db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('ir'),
        created_by: tenantA.principalId,
      }),
    );
    const plan = await testDb.db.uow.withTenant(ctxFor(tenantA, 'plan-1b'), (tx) =>
      testDb.db.imports.saveCompiledPlan(tx, {
        import_id: job.id,
        mapping_revision_id: mapping.id,
        compiler_version: 'mapping-compiler/1',
        compiled_sha256: sha256('compiled'),
        artifact_sha256: artifact.sha256,
        target_type_id: tenantA.typeIds.contact,
        compiled_json: minimalPlan(job.id, mapping.id, tenantA.typeIds.contact),
      }),
    );
    expect(plan.compiled_sha256).toBe(sha256('compiled'));

    const run1 = await testDb.db.uow.withTenant(ctxFor(tenantA, 'plan-1c'), (tx) =>
      testDb.db.imports.saveValidationRun(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_sha256: sha256('v1'),
        status: 'WARNINGS',
        summary: { ...minimalSummary(), parsed: 4, warnings: ['FORMULA_LIKE_VALUE'] },
      }),
    );
    expect(run1.status).toBe('WARNINGS');
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'plan-1d'), (tx) =>
      testDb.db.imports.saveValidationRun(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_sha256: sha256('v2'),
        status: 'VALID',
        summary: minimalSummary(),
      }),
    );
    const latest = await testDb.db.uow.withTenant(ctxFor(tenantA, 'plan-1e'), (tx) =>
      testDb.db.imports.getLatestValidationRun(tx, job.id),
    );
    expect(latest?.status).toBe('VALID');
    expect(latest?.validation_sha256).toBe(sha256('v2'));
  });

  it('stores only the token hash and hides expired, consumed or wrong-hash approvals', async () => {
    const { tenantA } = testDb;
    const { artifact, job } = await createImport(tenantA, 'appr-1');
    const mapping = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1a'), (tx) =>
      testDb.db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('ir'),
        created_by: tenantA.principalId,
      }),
    );
    const plan = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1b'), (tx) =>
      testDb.db.imports.saveCompiledPlan(tx, {
        import_id: job.id,
        mapping_revision_id: mapping.id,
        compiler_version: 'mapping-compiler/1',
        compiled_sha256: sha256('compiled'),
        artifact_sha256: artifact.sha256,
        target_type_id: tenantA.typeIds.contact,
        compiled_json: minimalPlan(job.id, mapping.id, tenantA.typeIds.contact),
      }),
    );
    const run = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1c'), (tx) =>
      testDb.db.imports.saveValidationRun(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_sha256: sha256('v'),
        status: 'VALID',
        summary: minimalSummary(),
      }),
    );

    const tokenHash = sha256('raw-token-1');
    const approval = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1d'), (tx) =>
      testDb.db.imports.createApproval(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_run_id: run.id,
        approved_by: tenantA.principalId,
        mapping_sha256: sha256('m'),
        validation_sha256: sha256('v'),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        token_sha256: tokenHash,
      }),
    );
    expect(approval.consumed_at).toBeNull();

    const found = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1e'), (tx) =>
      testDb.db.imports.findUsableApproval(tx, job.id, tokenHash),
    );
    expect(found?.id).toBe(approval.id);

    const wrongHash = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1f'), (tx) =>
      testDb.db.imports.findUsableApproval(tx, job.id, sha256('other')),
    );
    expect(wrongHash).toBeNull();

    await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1g'), (tx) =>
      testDb.db.imports.consumeApproval(tx, approval.id),
    );
    const consumed = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1h'), (tx) =>
      testDb.db.imports.findUsableApproval(tx, job.id, tokenHash),
    );
    expect(consumed).toBeNull();

    // Expired approval is invisible even before consumption.
    const expired = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1i'), (tx) =>
      testDb.db.imports.createApproval(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_run_id: run.id,
        approved_by: tenantA.principalId,
        mapping_sha256: sha256('m'),
        validation_sha256: sha256('v'),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
        token_sha256: sha256('expired-token'),
      }),
    );
    const expiredFound = await testDb.db.uow.withTenant(ctxFor(tenantA, 'appr-1j'), (tx) =>
      testDb.db.imports.findUsableApproval(tx, job.id, sha256('expired-token')),
    );
    expect(expiredFound).toBeNull();
    expect(expired.id).not.toBe(approval.id);
  });
});

describe('relation intents, lineage, batches and reconciliation', () => {
  it('tracks intents through pending and resolved states', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'intent-1');
    const rows = await testDb.db.uow.withTenant(ctxFor(tenantA, 'intent-1a'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [stagingInput('contacts', 1, 'VALID')]),
    );
    const stagingRowId = rows[0]!.id;

    await testDb.db.uow.withTenant(ctxFor(tenantA, 'intent-1b'), (tx) =>
      testDb.db.imports.insertRelationIntents(tx, job.id, [
        {
          staging_row_id: stagingRowId,
          relation_type_key: 'contact_company',
          target_type_key: 'company',
          lookup_field: 'external_id',
          lookup_value: 'acme-1',
          on_missing: 'quarantine',
        },
      ]),
    );
    const pending = await testDb.db.uow.withTenant(ctxFor(tenantA, 'intent-1c'), (tx) =>
      testDb.db.imports.listPendingRelationIntents(tx, job.id, 10),
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.lookup_value).toBe('acme-1');

    const relationType = await testDb.db.uow.withTenant(ctxFor(tenantA, 'intent-1d'), (tx) =>
      testDb.db.imports.getRelationTypeByKey(tx, 'contact_company'),
    );
    expect(relationType?.key).toBe('contact_company');

    await testDb.db.uow.withTenant(ctxFor(tenantA, 'intent-1e'), (tx) =>
      testDb.db.imports.resolveRelationIntent(tx, pending[0]!.id, {
        status: 'QUARANTINED',
        error_code: 'MISSING_RELATION_TARGET',
      }),
    );
    const after = await testDb.db.uow.withTenant(ctxFor(tenantA, 'intent-1f'), (tx) =>
      testDb.db.imports.listPendingRelationIntents(tx, job.id, 10),
    );
    expect(after).toEqual([]);
  });

  it('writes lineage once per staging row and finds the object on retry', async () => {
    const { tenantA } = testDb;
    const { artifact, job } = await createImport(tenantA, 'lineage-1');
    const mapping = await testDb.db.uow.withTenant(ctxFor(tenantA, 'lineage-1a'), (tx) =>
      testDb.db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('ir'),
        created_by: tenantA.principalId,
      }),
    );
    const rows = await testDb.db.uow.withTenant(ctxFor(tenantA, 'lineage-1b'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [stagingInput('contacts', 1, 'VALID')]),
    );
    const stagingRow = rows[0]!;

    const object = await testDb.db.uow.withTenant(ctxFor(tenantA, 'lineage-1c'), (tx) =>
      testDb.db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { name: 'Lineage Contact' },
        source_ref: { import_id: job.id, table_key: 'contacts', row_number: 1 },
      }),
    );

    const lineageInput = {
      import_id: job.id,
      staging_row_id: stagingRow.id,
      object_id: object.id,
      mapping_revision_id: mapping.id,
      field_sources: { name: 'contacts.name' },
    };
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'lineage-1d'), (tx) =>
      testDb.db.imports.insertLineage(tx, lineageInput),
    );
    await expect(
      testDb.db.uow.withTenant(ctxFor(tenantA, 'lineage-1e'), (tx) =>
        testDb.db.imports.insertLineage(tx, lineageInput),
      ),
    ).rejects.toThrow(/duplicate key|unique/i);

    const found = await testDb.db.uow.withTenant(ctxFor(tenantA, 'lineage-1f'), (tx) =>
      testDb.db.imports.findLineageObject(tx, stagingRow.id),
    );
    expect(found).toBe(object.id);
  });

  it('upserts batch state and reconciles counts', async () => {
    const { tenantA } = testDb;
    const { job } = await createImport(tenantA, 'recon-1');
    const rows = await testDb.db.uow.withTenant(ctxFor(tenantA, 'recon-1a'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [
        stagingInput('t', 1, 'VALID'),
        stagingInput('t', 2, 'VALID'),
        stagingInput('t', 3, 'REJECTED'),
        stagingInput('t', 4, 'QUARANTINED'),
        stagingInput('t', 5, 'SKIPPED'),
      ]),
    );
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'recon-1b'), (tx) =>
      testDb.db.imports.markRowImported(tx, rows[0]!.id),
    );
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'recon-1c'), (tx) =>
      testDb.db.imports.setBatchState(tx, job.id, 0, 'COMMITTED', 2),
    );
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'recon-1d'), (tx) =>
      testDb.db.imports.setBatchState(tx, job.id, 0, 'FAILED', 2),
    );

    const counts = await testDb.db.uow.withTenant(ctxFor(tenantA, 'recon-1e'), (tx) =>
      testDb.db.imports.reconcile(tx, job.id),
    );
    expect(counts).toEqual({
      parsed: 5,
      imported: 1,
      quarantined: 2,
      explicitly_skipped: 1,
      relations_created: 0,
      unresolved_relations: 0,
      undisposed: 1,
    });

    const { rows: batchRows } = await testDb.admin.query<{ state: string; row_count: number }>(
      'SELECT state, row_count FROM public.import_batches WHERE import_id = $1 AND batch_number = 0',
      [job.id],
    );
    expect(batchRows[0]).toEqual({ state: 'FAILED', row_count: 2 });
  });
});

describe('tenant isolation for import data', () => {
  it('hides jobs, staging, intents, plans, runs and approvals across tenants', async () => {
    const { tenantA, tenantB } = testDb;
    const { artifact, job } = await createImport(tenantA, 'iso-1');
    const mapping = await testDb.db.uow.withTenant(ctxFor(tenantA, 'iso-1a'), (tx) =>
      testDb.db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('ir'),
        created_by: tenantA.principalId,
      }),
    );
    const plan = await testDb.db.uow.withTenant(ctxFor(tenantA, 'iso-1b'), (tx) =>
      testDb.db.imports.saveCompiledPlan(tx, {
        import_id: job.id,
        mapping_revision_id: mapping.id,
        compiler_version: 'mapping-compiler/1',
        compiled_sha256: sha256('compiled'),
        artifact_sha256: artifact.sha256,
        target_type_id: tenantA.typeIds.contact,
        compiled_json: minimalPlan(job.id, mapping.id, tenantA.typeIds.contact),
      }),
    );
    const run = await testDb.db.uow.withTenant(ctxFor(tenantA, 'iso-1c'), (tx) =>
      testDb.db.imports.saveValidationRun(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_sha256: sha256('v'),
        status: 'VALID',
        summary: minimalSummary(),
      }),
    );
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'iso-1d'), (tx) =>
      testDb.db.imports.createApproval(tx, {
        import_id: job.id,
        compiled_plan_id: plan.id,
        validation_run_id: run.id,
        approved_by: tenantA.principalId,
        mapping_sha256: sha256('m'),
        validation_sha256: sha256('v'),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
        token_sha256: sha256('iso-token'),
      }),
    );
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'iso-1e'), (tx) =>
      testDb.db.imports.insertStagingRows(tx, job.id, [stagingInput('t', 1, 'VALID')]),
    );

    const ctxB = ctxFor(tenantB, 'iso-b');
    const results = await testDb.db.uow.withTenant(ctxB, async (tx) => ({
      job: await testDb.db.imports.getJob(tx, job.id),
      artifact: await testDb.db.imports.getArtifact(tx, artifact.id),
      mapping: await testDb.db.imports.getCurrentMapping(tx, job.id),
      plan: await testDb.db.imports.getCompiledPlan(tx, plan.id),
      run: await testDb.db.imports.getLatestValidationRun(tx, job.id),
      approval: await testDb.db.imports.findUsableApproval(tx, job.id, sha256('iso-token')),
      valid: await testDb.db.imports.listValidRows(tx, job.id, 10),
      intents: await testDb.db.imports.listPendingRelationIntents(tx, job.id, 10),
      rejected: await testDb.db.imports.listRejectedRows(tx, job.id, {}),
      counts: await testDb.db.imports.reconcile(tx, job.id),
    }));
    expect(results.job).toBeNull();
    expect(results.artifact).toBeNull();
    expect(results.mapping).toBeNull();
    expect(results.plan).toBeNull();
    expect(results.run).toBeNull();
    expect(results.approval).toBeNull();
    expect(results.valid).toEqual([]);
    expect(results.intents).toEqual([]);
    expect(results.rejected.items).toEqual([]);
    expect(results.counts.parsed).toBe(0);
  });
});

describe('import queue', () => {
  async function enqueueJob(fixture: TenantFixture, task: 'profile' | 'validate' | 'execute' | 'cancel', requestId: string) {
    const { job } = await createImport(fixture, requestId);
    await testDb.db.uow.withTenant(ctxFor(fixture, `${requestId}-enq`), (tx) =>
      testDb.db.queue.enqueue(tx, {
        import_id: job.id,
        task,
        principal_id: fixture.principalId,
        correlation_id: `corr-${requestId}`,
      }),
    );
    return job;
  }

  it('claims distinct items concurrently and hides locked items until lease expiry', async () => {
    const { tenantA } = testDb;
    const jobA = await enqueueJob(tenantA, 'profile', 'q-1');
    const jobB = await enqueueJob(tenantA, 'validate', 'q-2');

    // Any two of the three concurrent claims win; the third sees both rows
    // locked and returns null. Completion order is not guaranteed.
    const results = await Promise.all([
      testDb.db.queue.claim(3600),
      testDb.db.queue.claim(3600),
      testDb.db.queue.claim(3600),
    ]);
    const claimed = results.filter((item) => item !== null);
    expect(claimed).toHaveLength(2);
    expect(results.filter((item) => item === null)).toHaveLength(1);
    expect(new Set(claimed.map((item) => item.import_id)).size).toBe(2);
    expect([jobA.id, jobB.id]).toContain(claimed[0]!.import_id);
    expect([jobA.id, jobB.id]).toContain(claimed[1]!.import_id);
    expect(claimed.every((item) => item.attempts === 1)).toBe(true);
    expect(claimed.every((item) => item.tenant_id === tenantA.tenantId)).toBe(true);

    // Expire the leases; the next claim returns one of the items again.
    await testDb.admin.query(
      `UPDATE worker_private.import_queue SET locked_until = now() - interval '1 second'`,
    );
    const reclaim = await testDb.db.queue.claim(3600);
    expect(reclaim).not.toBeNull();
    expect(reclaim!.attempts).toBe(2);
    await testDb.db.queue.complete(reclaim!.import_id, reclaim!.task);
    const other = claimed.find((item) => item.import_id !== reclaim!.import_id)!;
    await testDb.db.queue.complete(other.import_id, other.task);
  });

  it('upserts by import_id so the newest task wins', async () => {
    const { tenantA } = testDb;
    const job = await enqueueJob(tenantA, 'profile', 'q-3');
    await testDb.db.uow.withTenant(ctxFor(tenantA, 'q-3b'), (tx) =>
      testDb.db.queue.enqueue(tx, {
        import_id: job.id,
        task: 'validate',
        principal_id: tenantA.principalId,
        correlation_id: 'corr-q-3-new',
      }),
    );
    const item = await testDb.db.queue.claim(3600);
    expect(item?.import_id).toBe(job.id);
    expect(item?.task).toBe('validate');
    expect(item?.correlation_id).toBe('corr-q-3-new');
    expect(item?.attempts).toBe(1);
    await testDb.db.queue.complete(job.id, 'validate');
  });

  it('keeps the item when complete() is called with a stale task', async () => {
    const { tenantA } = testDb;
    const job = await enqueueJob(tenantA, 'profile', 'q-4');
    const claimed = await testDb.db.queue.claim(3600);
    expect(claimed?.task).toBe('profile');
    await testDb.db.queue.complete(job.id, 'execute');
    await testDb.admin.query(
      'UPDATE worker_private.import_queue SET locked_until = now() - interval \'1 second\' WHERE import_id = $1',
      [job.id],
    );
    const again = await testDb.db.queue.claim(3600);
    expect(again?.import_id).toBe(job.id);
    expect(again?.task).toBe('profile');
    await testDb.db.queue.complete(job.id, 'profile');
  });

  it('retryLater clears the lock, delays availability and stores last_error', async () => {
    const { tenantA } = testDb;
    const job = await enqueueJob(tenantA, 'execute', 'q-5');
    const claimed = await testDb.db.queue.claim(3600);
    expect(claimed?.import_id).toBe(job.id);
    await testDb.db.queue.retryLater(job.id, 0, 'worker boom');

    const immediate = await testDb.db.queue.claim(3600);
    expect(immediate?.import_id).toBe(job.id);
    expect(immediate?.attempts).toBe(2);

    const { rows } = await testDb.admin.query<{ last_error: string | null }>(
      'SELECT last_error FROM worker_private.import_queue WHERE import_id = $1',
      [job.id],
    );
    expect(rows[0]?.last_error).toBe('worker boom');
    await testDb.db.queue.complete(job.id, 'execute');
  });
});

describe('artifact stores', () => {
  it('memory artifact store round trips bytes', async () => {
    const store = createMemoryArtifactStore();
    const bytes = new TextEncoder().encode('synthetic artifact body');
    const key = `test/${randomUUID()}/raw`;
    expect(await store.head(key)).toBeNull();
    await store.put(key, bytes);
    expect(await store.head(key)).toEqual({ size: bytes.byteLength });

    const chunks: Uint8Array[] = [];
    for await (const chunk of store.read(key)) chunks.push(chunk);
    expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')).toBe(
      'synthetic artifact body',
    );

    const missing: Uint8Array[] = [];
    for await (const chunk of store.read(`test/${randomUUID()}/raw`)) missing.push(chunk);
    expect(missing).toEqual([]);

    const upload = await store.createUploadUrl(key, 60);
    expect(upload.url).toContain(encodeURIComponent(key));
    expect(Date.parse(upload.expires_at)).toBeGreaterThan(Date.now());

    const download = await store.createDownloadUrl(key, 60);
    expect(decodeURIComponent(download.url)).toContain(key);
    expect(Date.parse(download.expires_at)).toBeGreaterThan(Date.now());
  });

  const s3EndpointSet = process.env.S3_ENDPOINT !== undefined;
  it.runIf(s3EndpointSet)(
    'S3 artifact store round trips against MinIO (skipped when S3_ENDPOINT is unset)',
    async () => {
      const store = createS3ArtifactStore({
        endpoint: envOr('S3_ENDPOINT'),
        bucket: envOr('S3_BUCKET'),
        region: envOr('S3_REGION'),
        accessKeyId: envOr('S3_ACCESS_KEY_ID'),
        secretAccessKey: envOr('S3_SECRET_ACCESS_KEY'),
        forcePathStyle: true,
      });
      const bytes = new TextEncoder().encode(`s3 roundtrip ${randomUUID()}`);
      const key = `test/${randomUUID()}/raw`;
      expect(await store.head(key)).toBeNull();
      await store.put(key, bytes);
      expect(await store.head(key)).toEqual({ size: bytes.byteLength });

      const chunks: Uint8Array[] = [];
      for await (const chunk of store.read(key)) chunks.push(chunk);
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      expect(total).toBe(bytes.byteLength);
      expect(Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8')).toBe(
        new TextDecoder().decode(bytes),
      );

      const upload = await store.createUploadUrl(key, 60);
      expect(upload.url).toContain(envOr('S3_BUCKET'));
      expect(Date.parse(upload.expires_at)).toBeGreaterThan(Date.now());

      const download = await store.createDownloadUrl(key, 60);
      expect(download.url).toContain(envOr('S3_BUCKET'));
      expect(Date.parse(download.expires_at)).toBeGreaterThan(Date.now());
      const response = await fetch(download.url);
      expect(response.status).toBe(200);
      const downloaded = new Uint8Array(await response.arrayBuffer());
      expect(Buffer.from(downloaded).toString('utf8')).toBe(new TextDecoder().decode(bytes));
    },
    30_000,
  );
});
