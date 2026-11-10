import { createHash } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { PARSER_VERSION } from '../../../packages/migration-core/src/index.ts';
import { loadFixture } from '../harness/fixtures.ts';
import {
  approveOf,
  clearQueueBackoff,
  committedBatchCount,
  createImportHarness,
  drainWorker,
  enqueueTask,
  expectDispositionSum,
  expectLineagePerObject,
  executeOf,
  fixtureFile,
  objectsOfType,
  postMapping,
  postValidate,
  profileOf,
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

// Restart and replay evidence for the G1 gate: duplicate queue deliveries must
// not change hashes or counts, an idempotent execute retry returns the stored
// response, and a worker killed mid-execute resumes without duplicating rows.

const BATCH_SIZE = 10;

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

const RR_CSV_A =
  'Full Name,Email\n' +
  'Rae Replay,rae.replay@example.com\n' +
  'Rob Replay,rob.replay@example.com\n';

const RR_CSV_B =
  'Full Name,Email\n' +
  'Sam Second,sam.second@example.com\n' +
  'Tess Third,tess.third@example.com\n';

function rrIr(table: string, artifactId: string) {
  return ir({
    artifactId,
    table,
    targetType: 'contact',
    key: ['email'],
    fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
  });
}

function rrFile(name: string, csv: string): UploadFile {
  const bytes = new TextEncoder().encode(csv);
  return { bytes, filename: name, sha256: sha256Hex(bytes) };
}

let h: ImportHarness;
let f08File: UploadFile;

// Crash seam for the F08 replay case, armed per import like in f08.test.ts.
let crash: { importId: string; batch: number } | null = null;

beforeAll(async () => {
  const f08 = await loadFixture('f08');
  f08File = fixtureFile(f08, 'f08_contacts.csv');
  h = await createImportHarness({
    slugs: ['f01-replay', 'f01-replay-b', 'f08-replay'],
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

function f08Ir(artifactId: string) {
  return ir({
    artifactId,
    table: 'f08_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [field('Full Name', 'name'), field('Email', 'email', 'trim_lower')],
  });
}

async function mappingRevisionCount(s: ImportSession, importId: string): Promise<number> {
  const { rows } = await h.db.asTenant(s.tenant.tenantId, (client) =>
    client.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.mapping_revisions WHERE import_id = $1',
      [importId],
    ),
  );
  return rows[0]?.n ?? 0;
}

describe('G1 restart and replay', () => {
  it('F01 profile and validate tasks enqueued twice give identical hashes', async () => {
    const s = h.session('f01-replay');
    const created = await startImport(h, s, rrFile('rr_contacts.csv', RR_CSV_A));

    // Duplicate profile delivery before the first run, then again after the
    // job reached MAPPING_PROPOSED. Both must leave the stored profile intact.
    await enqueueTask(h, s, created.importId, 'profile');
    await drainWorker(h.worker);
    expect((await statusOf(h, s, created.importId)).state).toBe('MAPPING_PROPOSED');
    const profileFirst = await profileOf(h, s, created.importId);
    expect(profileFirst.parser_version).toBe(PARSER_VERSION);

    await enqueueTask(h, s, created.importId, 'profile');
    await drainWorker(h.worker);
    expect((await statusOf(h, s, created.importId)).state).toBe('MAPPING_PROPOSED');
    expect(await profileOf(h, s, created.importId)).toEqual(profileFirst);

    const mapping = await postMapping(h, s, created.importId, rrIr('rr_contacts', created.artifactId));
    await postValidate(h, s, created.importId);
    await enqueueTask(h, s, created.importId, 'validate');
    await drainWorker(h.worker);

    const validationFirst = await validationOf(h, s, created.importId);
    expect(validationFirst.status).toBe('VALID');
    expect(validationFirst.parsed).toBe(2);
    expect(validationFirst.validation_hash).toMatch(/^[a-f0-9]{64}$/);
    expect((await statusOf(h, s, created.importId)).state).toBe('AWAITING_APPROVAL');

    // A second validate delivery through the API re-runs the task; the new
    // validation run must hash identically and the mapping must not move.
    await postValidate(h, s, created.importId);
    await drainWorker(h.worker);
    const validationSecond = await validationOf(h, s, created.importId);
    expect(validationSecond.validation_hash).toBe(validationFirst.validation_hash);
    expect(validationSecond.status).toBe('VALID');
    expect((await statusOf(h, s, created.importId)).state).toBe('AWAITING_APPROVAL');
    expect(await mappingRevisionCount(s, created.importId)).toBe(1);

    // The original hashes still approve: nothing drifted during the replays.
    const approval = await approveOf(h, s, created.importId, {
      mappingHash: mapping.mapping_hash,
      validationHash: validationFirst.validation_hash,
    });
    expect(approval.approval_token.length).toBeGreaterThan(0);
  });

  it('F01 execute retried with the same idempotency key returns the stored response', async () => {
    const s = h.session('f01-replay-b');
    const file = rrFile('rr_contacts_b.csv', RR_CSV_B);
    const created = await startImport(h, s, file);
    const mapping = await postMapping(h, s, created.importId, rrIr('rr_contacts_b', created.artifactId));
    await postValidate(h, s, created.importId);
    await drainWorker(h.worker);
    const validation = await validationOf(h, s, created.importId);
    const approval = await approveOf(h, s, created.importId, {
      mappingHash: mapping.mapping_hash,
      validationHash: validation.validation_hash,
    });

    const first = await executeOf(h, s, created.importId, approval.approval_token, 'rr-execute');
    expect(first.statusCode).toBe(200);
    const firstData = (first.json() as { data: unknown }).data;
    await drainWorker(h.worker);
    expect((await statusOf(h, s, created.importId)).state).toBe('COMPLETE');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(2);

    const replay = await executeOf(h, s, created.importId, approval.approval_token, 'rr-execute');
    expect(replay.statusCode).toBe(200);
    expect((replay.json() as { data: unknown }).data).toEqual(firstData);

    expect(await objectsOfType(h, s, 'contact')).toHaveLength(2);
    const reconciliation = await reconciliationOf(h, s, created.importId);
    expectDispositionSum(reconciliation);
    expect(reconciliation.imported).toBe(2);
    await expectLineagePerObject(h, s.tenant.tenantId, created.importId, 2);
    const staging = await stagingRowsOf(h, s.tenant.tenantId, created.importId);
    expect(staging.every((row) => row.validation_status === 'IMPORTED')).toBe(true);
  });

  it('F08 execute task replayed twice after a mid-execute crash ends at 25 objects', async () => {
    const s = h.session('f08-replay');
    const created = await startImport(h, s, f08File);
    crash = { importId: created.importId, batch: 2 };
    const mapping = await postMapping(h, s, created.importId, f08Ir(created.artifactId));
    await postValidate(h, s, created.importId);
    await drainWorker(h.worker);
    const validation = await validationOf(h, s, created.importId);
    const approval = await approveOf(h, s, created.importId, {
      mappingHash: mapping.mapping_hash,
      validationHash: validation.validation_hash,
    });
    const execution = await executeOf(h, s, created.importId, approval.approval_token);
    expect(execution.statusCode).toBe(200);
    await drainWorker(h.worker);

    // Crash checkpoint: two batches committed, job still IMPORTING.
    expect((await statusOf(h, s, created.importId)).state).toBe('IMPORTING');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(20);

    await clearQueueBackoff(h, created.importId);
    const resumed = h.spawnWorker();
    expect(await resumed.runOnce()).toBe(true);
    await drainWorker(resumed);
    crash = null;

    expect((await statusOf(h, s, created.importId)).state).toBe('COMPLETE');
    expect(await objectsOfType(h, s, 'contact')).toHaveLength(25);
    expect(await committedBatchCount(h, s.tenant.tenantId, created.importId)).toBe(3);
    const reconciliation = await reconciliationOf(h, s, created.importId);
    expectDispositionSum(reconciliation);
    expect(reconciliation.imported).toBe(25);
    await expectLineagePerObject(h, s.tenant.tenantId, created.importId, 25);

    // Replaying the execute task on a COMPLETE job is a no-op, twice over.
    for (let replay = 0; replay < 2; replay += 1) {
      await enqueueTask(h, s, created.importId, 'execute');
      await drainWorker(h.worker);
      expect((await statusOf(h, s, created.importId)).state).toBe('COMPLETE');
      expect(await objectsOfType(h, s, 'contact')).toHaveLength(25);
      expect(await committedBatchCount(h, s.tenant.tenantId, created.importId)).toBe(3);
    }
    const lineage = await expectLineagePerObject(h, s.tenant.tenantId, created.importId, 25);
    expect(new Set(lineage.map((row) => row.staging_row_id)).size).toBe(25);
  });
});
