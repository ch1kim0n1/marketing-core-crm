import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadFixture } from '../harness/fixtures.ts';
import {
  approveOf,
  clearQueueBackoff,
  committedBatchCount,
  createImportHarness,
  drainWorker,
  expectDispositionSum,
  expectLineagePerObject,
  executeOf,
  fixtureFile,
  importJobRow,
  objectsOfType,
  postMapping,
  postValidate,
  reconciliationOf,
  stagingRowsOf,
  startImport,
  statusOf,
  validationOf,
  type ImportHarness,
  type ImportSession,
  type UploadFile,
} from '../harness/imports.ts';
import { field, ir } from './irs.ts';

// F08: 25 rows at batch size 10. The worker is killed through the
// afterBatchCommit seam, a second worker resumes the same queue item, and the
// import must still land exactly 25 objects with no duplicate lineage.

const BATCH_SIZE = 10;

interface F08Expected {
  readonly source_rows: number;
  readonly batches: number;
  readonly objects_imported: number;
  readonly quarantined_rows: number;
  readonly explicitly_skipped_rows: number;
  readonly duplicate_objects: number;
  readonly final_job_state: string;
}

let h: ImportHarness;
let expected: F08Expected;
let file: UploadFile;

// The crash seam is harness-wide, so tests arm it per import: the hook only
// throws for the armed import id and batch number.
let crash: { importId: string; batch: number } | null = null;
let crashBatch = 2;

function f08Ir(artifactId: string) {
  return ir({
    artifactId,
    table: 'f08_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
  });
}

beforeAll(async () => {
  const fixture = await loadFixture('f08');
  expected = fixture.expected as F08Expected;
  file = fixtureFile(fixture, 'f08_contacts.csv');
  h = await createImportHarness({
    slugs: ['f08', 'f08-early'],
    batchSize: BATCH_SIZE,
    workerHooks: {
      afterBatchCommit: async (importId, batchNumber) => {
        if (crash !== null && importId === crash.importId && batchNumber === crash.batch) {
          throw new Error(`simulated crash after batch ${batchNumber}`);
        }
      },
    },
  });
});

afterAll(async () => {
  crash = null;
  await h.close();
});

// Drives upload through execute, lets the armed crash fire inside the worker,
// then returns with the job still IMPORTING and the queue item in retry
// backoff. The caller clears the backoff and resumes with a fresh worker.
async function driveToCrash(s: ImportSession): Promise<string> {
  const created = await startImport(h, s, file);
  crash = { importId: created.importId, batch: crashBatch };
  const mapping = await postMapping(h, s, created.importId, f08Ir(created.artifactId));
  await postValidate(h, s, created.importId);
  await drainWorker(h.worker);
  const validation = await validationOf(h, s, created.importId);
  expect(validation.status).toBe('VALID');
  expect(validation.parsed).toBe(expected.source_rows);
  const approval = await approveOf(h, s, created.importId, {
    mappingHash: mapping.mapping_hash,
    validationHash: validation.validation_hash,
  });
  const execution = await executeOf(h, s, created.importId, approval.approval_token);
  expect(execution.statusCode).toBe(200);
  await drainWorker(h.worker);
  return created.importId;
}

async function assertFinalState(s: ImportSession, importId: string): Promise<void> {
  const status = await statusOf(h, s, importId);
  expect(status.state).toBe(expected.final_job_state);

  const objects = await objectsOfType(h, s, 'contact');
  expect(objects).toHaveLength(expected.objects_imported);
  const emails = new Set(objects.map((object) => object.data.email));
  expect(emails.size).toBe(expected.objects_imported);
  for (const object of objects) {
    expect(object.source_ref?.import_id).toBe(importId);
  }

  expect(await committedBatchCount(h, s.tenant.tenantId, importId)).toBe(expected.batches);

  const reconciliation = await reconciliationOf(h, s, importId);
  expectDispositionSum(reconciliation);
  expect(reconciliation.parsed).toBe(expected.source_rows);
  expect(reconciliation.imported).toBe(expected.objects_imported);
  expect(reconciliation.quarantined).toBe(expected.quarantined_rows);
  expect(reconciliation.explicitly_skipped).toBe(expected.explicitly_skipped_rows);
  expect(reconciliation.complete).toBe(true);

  const staging = await stagingRowsOf(h, s.tenant.tenantId, importId);
  expect(staging).toHaveLength(expected.source_rows);
  expect(staging.every((row) => row.validation_status === 'IMPORTED')).toBe(true);

  await expectLineagePerObject(h, s.tenant.tenantId, importId, expected.objects_imported);

  const job = await importJobRow(h, s.tenant.tenantId, importId);
  expect(job.state).toBe(expected.final_job_state);
}

describe('F08 crash resume at batch size 10', () => {
  it('resumes after a crash following batch 2 to exactly 25 objects', async () => {
    const s = h.session('f08');
    crashBatch = 2;
    const importId = await driveToCrash(s);

    // The crash left two committed batches and the job mid-IMPORTING.
    expect((await statusOf(h, s, importId)).state).toBe('IMPORTING');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(crashBatch * BATCH_SIZE);
    expect(await committedBatchCount(h, s.tenant.tenantId, importId)).toBe(2);

    await clearQueueBackoff(h, importId);
    const resumed = h.spawnWorker();
    expect(await resumed.runOnce()).toBe(true);
    await drainWorker(resumed);
    crash = null;

    await assertFinalState(s, importId);
  });

  it('resumes from an earlier checkpoint with identical final counts', async () => {
    const s = h.session('f08-early');
    crashBatch = 1;
    const importId = await driveToCrash(s);

    expect((await statusOf(h, s, importId)).state).toBe('IMPORTING');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(BATCH_SIZE);
    expect(await committedBatchCount(h, s.tenant.tenantId, importId)).toBe(1);

    await clearQueueBackoff(h, importId);
    const resumed = h.spawnWorker();
    expect(await resumed.runOnce()).toBe(true);
    await drainWorker(resumed);
    crash = null;

    await assertFinalState(s, importId);
  });
});
