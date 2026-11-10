import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stableStringify } from '@bc/domain';
import type { ImportJob, MappingIr, TenantContext, TenantTx, Uuid } from '@bc/contracts';
import { describe, expect, it } from 'vitest';

import type { ImportLimits } from '@bc/migration-core';

import { createWorker, type WorkerDb } from '../src/worker.ts';
import {
  createMemoryDb,
  MemoryArtifactStore,
  type MemoryDb,
} from './helpers/memory-db.ts';

const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures/imports/', import.meta.url));
const OBJECT_TYPES = fileURLToPath(new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

const CTX: TenantContext = {
  tenantId: 'tenant',
  principalId: '00000000-0000-4000-8000-0000000000bb',
  requestId: 'req-test',
  capabilities: new Set(),
};

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function irSha256(ir: MappingIr): string {
  return sha256Hex(stableStringify(ir));
}

interface Seeded {
  db: MemoryDb;
  store: MemoryArtifactStore;
  worker: ReturnType<typeof createWorker>;
}

function makeWorker(overrides?: {
  batchSize?: number;
  hooks?: { afterBatchCommit?(importId: Uuid, batchNumber: number): Promise<void> };
}): Seeded {
  const db = createMemoryDb();
  const fixture = JSON.parse(readFileSync(OBJECT_TYPES, 'utf8')) as {
    object_types: Array<{ key: string; version: number; schema_json: Record<string, unknown> }>;
    relation_types: Array<{ key: string }>;
  };
  db.objectTypes.seed(
    fixture.object_types.map((t) => ({
      key: t.key,
      version: t.version,
      schema_json: t.schema_json,
      status: 'published' as const,
    })),
  );
  for (const rel of fixture.relation_types) db.imports.seedRelationType(rel.key);

  const store = new MemoryArtifactStore();
  const worker = createWorker({
    db: db as unknown as WorkerDb,
    store,
    limits: LIMITS,
    batchSize: overrides?.batchSize ?? 100,
    hooks: overrides?.hooks,
  });
  return { db, store, worker };
}

async function seedCsvArtifact(
  seeded: Seeded,
  fixtureName: string,
): Promise<{ job: ImportJob; artifactId: Uuid }> {
  const bytes = new Uint8Array(readFileSync(join(FIXTURES, fixtureName)));
  const sha = sha256Hex(bytes);
  const artifact = seeded.db.imports.seedArtifact({
    sha256: sha,
    filename: fixtureName,
    size_bytes: bytes.byteLength,
  });
  await seeded.store.put(artifact.storage_key, bytes);
  const job = seeded.db.imports.seedJob({ artifact_id: artifact.id, state: 'UPLOADED' });
  return { job, artifactId: artifact.id };
}

async function enqueue(seeded: Seeded, importId: Uuid, task: 'profile' | 'validate' | 'execute'): Promise<void> {
  await seeded.db.uow.withTenant(CTX, (tx) =>
    seeded.db.queue.enqueue(tx, {
      import_id: importId,
      task,
      principal_id: CTX.principalId,
      correlation_id: 'corr-test',
    }),
  );
}

async function transition(seeded: Seeded, jobId: Uuid, to: ImportJob['state']): Promise<void> {
  await seeded.db.uow.withTenant(CTX, async (tx) => {
    const job = await seeded.db.imports.getJob(tx, jobId);
    if (job === null) throw new Error('job missing');
    await seeded.db.imports.transition(tx, jobId, {
      from: job.state,
      to,
      expectedRevision: job.job_revision,
      actor: CTX.principalId,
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

// Drives profile -> mapping revision -> validate -> approve -> execute enqueue.
// Leaves the job in IMPORTING with an 'execute' queue item pending.
async function driveToExecute(seeded: Seeded, jobId: Uuid, ir: MappingIr): Promise<void> {
  await enqueue(seeded, jobId, 'profile');
  expect(await seeded.worker.runOnce()).toBe(true);
  expect(seeded.db.imports.jobs.get(jobId)!.job.state).toBe('MAPPING_PROPOSED');

  await seeded.db.uow.withTenant(CTX, (tx) =>
    seeded.db.imports.addMappingRevision(tx, jobId, {
      ir,
      ir_sha256: irSha256(ir),
      created_by: CTX.principalId,
    }),
  );
  await transition(seeded, jobId, 'REVIEW_REQUIRED');
  await transition(seeded, jobId, 'VALIDATING');
  await enqueue(seeded, jobId, 'validate');
  expect(await seeded.worker.runOnce()).toBe(true);
  expect(seeded.db.imports.jobs.get(jobId)!.job.state).toBe('AWAITING_APPROVAL');

  await transition(seeded, jobId, 'APPROVED');
  await transition(seeded, jobId, 'IMPORTING');
  await enqueue(seeded, jobId, 'execute');
}

describe('createWorker', () => {
  it('returns false when the queue is empty', async () => {
    const seeded = makeWorker();
    expect(await seeded.worker.runOnce()).toBe(false);
  });

  it('F01: profile, validate, approve, execute reaches COMPLETE with 2 objects and lineage', async () => {
    const seeded = makeWorker();
    const { job, artifactId } = await seedCsvArtifact(seeded, 'f01_contacts.csv');
    const ir = contactIr(artifactId, 'f01_contacts', ['contact_id', 'Full Name', 'Email', 'Stage']);

    await driveToExecute(seeded, job.id, ir);
    expect(await seeded.worker.runOnce()).toBe(true);

    const done = seeded.db.imports.jobs.get(job.id)!.job;
    expect(done.state).toBe('COMPLETE');
    expect(seeded.db.objects.records).toHaveLength(2);
    for (const record of seeded.db.objects.records) {
      expect(record.source_ref).toMatchObject({ import_id: job.id });
      expect(typeof (record.source_ref as Record<string, unknown>).source_row_key).toBe('string');
    }
    const names = seeded.db.objects.records.map((r) => r.data.name).sort();
    expect(names).toEqual(['Alice Chen', 'Bob Jones']);
    const emails = seeded.db.objects.records.map((r) => r.data.email).sort();
    expect(emails).toEqual(['alice@acme.example', 'bob@acme.example']);
  });

  it('F08: crash after batch 2 resumes to 25 objects with 3 committed batches', async () => {
    const seeded = makeWorker({
      batchSize: 10,
      hooks: {
        afterBatchCommit: async (_importId, batchNumber) => {
          if (batchNumber === 2) throw new Error('simulated crash after batch 2');
        },
      },
    });
    const { job, artifactId } = await seedCsvArtifact(seeded, 'f08_contacts.csv');
    const ir = contactIr(artifactId, 'f08_contacts', ['contact_id', 'Full Name', 'Email']);
    await driveToExecute(seeded, job.id, ir);

    // First attempt commits batches 1 and 2, then the hook throws.
    expect(await seeded.worker.runOnce()).toBe(true);
    expect(seeded.db.imports.jobs.get(job.id)!.job.state).toBe('IMPORTING');
    expect(seeded.db.objects.records).toHaveLength(20);

    // Fresh claim resumes the same queue item.
    expect(await seeded.worker.runOnce()).toBe(true);
    const done = seeded.db.imports.jobs.get(job.id)!.job;
    expect(done.state).toBe('COMPLETE');
    expect(seeded.db.objects.records).toHaveLength(25);

    const committed = [...seeded.db.imports.batches.entries()]
      .filter(([key]) => key.startsWith(`${job.id}:`))
      .map(([, v]) => v)
      .filter((b) => b.state === 'COMMITTED');
    expect(committed).toHaveLength(3);
    expect(committed.reduce((n, b) => n + b.row_count, 0)).toBe(25);

    const keys = seeded.db.objects.records.map(
      (r) => (r.source_ref as Record<string, unknown>).source_row_key,
    );
    expect(new Set(keys).size).toBe(25);
  });

  it('F08 variant: failure before batch 2 commits still ends with 25 objects', async () => {
    const seeded = makeWorker({ batchSize: 10 });
    const { job, artifactId } = await seedCsvArtifact(seeded, 'f08_contacts.csv');
    const ir = contactIr(artifactId, 'f08_contacts', ['contact_id', 'Full Name', 'Email']);
    await driveToExecute(seeded, job.id, ir);

    // Fail object creation once during the second batch, then restore.
    const realCreate = seeded.db.objects.create.bind(seeded.db.objects);
    let creates = 0;
    let failed = false;
    seeded.db.objects.create = async (tx: TenantTx, input: Parameters<typeof realCreate>[1]) => {
      creates += 1;
      if (!failed && creates === 12) {
        failed = true;
        throw new Error('simulated mid-batch crash');
      }
      return realCreate(tx, input);
    };

    expect(await seeded.worker.runOnce()).toBe(true);
    seeded.db.objects.create = realCreate;
    expect(await seeded.worker.runOnce()).toBe(true);

    const done = seeded.db.imports.jobs.get(job.id)!.job;
    expect(done.state).toBe('COMPLETE');
    expect(seeded.db.objects.records).toHaveLength(25);
    const keys = seeded.db.objects.records.map(
      (r) => (r.source_ref as Record<string, unknown>).source_row_key,
    );
    expect(new Set(keys).size).toBe(25);
  });

  it('F04: orphan contact imports and its relation intent is quarantined', async () => {
    const seeded = makeWorker();
    const { job, artifactId } = await seedCsvArtifact(seeded, 'f04_orphan_contacts.csv');
    const ir = contactIr(artifactId, 'f04_orphan_contacts', ['contact_id', 'Full Name', 'Email'], {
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

    await driveToExecute(seeded, job.id, ir);
    expect(await seeded.worker.runOnce()).toBe(true);

    const done = seeded.db.imports.jobs.get(job.id)!.job;
    expect(done.state).toBe('COMPLETE');
    expect(seeded.db.objects.records).toHaveLength(1);

    const intents = seeded.db.imports.intents.get(job.id) ?? [];
    expect(intents).toHaveLength(1);
    expect(intents[0]!.status).toBe('QUARANTINED');
    expect(intents[0]!.error_code).toBe('MISSING_RELATION_TARGET');
    expect(intents[0]!.lookup_value).toBe('co-999');
  });
});
