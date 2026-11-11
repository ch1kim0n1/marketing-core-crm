import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { ImportJob, SetupItem, SetupRun } from '@bc/contracts';

import { ctxFor, setupTestDb, withGuc, type TenantFixture, type TestDb } from './helpers.ts';

// M11d database tests (lane db14): setup runs, their import state rules, the
// cross-tenant worker queue and run undo. One throwaway database per run with
// the d14_ prefix. dev-roles.sql already grants the 0011 tables to bc_runtime.

let testDb: TestDb;

beforeAll(async () => {
  testDb = await setupTestDb('d14_');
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

async function createImport(fixture: TenantFixture, requestId: string): Promise<ImportJob> {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor(fixture, requestId), async (tx) => {
    const artifact = await db.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256: sha256(`d14-artifact-${requestId}`),
      uploaded_by: fixture.principalId,
      filename: `${requestId}.csv`,
      size_bytes: 64,
    });
    return db.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: fixture.principalId,
      metadata: {},
    });
  });
}

async function setJobState(job: ImportJob, tenantId: string, state: string): Promise<void> {
  await withGuc(testDb.admin, tenantId, async () => {
    await testDb.admin.query('UPDATE public.import_jobs SET state = $2 WHERE id = $1', [
      job.id,
      state,
    ]);
  });
}

function itemFor(job: ImportJob, source: 'file' | 'hubspot' | 'pipedrive' = 'file') {
  return { import_id: job.id, label: `d14-${job.id.slice(0, 8)}.csv`, source };
}

async function createRun(
  items: Array<{ import_id: string; label: string; source: 'file' | 'hubspot' | 'pipedrive' }>,
  fixture: TenantFixture = testDb.tenantA,
  requestId = `d14-run-${randomUUID()}`,
): Promise<SetupRun> {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor(fixture, requestId), (tx) => db.setup.create(tx, items));
}

// Removes every queued row so queue assertions see only what a test created.
// Every claim result in these tests is done()d, so nothing stays locked.
async function drainQueue(): Promise<void> {
  const claimed = await testDb.db.setupQueue.claim(500, 1);
  for (const row of claimed) {
    await testDb.db.setupQueue.done(row.run_id);
  }
}

function workingItem(run: SetupRun, index = 0, patch: Partial<SetupItem> = {}): SetupItem {
  const base = run.items[index];
  if (base === undefined) throw new Error('run has no item at that index');
  return { ...base, ...patch };
}

function summaryFor(run: SetupRun) {
  return {
    records_by_type: { contact: run.items.length },
    imports_complete: run.items.length,
    imports_total: run.items.length,
  };
}

