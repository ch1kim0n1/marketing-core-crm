import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { STARTER_PLAYBOOKS } from '@bc/domain/playbooks';
import { DomainError } from '@bc/contracts';
import type { PlaybookRecord, PlaybookRunRecord, PlaybookStepDef } from '@bc/contracts';

import { ctxFor, setupTestDb, withGuc, type TenantFixture, type TestDb } from './helpers.ts';

// M11d database tests (lane db14): playbooks and playbook runs on records.
// One throwaway database per run with the d14_ prefix.

let testDb: TestDb;
let secondPrincipalId: string;

// installStarters takes mutable step arrays while STARTER_PLAYBOOKS is
// readonly, so the fixture maps each starter into plain objects.
const STARTERS = STARTER_PLAYBOOKS.map((starter) => ({
  key: starter.key,
  title: starter.title,
  description: starter.description,
  applies_to: starter.applies_to,
  steps: starter.steps.map((step) => ({ ...step })),
}));

const TWO_STEPS: PlaybookStepDef[] = [
  { title: 'Read the record' },
  { title: 'Write down the outcome', detail: 'One line is enough.' },
];

beforeAll(async () => {
  testDb = await setupTestDb('d14_');
  // A second principal in tenant-a for the started_by filter. The directory
  // trigger runs under forced RLS, so the writes need the tenant GUC.
  const { tenantA } = testDb;
  await withGuc(testDb.admin, tenantA.tenantId, async () => {
    const { rows } = await testDb.admin.query<{ id: string }>(
      `INSERT INTO public.principals (tenant_id, subject, kind)
       VALUES ($1, $2, 'user') RETURNING id`,
      [tenantA.tenantId, `d14-second-${randomUUID()}`],
    );
    secondPrincipalId = rows[0]?.id ?? '';
    await testDb.admin.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3)`,
      [tenantA.tenantId, secondPrincipalId, tenantA.roleId],
    );
  });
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

function ctxA(requestId: string) {
  return ctxFor(testDb.tenantA, requestId);
}

function ctxSecond(requestId: string) {
  return ctxFor({ ...testDb.tenantA, principalId: secondPrincipalId }, requestId);
}

function ctxB(requestId: string) {
  return ctxFor(testDb.tenantB, requestId);
}

async function makePlaybook(
  key: string,
  patch: Partial<{
    title: string;
    description: string;
    applies_to: PlaybookRecord['applies_to'];
    steps: PlaybookStepDef[];
  }> = {},
  fixture: TenantFixture = testDb.tenantA,
  requestId = `d14-pb-${randomUUID()}`,
): Promise<PlaybookRecord> {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor(fixture, requestId), (tx) =>
    db.playbooks.create(tx, {
      key,
      title: patch.title ?? `D14 ${key}`,
      description: patch.description ?? '',
      applies_to: patch.applies_to ?? null,
      steps: patch.steps ?? TWO_STEPS,
    }),
  );
}

async function makeObject(
  type: 'contact' | 'company' | 'deal',
  data: Record<string, unknown>,
  fixture: TenantFixture = testDb.tenantA,
): Promise<string> {
  const { db } = testDb;
  const typeId =
    type === 'contact'
      ? fixture.typeIds.contact
      : type === 'company'
        ? fixture.typeIds.company
        : fixture.typeIds.deal;
  const record = await db.uow.withTenant(ctxFor(fixture, `d14-obj-${randomUUID()}`), (tx) =>
    db.objects.create(tx, { type_id: typeId, data }),
  );
  return record.id;
}

// Raw insert for records the schema validator would refuse (missing required
// fields) or that need deleted_at set, like the diagnostics fixtures.
async function insertRawObject(
  fixture: TenantFixture,
  type: 'contact' | 'company' | 'deal',
  data: Record<string, unknown>,
  opts: { deleted?: boolean } = {},
): Promise<string> {
  const typeId =
    type === 'contact'
      ? fixture.typeIds.contact
      : type === 'company'
        ? fixture.typeIds.company
        : fixture.typeIds.deal;
  const { rows } = await testDb.admin.query<{ id: string }>(
    `INSERT INTO public.objects (tenant_id, type_id, data, deleted_at)
     VALUES ($1, $2, $3::jsonb, $4::timestamptz)
     RETURNING id`,
    [
      fixture.tenantId,
      typeId,
      JSON.stringify(data),
      opts.deleted === true ? new Date().toISOString() : null,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('raw object insert returned no id');
  return id;
}

async function startRun(
  playbookId: string,
  objectId: string,
  fixture: TenantFixture = testDb.tenantA,
  requestId = `d14-start-${randomUUID()}`,
  dueAt?: string | null,
): Promise<PlaybookRunRecord> {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor(fixture, requestId), (tx) =>
    db.playbooks.startRun(tx, {
      playbook_id: playbookId,
      object_id: objectId,
      due_at: dueAt,
    }),
  );
}

async function setStep(
  runId: string,
  index: number,
  done: boolean,
  fixture: TenantFixture = testDb.tenantA,
  principalId?: string,
): Promise<PlaybookRunRecord> {
  const { db } = testDb;
  const ctx =
    principalId === undefined
      ? ctxFor(fixture, `d14-step-${randomUUID()}`)
      : ctxFor({ ...fixture, principalId }, `d14-step-${randomUUID()}`);
  return db.uow.withTenant(ctx, (tx) => db.playbooks.setStep(tx, runId, index, done));
}

async function auditOutcomes(targetType: string, targetId: string, tenantId?: string):
  Promise<Array<{ capability: string; outcome: string }>> {
  return withGuc(testDb.admin, tenantId ?? testDb.tenantA.tenantId, async () => {
    const { rows } = await testDb.admin.query<{ capability: string; outcome: string }>(
      `SELECT capability, outcome FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = $2 AND target_id = $3
       ORDER BY created_at, id`,
      [tenantId ?? testDb.tenantA.tenantId, targetType, targetId],
    );
    return rows;
  });
}

describe('playbook records', () => {
  it('creates, reads by id and key, and reports custom source with zero open runs', async () => {
    const { db } = testDb;
    const playbook = await makePlaybook('d14-basic', {
      title: 'D14 Basic Checklist',
      description: 'A small checklist.',
      applies_to: 'contact',
      steps: TWO_STEPS,
    });
    expect(playbook.key).toBe('d14-basic');
    expect(playbook.source).toBe('custom');
    expect(playbook.archived).toBe(false);
    expect(playbook.open_runs).toBe(0);
    expect(playbook.steps).toEqual(TWO_STEPS);

    const got = await db.uow.withTenant(ctxA('d14-pb-get'), (tx) => db.playbooks.get(tx, playbook.id));
    expect(got?.id).toBe(playbook.id);
    const byKey = await db.uow.withTenant(ctxA('d14-pb-key'), (tx) =>
      db.playbooks.getByKey(tx, 'd14-basic'),
    );
    expect(byKey?.id).toBe(playbook.id);
    expect(
      await db.uow.withTenant(ctxA('d14-pb-get-x'), (tx) => db.playbooks.get(tx, randomUUID())),
    ).toBeNull();
    expect(
      await db.uow.withTenant(ctxA('d14-pb-key-x'), (tx) => db.playbooks.getByKey(tx, 'nope')),
    ).toBeNull();

    const audits = await auditOutcomes('playbook', playbook.id);
    expect(audits).toEqual([
      expect.objectContaining({ capability: 'workspace:admin', outcome: 'created' }),
    ]);
  });

  it('rejects a duplicate key and invalid fields', async () => {
    const { db } = testDb;
    await makePlaybook('d14-dupe');
    await expectDomainError(makePlaybook('d14-dupe'), 'CONFLICT');

    const bad: Array<Partial<Parameters<typeof db.playbooks.create>[1]>> = [
      { key: 'Bad Key', title: 'x', steps: TWO_STEPS },
      { key: 'a', title: 'x', steps: TWO_STEPS },
      { key: 'd14-ok-key', title: '', steps: TWO_STEPS },
      { key: 'd14-ok-key', title: 'x'.repeat(121), steps: TWO_STEPS },
      {
        key: 'd14-ok-key',
        title: 'x',
        description: 'x'.repeat(501),
        steps: TWO_STEPS,
      },
      { key: 'd14-ok-key', title: 'x', applies_to: 'lead' as never, steps: TWO_STEPS },
      { key: 'd14-ok-key', title: 'x', steps: [] },
      {
        key: 'd14-ok-key',
        title: 'x',
        steps: Array.from({ length: 21 }, (_, i) => ({ title: `s${i}` })),
      },
      { key: 'd14-ok-key', title: 'x', steps: [{ title: '' }] },
      { key: 'd14-ok-key', title: 'x', steps: [{ title: 'x'.repeat(141) }] },
      { key: 'd14-ok-key', title: 'x', steps: [{ title: 'x', detail: 'x'.repeat(301) }] },
    ];
    for (const input of bad) {
      await expectDomainError(
        db.uow.withTenant(ctxFor(testDb.tenantA, `d14-bad-${randomUUID()}`), (tx) =>
          db.playbooks.create(tx, {
            key: 'd14-fallback',
            title: 'Fallback',
            description: '',
            applies_to: null,
            steps: TWO_STEPS,
            ...input,
          }),
        ),
        'VALIDATION_ERROR',
      );
    }
  });

  it('lists active playbooks first by title, archived last, tenant scoped', async () => {
    const { db } = testDb;
    await makePlaybook('d14-alpha', { title: 'D14 Alpha' });
    const bravo = await makePlaybook('d14-bravo', { title: 'D14 Bravo' });
    await makePlaybook('d14-charlie', { title: 'D14 Charlie' });
    await db.uow.withTenant(ctxA('d14-list-arch'), (tx) =>
      db.playbooks.update(tx, bravo.id, { archived: true }),
    );

    const list = await db.uow.withTenant(ctxA('d14-list-all'), (tx) =>
      db.playbooks.list(tx, { include_archived: true }),
    );
    const mine = list.filter((row) =>
      ['d14-alpha', 'd14-bravo', 'd14-charlie'].includes(row.key),
    );
    expect(mine.map((row) => row.key)).toEqual(['d14-alpha', 'd14-charlie', 'd14-bravo']);
    expect(mine[2]?.archived).toBe(true);

    const activeOnly = await db.uow.withTenant(ctxA('d14-list-act'), (tx) =>
      db.playbooks.list(tx, { include_archived: false }),
    );
    expect(activeOnly.some((row) => row.key === 'd14-bravo')).toBe(false);

    const tenantBList = await db.uow.withTenant(ctxB('d14-list-b'), (tx) =>
      db.playbooks.list(tx, { include_archived: true }),
    );
    expect(tenantBList.some((row) => row.key === 'd14-alpha')).toBe(false);
    expect(
      await db.uow.withTenant(ctxB('d14-list-b-key'), (tx) =>
        db.playbooks.getByKey(tx, 'd14-alpha'),
      ),
    ).toBeNull();
  });

  it('installs the twelve starters once and skips keys that already exist', async () => {
    const { db } = testDb;
    expect(STARTERS).toHaveLength(12);
    const first = await db.uow.withTenant(ctxA('d14-star-1'), (tx) =>
      db.playbooks.installStarters(tx, STARTERS),
    );
    expect(first).toBe(12);
    const second = await db.uow.withTenant(ctxA('d14-star-2'), (tx) =>
      db.playbooks.installStarters(tx, STARTERS),
    );
    expect(second).toBe(0);

    const list = await db.uow.withTenant(ctxA('d14-star-list'), (tx) =>
      db.playbooks.list(tx, {}),
    );
    const starters = list.filter((row) => row.source === 'starter');
    expect(starters).toHaveLength(12);
    expect(starters.every((row) => !row.archived)).toBe(true);

    // installStarters audits one 'installed' event only when rows were added.
    const rows = await withGuc(testDb.admin, testDb.tenantA.tenantId, async () => {
      const result = await testDb.admin.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM public.audit_events
         WHERE tenant_id = $1 AND target_type = 'playbook' AND outcome = 'installed'`,
        [testDb.tenantA.tenantId],
      );
      return result.rows;
    });
    expect(rows[0]?.n).toBe(1);

    // In tenant B a custom playbook already holding a starter key is skipped,
    // so only the other eleven install.
    const { tenantB } = testDb;
    await makePlaybook('new-lead-first-response', { title: 'Mine' }, tenantB);
    const installedB = await db.uow.withTenant(ctxB('d14-star-b'), (tx) =>
      db.playbooks.installStarters(tx, STARTERS),
    );
    expect(installedB).toBe(11);
    const byKey = await db.uow.withTenant(ctxB('d14-star-b-key'), (tx) =>
      db.playbooks.getByKey(tx, 'new-lead-first-response'),
    );
    expect(byKey?.source).toBe('custom');
  });

  it('updates fields, archives and restores, and keeps run snapshots', async () => {
    const { db } = testDb;
    const playbook = await makePlaybook('d14-edit', { title: 'Before' });
    const objectId = await makeObject('contact', { name: 'Edit Target' });
    const run = await startRun(playbook.id, objectId);
    expect(run.playbook_title).toBe('Before');

    const renamed = await db.uow.withTenant(ctxA('d14-edit-1'), (tx) =>
      db.playbooks.update(tx, playbook.id, {
        title: 'After',
        description: 'New words.',
        steps: [{ title: 'Replacement step' }],
      }),
    );
    expect(renamed.title).toBe('After');
    expect(renamed.description).toBe('New words.');
    expect(renamed.steps).toEqual([{ title: 'Replacement step' }]);

    // The run keeps the steps it started with; the title stays live.
    const still = await db.uow.withTenant(ctxA('d14-edit-2'), (tx) =>
      db.playbooks.getRun(tx, run.id),
    );
    expect(still?.playbook_title).toBe('After');
    expect(still?.steps.map((step) => step.title)).toEqual(['Read the record', 'Write down the outcome']);

    const archived = await db.uow.withTenant(ctxA('d14-edit-3'), (tx) =>
      db.playbooks.update(tx, playbook.id, { archived: true }),
    );
    expect(archived.archived).toBe(true);
    const restored = await db.uow.withTenant(ctxA('d14-edit-4'), (tx) =>
      db.playbooks.update(tx, playbook.id, { archived: false }),
    );
    expect(restored.archived).toBe(false);

    await expectDomainError(
      db.uow.withTenant(ctxA('d14-edit-x'), (tx) =>
        db.playbooks.update(tx, randomUUID(), { title: 'x' }),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      db.uow.withTenant(ctxA('d14-edit-empty'), (tx) => db.playbooks.update(tx, playbook.id, {})),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxA('d14-edit-bad'), (tx) =>
        db.playbooks.update(tx, playbook.id, { title: '' }),
      ),
      'VALIDATION_ERROR',
    );

    const audits = await auditOutcomes('playbook', playbook.id);
    expect(audits).toHaveLength(4);
    expect(audits.filter((row) => row.outcome === 'created')).toHaveLength(1);
    expect(audits.filter((row) => row.outcome === 'updated')).toHaveLength(3);
    expect(audits.every((row) => row.capability === 'workspace:admin')).toBe(true);
  });
});

