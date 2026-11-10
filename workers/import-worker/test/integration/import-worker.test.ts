import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stableStringify } from '@bc/domain';
import type { ImportJob, MappingIr, Uuid } from '@bc/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ImportLimits } from '@bc/migration-core';
import {
  ctxFor,
  setupTestDb,
  withGuc,
  type TestDb,
} from '../../../../packages/db/test/integration/helpers.ts';

import { createWorker, type WorkerDb } from '../../src/worker.ts';
import { MemoryArtifactStore } from '../helpers/memory-db.ts';

const FIXTURES = fileURLToPath(new URL('../../../../tests/fixtures/imports/', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

let t: TestDb;

beforeAll(async () => {
  t = await setupTestDb();
}, 120_000);

afterAll(async () => {
  await t?.close();
});

function workerDb(): WorkerDb {
  return t.db as unknown as WorkerDb;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function irSha256(ir: MappingIr): string {
  return createHash('sha256').update(stableStringify(ir), 'utf8').digest('hex');
}

async function seedCsvImport(fixtureName: string): Promise<{ job: ImportJob; artifactId: Uuid }> {
  const bytes = new Uint8Array(readFileSync(join(FIXTURES, fixtureName)));
  const sha = sha256Hex(bytes);
  const db = workerDb();
  const ctx = ctxFor(t.tenantA);
  const ids = await t.db.uow.withTenant(ctx, async (tx) => {
    const artifact = await db.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256: sha,
      uploaded_by: t.tenantA.principalId,
      filename: fixtureName,
      size_bytes: bytes.byteLength,
    });
    const job = await db.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: t.tenantA.principalId,
      metadata: {},
    });
    return { artifact, job };
  });
  const store = new MemoryArtifactStore();
  await store.put(ids.artifact.storage_key, bytes);
  artifactStores.set(ids.job.id, store);
  return { job: ids.job, artifactId: ids.artifact.id };
}

const artifactStores = new Map<Uuid, MemoryArtifactStore>();

async function enqueue(importId: Uuid, task: 'profile' | 'validate' | 'execute'): Promise<void> {
  const db = workerDb();
  await t.db.uow.withTenant(ctxFor(t.tenantA), (tx) =>
    db.queue.enqueue(tx, {
      import_id: importId,
      task,
      principal_id: t.tenantA.principalId,
      correlation_id: `corr-${randomUUID()}`,
    }),
  );
}

async function transitionJob(jobId: Uuid, to: ImportJob['state']): Promise<void> {
  const db = workerDb();
  await t.db.uow.withTenant(ctxFor(t.tenantA), async (tx) => {
    const job = await db.imports.getJob(tx, jobId);
    if (job === null) throw new Error('job missing');
    await db.imports.transition(tx, jobId, {
      from: job.state,
      to,
      expectedRevision: job.job_revision,
      actor: t.tenantA.principalId,
    });
  });
}

function contactFields(...sources: string[]): MappingIr['fields'] {
  const bySource: Record<string, { target: string; transform: MappingIr['fields'][number]['transform'] }> = {
    contact_id: { target: 'external_id', transform: 'identity' },
    'Full Name': { target: 'name', transform: 'trim' },
    Email: { target: 'email', transform: 'trim_lower' },
    Stage: { target: 'lifecycle_stage', transform: 'identity' },
  };
  return sources.map((source) => ({ source, ...bySource[source]! }));
}

function contactIr(artifactId: Uuid, table: string, columns: string[], overrides?: Partial<MappingIr>): MappingIr {
  return {
    version: '1',
    source: { artifact_id: artifactId, table },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: contactFields(...columns),
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
    ...overrides,
  };
}

async function jobState(jobId: Uuid): Promise<ImportJob['state']> {
  const db = workerDb();
  const job = await t.db.uow.withTenant(ctxFor(t.tenantA), (tx) => db.imports.getJob(tx, jobId));
  if (job === null) throw new Error('job missing');
  return job.state;
}

async function driveToExecute(jobId: Uuid, artifactId: Uuid, table: string, columns: string[], irOverrides?: Partial<MappingIr>): Promise<void> {
  const db = workerDb();
  const ir = contactIr(artifactId, table, columns, irOverrides);

  await enqueue(jobId, 'profile');
  const store = artifactStores.get(jobId)!;
  let worker = createWorker({
    db,
    store,
    limits: LIMITS,
    batchSize: 500,
  });
  expect(await worker.runOnce()).toBe(true);
  expect(await jobState(jobId)).toBe('MAPPING_PROPOSED');

  await t.db.uow.withTenant(ctxFor(t.tenantA), (tx) =>
    db.imports.addMappingRevision(tx, jobId, {
      ir,
      ir_sha256: irSha256(ir),
      created_by: t.tenantA.principalId,
    }),
  );
  await transitionJob(jobId, 'REVIEW_REQUIRED');
  await transitionJob(jobId, 'VALIDATING');
  await enqueue(jobId, 'validate');
  worker = createWorker({ db, store, limits: LIMITS, batchSize: 500 });
  expect(await worker.runOnce()).toBe(true);
  expect(await jobState(jobId)).toBe('AWAITING_APPROVAL');

  await transitionJob(jobId, 'APPROVED');
  await transitionJob(jobId, 'IMPORTING');
  await enqueue(jobId, 'execute');
}