describe('setup run create', () => {
  it('creates a RUNNING run with working items, a queue row and an audit event', async () => {
    const { tenantA } = testDb;
    const first = await createImport(tenantA, 'd14-create-1');
    const second = await createImport(tenantA, 'd14-create-2');
    await setJobState(second, tenantA.tenantId, 'AWAITING_APPROVAL');

    const run = await createRun(
      [itemFor(first), itemFor(second, 'hubspot')],
      tenantA,
      'd14-create-run',
    );

    expect(run.state).toBe('RUNNING');
    expect(run.created_by).toBe(tenantA.principalId);
    expect(run.finished_at).toBeNull();
    expect(run.undone_at).toBeNull();
    expect(run.summary).toBeNull();
    expect(run.items).toHaveLength(2);
    expect(run.items[0]).toMatchObject({
      import_id: first.id,
      label: expect.any(String),
      source: 'file',
      status: 'working',
      reasons: [],
      records: null,
    });
    expect(run.items[1]).toMatchObject({ import_id: second.id, source: 'hubspot' });

    const claimed = await testDb.db.setupQueue.claim(500, 1);
    const queued = claimed.find((row) => row.run_id === run.id);
    expect(queued).toBeDefined();
    expect(queued?.tenant_id).toBe(tenantA.tenantId);
    expect(queued?.principal_id).toBe(tenantA.principalId);
    for (const row of claimed) {
      await testDb.db.setupQueue.done(row.run_id);
    }

    const audits = await withGuc(testDb.admin, tenantA.tenantId, async () => {
      const { rows } = await testDb.admin.query<{
        capability: string;
        target_type: string;
        target_id: string;
        outcome: string;
      }>(
        `SELECT capability, target_type, target_id, outcome FROM public.audit_events
         WHERE tenant_id = $1 AND target_type = 'setup_run' AND target_id = $2`,
        [tenantA.tenantId, run.id],
      );
      return rows;
    });
    expect(audits).toEqual([
      expect.objectContaining({
        capability: 'import:create',
        target_type: 'setup_run',
        outcome: 'started',
      }),
    ]);
  });

  it('refuses imports that are approved, importing or finished', async () => {
    const { tenantA } = testDb;
    const refusedStates = [
      'APPROVED',
      'IMPORTING',
      'RECONCILING',
      'COMPLETE',
      'FAILED',
      'CANCEL_REQUESTED',
      'CANCELLED',
      'NEEDS_REVIEW',
    ];
    for (const state of refusedStates) {
      const job = await createImport(tenantA, `d14-state-${state.toLowerCase()}`);
      await setJobState(job, tenantA.tenantId, state);
      await expectDomainError(createRun([itemFor(job)], tenantA), 'CONFLICT');
    }
    // The allowed range still works at its upper edge.
    const ok = await createImport(tenantA, 'd14-state-ok');
    await setJobState(ok, tenantA.tenantId, 'AWAITING_APPROVAL');
    const run = await createRun([itemFor(ok)], tenantA, 'd14-state-ok-run');
    expect(run.state).toBe('RUNNING');
    await testDb.db.setupQueue.done(run.id);
  });

  it('returns NOT_FOUND for an import outside the tenant or unknown', async () => {
    const { tenantA, tenantB } = testDb;
    const foreign = await createImport(tenantB, 'd14-foreign');
    await expectDomainError(createRun([itemFor(foreign)], tenantA), 'NOT_FOUND');
    await expectDomainError(
      createRun([{ import_id: randomUUID(), label: 'ghost.csv', source: 'file' }], tenantA),
      'NOT_FOUND',
    );
  });

  it('rejects an import already in a run and leaves no partial rows', async () => {
    const { tenantA } = testDb;
    const taken = await createImport(tenantA, 'd14-taken');
    const spare = await createImport(tenantA, 'd14-spare');
    const first = await createRun([itemFor(taken)], tenantA, 'd14-taken-run-1');

    const snapshot = async () =>
      withGuc(testDb.admin, tenantA.tenantId, async () => {
        const runs = await testDb.admin.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM public.setup_runs WHERE tenant_id = $1',
          [tenantA.tenantId],
        );
        const links = await testDb.admin.query<{ import_id: string }>(
          'SELECT import_id FROM public.setup_run_imports WHERE tenant_id = $1',
          [tenantA.tenantId],
        );
        return {
          runs: runs.rows[0]?.n ?? -1,
          links: links.rows.map((row) => row.import_id).sort(),
        };
      });
    const before = await snapshot();

    await expectDomainError(
      createRun([itemFor(taken), itemFor(spare)], tenantA, 'd14-taken-run-2'),
      'CONFLICT',
    );
    // A duplicate inside one request hits the same primary key.
    await expectDomainError(
      createRun([itemFor(spare), itemFor(spare)], tenantA, 'd14-taken-run-3'),
      'CONFLICT',
    );

    // The failed creates rolled back whole: no run row, no link row, and the
    // spare import never joined any run.
    const after = await snapshot();
    expect(after.runs).toBe(before.runs);
    expect(after.links).toEqual(before.links);
    expect(after.links).toContain(taken.id);
    expect(after.links).not.toContain(spare.id);
    await testDb.db.setupQueue.done(first.id);
  });

  it('validates the item list', async () => {
    const { tenantA } = testDb;
    const job = await createImport(tenantA, 'd14-validate');
    await expectDomainError(createRun([], tenantA), 'VALIDATION_ERROR');
    await expectDomainError(
      createRun(
        Array.from({ length: 11 }, () => itemFor(job)),
        tenantA,
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      createRun([{ import_id: job.id, label: 'x.csv', source: 'carrier' as never }], tenantA),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      createRun([{ import_id: job.id, label: '', source: 'file' }], tenantA),
      'VALIDATION_ERROR',
    );
  });
});