describe('playbook runs', () => {
  it('starts a run with a step snapshot, progress and a record label', async () => {
    const playbook = await makePlaybook('d14-run-basic', { applies_to: 'contact' });
    const objectId = await makeObject('contact', { name: 'Avery Sample', email: 'avery@example.test' });
    const dueAt = new Date(Date.now() + 86_400_000).toISOString();
    const run = await startRun(playbook.id, objectId, testDb.tenantA, 'd14-run-1', dueAt);

    expect(run.state).toBe('OPEN');
    expect(run.playbook_id).toBe(playbook.id);
    expect(run.playbook_key).toBe('d14-run-basic');
    expect(run.playbook_title).toBe('D14 d14-run-basic');
    expect(run.object_id).toBe(objectId);
    expect(run.object_label).toBe('Avery Sample');
    expect(run.object_type).toBe('contact');
    expect(run.started_by).toBe(testDb.tenantA.principalId);
    expect(run.finished_at).toBeNull();
    expect(run.due_at).not.toBeNull();
    expect(Math.abs(Date.parse(run.due_at ?? '') - Date.parse(dueAt))).toBeLessThan(1000);
    expect(run.steps).toEqual([
      { title: 'Read the record', done: false, done_by: null, done_at: null },
      { title: 'Write down the outcome', detail: 'One line is enough.', done: false, done_by: null, done_at: null },
    ]);

    const { db } = testDb;
    const reloaded = await db.uow.withTenant(ctxA('d14-run-get'), (tx) =>
      db.playbooks.get(tx, playbook.id),
    );
    expect(reloaded?.open_runs).toBe(1);

    const audits = await auditOutcomes('playbook_run', run.id);
    expect(audits).toEqual([
      expect.objectContaining({ capability: 'object:update', outcome: 'started' }),
    ]);
    await db.uow.withTenant(ctxA('d14-run-cancel'), (tx) => db.playbooks.cancelRun(tx, run.id));
  });

  it('labels records by name, title, email or a short id', async () => {
    const playbook = await makePlaybook('d14-labels');
    const named = await makeObject('contact', { name: 'Named Person' });
    const titled = await makeObject('deal', { title: 'Big Renewal', currency: 'USD' });
    const emailed = await insertRawObject(testDb.tenantA, 'contact', {
      email: 'sample@example.test',
    });
    const bare = await insertRawObject(testDb.tenantA, 'company', {});

    const runs = await Promise.all([
      startRun(playbook.id, named, testDb.tenantA, 'd14-lab-1'),
      startRun(playbook.id, titled, testDb.tenantA, 'd14-lab-2'),
      startRun(playbook.id, emailed, testDb.tenantA, 'd14-lab-3'),
      startRun(playbook.id, bare, testDb.tenantA, 'd14-lab-4'),
    ]);
    expect(runs[0]?.object_label).toBe('Named Person');
    expect(runs[0]?.object_type).toBe('contact');
    expect(runs[1]?.object_label).toBe('Big Renewal');
    expect(runs[1]?.object_type).toBe('deal');
    expect(runs[2]?.object_label).toBe('sample@example.test');
    expect(runs[3]?.object_label).toBe(`record ${bare.slice(0, 8)}`);
    expect(runs[3]?.object_type).toBe('company');
    const { db } = testDb;
    for (const run of runs) {
      await db.uow.withTenant(ctxA(`d14-lab-c-${run.id}`), (tx) =>
        db.playbooks.cancelRun(tx, run.id),
      );
    }
  });

  it('refuses unknown, archived or foreign playbooks and records', async () => {
    const playbook = await makePlaybook('d14-guards', { applies_to: 'contact' });
    const objectId = await makeObject('contact', { name: 'Guarded' });
    const archivedObject = await insertRawObject(testDb.tenantA, 'contact', { name: 'Old' }, { deleted: true });

    await expectDomainError(startRun(randomUUID(), objectId), 'NOT_FOUND');
    await expectDomainError(startRun(playbook.id, randomUUID()), 'NOT_FOUND');
    await expectDomainError(startRun(playbook.id, archivedObject), 'NOT_FOUND');
    await expectDomainError(startRun(playbook.id, objectId, testDb.tenantB), 'NOT_FOUND');

    const archived = await testDb.db.uow.withTenant(ctxA('d14-guard-arch'), (tx) =>
      testDb.db.playbooks.update(tx, playbook.id, { archived: true }),
    );
    expect(archived.archived).toBe(true);
    await expectDomainError(startRun(playbook.id, objectId), 'NOT_FOUND');
    await testDb.db.uow.withTenant(ctxA('d14-guard-unarch'), (tx) =>
      testDb.db.playbooks.update(tx, playbook.id, { archived: false }),
    );
  });

  it('enforces applies_to against the record type key', async () => {
    const dealOnly = await makePlaybook('d14-deal-only', { applies_to: 'deal' });
    const anyRecord = await makePlaybook('d14-any');
    const contactId = await makeObject('contact', { name: 'Type Check' });
    const dealId = await makeObject('deal', { title: 'Type Check Deal', currency: 'USD' });

    await expectDomainError(startRun(dealOnly.id, contactId), 'VALIDATION_ERROR');
    const onDeal = await startRun(dealOnly.id, dealId);
    expect(onDeal.object_type).toBe('deal');
    const onContact = await startRun(anyRecord.id, contactId);
    expect(onContact.object_type).toBe('contact');
    const { db } = testDb;
    await db.uow.withTenant(ctxA('d14-type-c1'), (tx) => db.playbooks.cancelRun(tx, onDeal.id));
    await db.uow.withTenant(ctxA('d14-type-c2'), (tx) => db.playbooks.cancelRun(tx, onContact.id));
  });

  it('allows one OPEN run per playbook and record, even under concurrency', async () => {
    const playbook = await makePlaybook('d14-unique');
    const objectId = await makeObject('contact', { name: 'Unique Target' });
    const otherObject = await makeObject('contact', { name: 'Other Target' });

    const first = await startRun(playbook.id, objectId);
    await expectDomainError(startRun(playbook.id, objectId), 'CONFLICT');
    // A different record is fine.
    const second = await startRun(playbook.id, otherObject);
    expect(second.state).toBe('OPEN');

    // Two concurrent starts for the same pair: exactly one wins.
    const results = await Promise.allSettled([
      startRun(playbook.id, objectId, testDb.tenantA, 'd14-conc-a'),
      startRun(playbook.id, objectId, testDb.tenantA, 'd14-conc-b'),
    ]);
    // The first run is still OPEN, so both lose here; cancel it and retry.
    const { db } = testDb;
    await db.uow.withTenant(ctxA('d14-conc-cancel'), (tx) => db.playbooks.cancelRun(tx, first.id));
    const retry = await Promise.allSettled([
      startRun(playbook.id, objectId, testDb.tenantA, 'd14-conc-d'),
      startRun(playbook.id, objectId, testDb.tenantA, 'd14-conc-e'),
    ]);
    const fulfilled = retry.filter((result) => result.status === 'fulfilled');
    const rejected = retry.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason;
    expect(reason).toBeInstanceOf(DomainError);
    expect((reason as DomainError).code).toBe('CONFLICT');
    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    for (const result of [...retry, ...results]) {
      if (result.status === 'fulfilled') {
        await db.uow.withTenant(ctxA(`d14-conc-done-${result.value.id}`), (tx) =>
          db.playbooks.cancelRun(tx, result.value.id),
        );
      }
    }
    await db.uow.withTenant(ctxA('d14-conc-done-2'), (tx) => db.playbooks.cancelRun(tx, second.id));
  });

  it('ticks steps, finishes the run and reopens it within the uniqueness rule', async () => {
    const playbook = await makePlaybook('d14-steps', { steps: TWO_STEPS });
    const objectId = await makeObject('contact', { name: 'Step Target' });
    const run = await startRun(playbook.id, objectId);

    const ticked = await setStep(run.id, 0, true);
    expect(ticked.state).toBe('OPEN');
    expect(ticked.finished_at).toBeNull();
    expect(ticked.steps[0]).toMatchObject({
      done: true,
      done_by: testDb.tenantA.principalId,
      done_at: expect.any(String),
    });
    expect(ticked.steps[1]?.done).toBe(false);

    // A second principal can tick the remaining step.
    const finished = await setStep(run.id, 1, true, testDb.tenantA, secondPrincipalId);
    expect(finished.state).toBe('DONE');
    expect(finished.finished_at).not.toBeNull();
    expect(finished.steps[1]?.done_by).toBe(secondPrincipalId);

    // Un-ticking a DONE run reopens it.
    const reopened = await setStep(run.id, 0, false);
    expect(reopened.state).toBe('OPEN');
    expect(reopened.finished_at).toBeNull();
    expect(reopened.steps[0]).toMatchObject({ done: false, done_by: null, done_at: null });
    expect(reopened.steps[1]?.done).toBe(true);

    const redone = await setStep(run.id, 0, true);
    expect(redone.state).toBe('DONE');
    expect(redone.finished_at).not.toBeNull();

    const audits = await auditOutcomes('playbook_run', run.id);
    expect(audits).toHaveLength(5);
    expect(audits.filter((row) => row.outcome === 'started')).toHaveLength(1);
    expect(audits.filter((row) => row.outcome === 'step')).toHaveLength(4);
    expect(audits.every((row) => row.capability === 'object:update')).toBe(true);
  });

  it('refuses bad indexes, cancelled runs and forward ticks on done runs', async () => {
    const playbook = await makePlaybook('d14-step-guards', { steps: [{ title: 'Only step' }] });
    const objectId = await makeObject('contact', { name: 'Guard Steps' });
    const run = await startRun(playbook.id, objectId);
    const { db } = testDb;

    await expectDomainError(setStep(run.id, 1, true), 'VALIDATION_ERROR');
    await expectDomainError(setStep(run.id, -1, true), 'VALIDATION_ERROR');
    await expectDomainError(setStep(run.id, 0, 'yes' as never), 'VALIDATION_ERROR');
    await expectDomainError(setStep(randomUUID(), 0, true), 'NOT_FOUND');

    const done = await setStep(run.id, 0, true);
    expect(done.state).toBe('DONE');
    // A finished run only un-ticks; ticking forward conflicts.
    await expectDomainError(setStep(run.id, 0, true), 'CONFLICT');
    // Reopen, then cancel; a cancelled run refuses further steps.
    await setStep(run.id, 0, false);
    await db.uow.withTenant(ctxA('d14-sg-cancel'), (tx) => db.playbooks.cancelRun(tx, run.id));
    await expectDomainError(setStep(run.id, 0, false), 'CONFLICT');
  });

  it('blocks reopening a done run while another open run exists', async () => {
    const playbook = await makePlaybook('d14-reopen', { steps: [{ title: 'One step' }] });
    const objectId = await makeObject('contact', { name: 'Reopen Target' });
    const { db } = testDb;

    const first = await startRun(playbook.id, objectId);
    await setStep(first.id, 0, true);
    // first is DONE, so a second run on the same pair may start.
    const second = await startRun(playbook.id, objectId);
    expect(second.state).toBe('OPEN');

    await expectDomainError(setStep(first.id, 0, false), 'CONFLICT');
    await db.uow.withTenant(ctxA('d14-reopen-cancel'), (tx) =>
      db.playbooks.cancelRun(tx, second.id),
    );
    const reopened = await setStep(first.id, 0, false);
    expect(reopened.state).toBe('OPEN');
    expect(reopened.finished_at).toBeNull();
    await db.uow.withTenant(ctxA('d14-reopen-done'), (tx) =>
      db.playbooks.cancelRun(tx, reopened.id),
    );
  });

  it('lists runs with filters, stable order and an opaque cursor', async () => {
    const playbook = await makePlaybook('d14-list-runs', { steps: [{ title: 'List step' }] });
    const objectA = await makeObject('contact', { name: 'List A' });
    const objectB = await makeObject('contact', { name: 'List B' });
    const objectC = await makeObject('contact', { name: 'List C' });
    // Tenant B needs its own playbook and record; tenant A rows are invisible.
    const playbookB = await makePlaybook(
      'd14-list-runs-b',
      { steps: [{ title: 'B step' }] },
      testDb.tenantB,
    );
    const objectBRecord = await makeObject('contact', { name: 'List B record' }, testDb.tenantB);
    const { db } = testDb;

    const runA1 = await startRun(playbook.id, objectA, testDb.tenantA, 'd14-lr-1');
    // Finish the first run so a second OPEN run may start on the same pair.
    await setStep(runA1.id, 0, true);
    const runB = await startRun(playbookB.id, objectBRecord, testDb.tenantB, 'd14-lr-2');
    const runA2 = await startRun(playbook.id, objectA, testDb.tenantA, 'd14-lr-3');
    const runSecond = await startRun(playbook.id, objectB, testDb.tenantA, 'd14-lr-4');
    const runBySecond = await db.uow.withTenant(ctxSecond('d14-lr-6'), (tx) =>
      db.playbooks.startRun(tx, { playbook_id: playbook.id, object_id: objectC }),
    );

    const byObject = await db.uow.withTenant(ctxA('d14-lr-q1'), (tx) =>
      db.playbooks.listRuns(tx, { object_id: objectA }),
    );
    expect(byObject.items.map((run) => run.id).sort()).toEqual([runA1.id, runA2.id].sort());

    const bySecond = await db.uow.withTenant(ctxA('d14-lr-q2'), (tx) =>
      db.playbooks.listRuns(tx, { started_by: secondPrincipalId }),
    );
    expect(bySecond.items.map((run) => run.id)).toEqual([runBySecond.id]);

    // Newest first across the tenant: creation order was A1, A2, second, bySecond.
    const all = await db.uow.withTenant(ctxA('d14-lr-q3'), (tx) =>
      db.playbooks.listRuns(tx, { limit: 100 }),
    );
    const ids = all.items.map((run) => run.id);
    expect(ids).not.toContain(runB.id);
    expect(ids.indexOf(runBySecond.id)).toBeLessThan(ids.indexOf(runSecond.id));
    expect(ids.indexOf(runSecond.id)).toBeLessThan(ids.indexOf(runA2.id));
    expect(ids.indexOf(runA2.id)).toBeLessThan(ids.indexOf(runA1.id));

    // state filter: runA1 is DONE, runA2 is OPEN on the same record.
    const doneOnly = await db.uow.withTenant(ctxA('d14-lr-q4'), (tx) =>
      db.playbooks.listRuns(tx, { state: 'DONE', object_id: objectA }),
    );
    expect(doneOnly.items.map((run) => run.id)).toEqual([runA1.id]);
    const openOnly = await db.uow.withTenant(ctxA('d14-lr-q5'), (tx) =>
      db.playbooks.listRuns(tx, { state: 'OPEN', object_id: objectA }),
    );
    expect(openOnly.items.map((run) => run.id)).toEqual([runA2.id]);

    // Pagination scoped to objectA: two rows, limit 1, no repeats, cursor ends.
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const result = await db.uow.withTenant(ctxA(`d14-lr-page-${page}`), (tx) =>
        db.playbooks.listRuns(tx, { object_id: objectA, limit: 1, cursor: cursor ?? undefined }),
      );
      for (const item of result.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      cursor = result.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect([...seen].sort()).toEqual([runA1.id, runA2.id].sort());

    await expectDomainError(
      db.uow.withTenant(ctxA('d14-lr-bad-state'), (tx) =>
        db.playbooks.listRuns(tx, { state: 'SIDEWAYS' as never }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxA('d14-lr-bad-cursor'), (tx) =>
        db.playbooks.listRuns(tx, { cursor: 'not-a-cursor' }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxA('d14-lr-bad-limit'), (tx) => db.playbooks.listRuns(tx, { limit: 0 })),
      'VALIDATION_ERROR',
    );

    // getRun is tenant scoped.
    expect(
      await db.uow.withTenant(ctxB('d14-lr-get-b'), (tx) => db.playbooks.getRun(tx, runA1.id)),
    ).toBeNull();
    expect(
      await db.uow.withTenant(ctxA('d14-lr-get-x'), (tx) =>
        db.playbooks.getRun(tx, randomUUID()),
      ),
    ).toBeNull();
    const fetched = await db.uow.withTenant(ctxA('d14-lr-get'), (tx) =>
      db.playbooks.getRun(tx, runA2.id),
    );
    expect(fetched?.object_label).toBe('List A');

    for (const run of [runA2, runSecond, runBySecond]) {
      await db.uow.withTenant(ctxA(`d14-lr-c-${run.id}`), (tx) =>
        db.playbooks.cancelRun(tx, run.id),
      );
    }
    await db.uow.withTenant(ctxB('d14-lr-c-b'), (tx) => db.playbooks.cancelRun(tx, runB.id));
  });

  it('cancels only open runs', async () => {
    const playbook = await makePlaybook('d14-cancel');
    const objectId = await makeObject('contact', { name: 'Cancel Target' });
    const run = await startRun(playbook.id, objectId);
    const { db } = testDb;

    const cancelled = await db.uow.withTenant(ctxA('d14-cancel-1'), (tx) =>
      db.playbooks.cancelRun(tx, run.id),
    );
    expect(cancelled.state).toBe('CANCELLED');
    expect(cancelled.finished_at).not.toBeNull();
    await expectDomainError(
      db.uow.withTenant(ctxA('d14-cancel-2'), (tx) => db.playbooks.cancelRun(tx, run.id)),
      'CONFLICT',
    );

    const audits = await auditOutcomes('playbook_run', run.id);
    expect(audits).toHaveLength(2);
    expect(audits.map((row) => row.outcome).sort()).toEqual(['cancelled', 'started']);

    // A cancelled pair frees the slot for a new run.
    const again = await startRun(playbook.id, objectId);
    expect(again.state).toBe('OPEN');
    await db.uow.withTenant(ctxA('d14-cancel-3'), (tx) => db.playbooks.cancelRun(tx, again.id));
  });
});