// Counts only objects created by this import: the tests share one tenant.
async function countObjects(typeKey: string, importId: Uuid): Promise<number> {
  const page = await t.db.uow.withTenant(ctxFor(t.tenantA), async (tx) => {
    const types = await t.db.objectTypes.list(tx, { status: 'published' });
    const type = types.find((x) => x.key === typeKey);
    if (type === undefined) throw new Error(`no type ${typeKey}`);
    return t.db.objects.list(tx, { type_id: type.id, limit: 100 });
  });
  return page.items.filter((o) => o.source_ref?.['import_id'] === importId).length;
}

describe('import worker against Postgres', () => {
  it('F01 end to end: COMPLETE with 2 contacts and lineage', async () => {
    const { job, artifactId } = await seedCsvImport('f01_contacts.csv');
    // complete-upload path: CREATED -> UPLOADING -> UPLOADED
    await transitionJob(job.id, 'UPLOADING');
    await transitionJob(job.id, 'UPLOADED');

    await driveToExecute(job.id, artifactId, 'f01_contacts', ['contact_id', 'Full Name', 'Email', 'Stage']);

    const db = workerDb();
    const store = artifactStores.get(job.id)!;
    const worker = createWorker({ db, store, limits: LIMITS, batchSize: 500 });
    expect(await worker.runOnce()).toBe(true);
    expect(await jobState(job.id)).toBe('COMPLETE');
    expect(await countObjects('contact', job.id)).toBe(2);

    await withGuc(t.admin, t.tenantA.tenantId, async () => {
      const { rows } = await t.admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.source_row_lineage WHERE import_id = $1`,
        [job.id],
      );
      expect(rows[0]!.n).toBe('2');
    });
  });

  it('F08 resume: crash after batch 2 reaches exactly 25 objects', async () => {
    const { job, artifactId } = await seedCsvImport('f08_contacts.csv');
    await transitionJob(job.id, 'UPLOADING');
    await transitionJob(job.id, 'UPLOADED');

    const db = workerDb();
    const store = artifactStores.get(job.id)!;
    await driveToExecute(job.id, artifactId, 'f08_contacts', ['contact_id', 'Full Name', 'Email']);

    const crashing = createWorker({
      db,
      store,
      limits: LIMITS,
      batchSize: 10,
      hooks: {
        afterBatchCommit: async (_importId, batchNumber) => {
          if (batchNumber === 2) throw new Error('simulated crash after batch 2');
        },
      },
    });
    expect(await crashing.runOnce()).toBe(true);
    expect(await jobState(job.id)).toBe('IMPORTING');

    const resumed = createWorker({ db, store, limits: LIMITS, batchSize: 10 });
    // The queue item is in retry backoff; clear it directly for the test.
    await t.admin.query(
      `UPDATE worker_private.import_queue SET available_at = now() WHERE import_id = $1`,
      [job.id],
    );
    expect(await resumed.runOnce()).toBe(true);
    expect(await jobState(job.id)).toBe('COMPLETE');
    expect(await countObjects('contact', job.id)).toBe(25);

    await withGuc(t.admin, t.tenantA.tenantId, async () => {
      const { rows } = await t.admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.import_batches
         WHERE import_id = $1 AND state = 'COMMITTED'`,
        [job.id],
      );
      expect(rows[0]!.n).toBe('3');
    });
  });

  it('F04: contact imports, orphan relation intent quarantined', async () => {
    const { job, artifactId } = await seedCsvImport('f04_orphan_contacts.csv');
    await transitionJob(job.id, 'UPLOADING');
    await transitionJob(job.id, 'UPLOADED');

    await driveToExecute(job.id, artifactId, 'f04_orphan_contacts', ['contact_id', 'Full Name', 'Email'], {
      relationships: [
        {
          source_field: 'CompanyID',
          target_type: 'company',
          lookup_field: 'external_id',
          relation_type: 'contact_company',
          on_missing: 'quarantine',
        },
      ],
    });

    const db = workerDb();
    const store = artifactStores.get(job.id)!;
    const worker = createWorker({ db, store, limits: LIMITS, batchSize: 500 });
    expect(await worker.runOnce()).toBe(true);
    expect(await jobState(job.id)).toBe('COMPLETE');
    expect(await countObjects('contact', job.id)).toBe(1);

    await withGuc(t.admin, t.tenantA.tenantId, async () => {
      const { rows } = await t.admin.query<{ status: string; error_code: string | null }>(
        `SELECT status, error_code FROM public.staging_relation_intents WHERE import_id = $1`,
        [job.id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('QUARANTINED');
      expect(rows[0]!.error_code).toBe('MISSING_RELATION_TARGET');
    });
  });
});