describe('setup run reads', () => {
  it('gets and lists runs newest first for the owning tenant only', async () => {
    const { tenantA, tenantB } = testDb;
    const jobA = await createImport(tenantA, 'd14-list-a');
    const jobB = await createImport(tenantB, 'd14-list-b');
    const first = await createRun([itemFor(jobA)], tenantA, 'd14-list-1');
    const second = await createRun([itemFor(jobB)], tenantB, 'd14-list-2');
    const third = await createRun(
      [itemFor(await createImport(tenantA, 'd14-list-c'))],
      tenantA,
      'd14-list-3',
    );

    const { db } = testDb;
    const got = await db.uow.withTenant(ctxFor(tenantA, 'd14-get'), (tx) =>
      db.setup.get(tx, first.id),
    );
    expect(got?.id).toBe(first.id);
    expect(got?.items[0]?.import_id).toBe(jobA.id);

    expect(
      await db.uow.withTenant(ctxFor(tenantB, 'd14-get-b'), (tx) => db.setup.get(tx, first.id)),
    ).toBeNull();
    expect(
      await db.uow.withTenant(ctxFor(tenantA, 'd14-get-x'), (tx) =>
        db.setup.get(tx, randomUUID()),
      ),
    ).toBeNull();

    const listA = await db.uow.withTenant(ctxFor(tenantA, 'd14-list-a2'), (tx) =>
      db.setup.list(tx, 20),
    );
    const idsA = listA.map((run) => run.id);
    expect(idsA.indexOf(third.id)).toBeLessThan(idsA.indexOf(first.id));
    expect(idsA).not.toContain(second.id);

    const listB = await db.uow.withTenant(ctxFor(tenantB, 'd14-list-b2'), (tx) =>
      db.setup.list(tx, 20),
    );
    expect(listB.map((run) => run.id)).toContain(second.id);
    expect(listB.map((run) => run.id)).not.toContain(first.id);

    const limited = await db.uow.withTenant(ctxFor(tenantA, 'd14-list-lim'), (tx) =>
      db.setup.list(tx, 1),
    );
    expect(limited).toHaveLength(1);
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'd14-list-bad'), (tx) => db.setup.list(tx, 0)),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'd14-list-bad2'), (tx) => db.setup.list(tx, 21)),
      'VALIDATION_ERROR',
    );
    for (const run of [first, second, third]) {
      await testDb.db.setupQueue.done(run.id);
    }
  });
});

describe('setup run save', () => {
  it('replaces state, items and summary and tracks finished_at', async () => {
    const { tenantA, tenantB } = testDb;
    const job = await createImport(tenantA, 'd14-save');
    const run = await createRun([itemFor(job)], tenantA, 'd14-save-run');
    const { db } = testDb;

    const needsReview = await db.uow.withTenant(ctxFor(tenantA, 'd14-save-1'), (tx) =>
      db.setup.save(tx, run.id, {
        state: 'NEEDS_REVIEW',
        items: [workingItem(run, 0, { status: 'needs_review', reasons: ['Mapping needs a look.'] })],
        summary: null,
      }),
    );
    expect(needsReview.state).toBe('NEEDS_REVIEW');
    expect(needsReview.finished_at).not.toBeNull();
    expect(needsReview.items[0]?.status).toBe('needs_review');

    // A working item keeps the run unfinished even in NEEDS_REVIEW.
    const backToRunning = await db.uow.withTenant(ctxFor(tenantA, 'd14-save-2'), (tx) =>
      db.setup.save(tx, run.id, {
        state: 'RUNNING',
        items: [workingItem(run, 0, { status: 'working', reasons: [] })],
        summary: null,
      }),
    );
    expect(backToRunning.finished_at).toBeNull();

    const done = await db.uow.withTenant(ctxFor(tenantA, 'd14-save-3'), (tx) =>
      db.setup.save(tx, run.id, {
        state: 'DONE',
        items: [workingItem(run, 0, { status: 'complete', records: 12 })],
        summary: summaryFor(run),
      }),
    );
    expect(done.state).toBe('DONE');
    expect(done.finished_at).not.toBeNull();
    expect(done.summary).toEqual(summaryFor(run));
    expect(done.items[0]?.records).toBe(12);

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'd14-save-x'), (tx) =>
        db.setup.save(tx, randomUUID(), {
          state: 'DONE',
          items: [workingItem(run, 0)],
          summary: null,
        }),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'd14-save-bad'), (tx) =>
        db.setup.save(tx, run.id, {
          state: 'SIDEWAYS' as never,
          items: [workingItem(run, 0)],
          summary: null,
        }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'd14-save-b'), (tx) =>
        db.setup.save(tx, run.id, {
          state: 'DONE',
          items: [workingItem(run, 0)],
          summary: null,
        }),
      ),
      'NOT_FOUND',
    );
    await testDb.db.setupQueue.done(run.id);
  });
});

describe('setup run undo', () => {
  it('marks a finished run UNDONE, clears its items and drops the queue row', async () => {
    const { tenantA } = testDb;
    const job = await createImport(tenantA, 'd14-undo');
    const run = await createRun([itemFor(job)], tenantA, 'd14-undo-run');
    const { db } = testDb;

    // A running run cannot be undone.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'd14-undo-0'), (tx) => db.setup.markUndone(tx, run.id)),
      'CONFLICT',
    );

    await db.uow.withTenant(ctxFor(tenantA, 'd14-undo-1'), (tx) =>
      db.setup.save(tx, run.id, {
        state: 'DONE',
        items: [workingItem(run, 0, { status: 'complete', records: 5 })],
        summary: summaryFor(run),
      }),
    );
    const undone = await db.uow.withTenant(ctxFor(tenantA, 'd14-undo-2'), (tx) =>
      db.setup.markUndone(tx, run.id),
    );
    expect(undone.state).toBe('UNDONE');
    expect(undone.undone_at).not.toBeNull();
    expect(undone.items[0]?.status).toBe('undone');
    expect(undone.items[0]?.records).toBeNull();
    expect(undone.items[0]?.reasons).toEqual([]);

    // The queue row is gone, so the worker never ticks an undone run.
    const claimed = await testDb.db.setupQueue.claim(500, 1);
    expect(claimed.some((row) => row.run_id === run.id)).toBe(false);
    for (const row of claimed) {
      await testDb.db.setupQueue.done(row.run_id);
    }

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'd14-undo-3'), (tx) => db.setup.markUndone(tx, run.id)),
      'CONFLICT',
    );
    const audits = await withGuc(testDb.admin, tenantA.tenantId, async () => {
      const { rows } = await testDb.admin.query<{ outcome: string; capability: string }>(
        `SELECT outcome, capability FROM public.audit_events
         WHERE tenant_id = $1 AND target_type = 'setup_run' AND target_id = $2
         ORDER BY created_at, id`,
        [tenantA.tenantId, run.id],
      );
      return rows;
    });
    expect(audits.map((row) => row.outcome)).toEqual(['started', 'undone']);
    expect(audits[1]?.capability).toBe('import:execute');
  });
});

describe('setup queue', () => {
  it('claims rows with SKIP LOCKED so two claimers never share a row', async () => {
    const { tenantA } = testDb;
    await drainQueue();
    const runs: SetupRun[] = [];
    for (let index = 0; index < 4; index += 1) {
      const job = await createImport(tenantA, `d14-q-${index}`);
      runs.push(await createRun([itemFor(job)], tenantA));
    }
    const expected = new Set(runs.map((run) => run.id));

    const [first, second] = await Promise.all([
      testDb.db.setupQueue.claim(2, 60),
      testDb.db.setupQueue.claim(2, 60),
    ]);
    expect(first).toHaveLength(2);
    expect(second).toHaveLength(2);
    const firstIds = new Set(first.map((row) => row.run_id));
    const secondIds = new Set(second.map((row) => row.run_id));
    for (const id of firstIds) {
      expect(secondIds.has(id)).toBe(false);
    }
    for (const id of [...firstIds, ...secondIds]) {
      expect(expected.has(id)).toBe(true);
    }
    for (const row of [...first, ...second]) {
      expect(row.tenant_id).toBe(tenantA.tenantId);
      expect(row.principal_id).toBe(tenantA.principalId);
      await testDb.db.setupQueue.done(row.run_id);
    }
    // Everything claimed is deleted, so the queue is empty again.
    expect(await testDb.db.setupQueue.claim(10, 60)).toHaveLength(0);
  });

  it('locks claimed rows, retries with a delay and deletes on done', async () => {
    const { tenantA } = testDb;
    await drainQueue();
    const job = await createImport(tenantA, 'd14-queue-1');
    const run = await createRun([itemFor(job)], tenantA);

    const claimed = await testDb.db.setupQueue.claim(10, 60);
    expect(claimed.map((row) => row.run_id)).toContain(run.id);
    // Locked rows are invisible to the next claim.
    expect(await testDb.db.setupQueue.claim(10, 60)).toHaveLength(0);

    await testDb.db.setupQueue.retry(run.id, 3600);
    expect(await testDb.db.setupQueue.claim(10, 60)).toHaveLength(0);
    const { rows: parked } = await testDb.admin.query<{ available_at: Date }>(
      'SELECT available_at FROM worker_private.setup_queue WHERE run_id = $1',
      [run.id],
    );
    expect(parked[0]?.available_at.getTime()).toBeGreaterThan(Date.now() + 3000_000);

    // A zero second retry makes the row claimable again.
    await testDb.db.setupQueue.retry(run.id, 0);
    const reclaimed = await testDb.db.setupQueue.claim(10, 60);
    expect(reclaimed.map((row) => row.run_id)).toContain(run.id);
    await testDb.db.setupQueue.done(run.id);
    expect(await testDb.db.setupQueue.claim(10, 60)).toHaveLength(0);
    for (const row of claimed) {
      if (row.run_id !== run.id) await testDb.db.setupQueue.done(row.run_id);
    }
  });
});
