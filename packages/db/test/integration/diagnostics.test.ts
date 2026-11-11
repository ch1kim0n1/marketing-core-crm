import { randomBytes, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';

import { ctxFor, setupTestDb, withGuc, type TestDb } from './helpers.ts';

// M11c database tests (lane db13): readiness collection and diagnostic
// snapshots. One throwaway database per run with the d13_ prefix. All records
// are synthetic. NOW is fixed so every day-based boundary is deterministic.
//
// dev-roles.sql does not grant bc_runtime DML on the four public tables added
// by migration 0010 yet (reported to the orchestrator). ensureRuntimeGrants
// applies the same grant list the file will carry once it lands.

const NOW = new Date();
const DAY_MS = 24 * 60 * 60 * 1000;

let testDb: TestDb;
let pipelineTypeId: string;
let dealContactTypeId: string;

async function ensureRuntimeGrants(): Promise<void> {
  await testDb.admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON
       public.connector_accounts,
       public.connector_oauth_states,
       public.connector_sync_runs,
       public.diagnostic_snapshots
     TO bc_runtime`,
  );
}

beforeAll(async () => {
  testDb = await setupTestDb('d13_');
  await ensureRuntimeGrants();
  const { tenantA } = testDb;
  const { rows: types } = await testDb.admin.query<{ id: string }>(
    `SELECT id FROM public.object_types WHERE tenant_id = $1 AND key = 'pipeline'`,
    [tenantA.tenantId],
  );
  pipelineTypeId = types[0]?.id ?? '';
  const { rows: rels } = await testDb.admin.query<{ id: string }>(
    `SELECT id FROM public.relation_types WHERE tenant_id = $1 AND key = 'deal_contact'`,
    [tenantA.tenantId],
  );
  dealContactTypeId = rels[0]?.id ?? '';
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

function hex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

interface ObjectSeed {
  tenantId: string;
  typeId: string;
  data: Record<string, unknown>;
  updatedAt?: Date;
  deletedAt?: Date | null;
}

async function insertObject(seed: ObjectSeed): Promise<string> {
  const { rows } = await testDb.admin.query<{ id: string }>(
    `INSERT INTO public.objects (tenant_id, type_id, data, updated_at, deleted_at)
     VALUES ($1, $2, $3::jsonb, COALESCE($4::timestamptz, now()), $5::timestamptz)
     RETURNING id`,
    [
      seed.tenantId,
      seed.typeId,
      JSON.stringify(seed.data),
      seed.updatedAt?.toISOString() ?? null,
      seed.deletedAt?.toISOString() ?? null,
    ],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error('object insert returned no id');
  return id;
}

async function insertRelation(
  tenantId: string,
  relationTypeId: string,
  sourceId: string,
  targetId: string,
): Promise<void> {
  await testDb.admin.query(
    `INSERT INTO public.object_relations (tenant_id, relation_type_id, source_id, target_id)
     VALUES ($1, $2, $3, $4)`,
    [tenantId, relationTypeId, sourceId, targetId],
  );
}

function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS);
}

function daysAhead(days: number): Date {
  return new Date(NOW.getTime() + days * DAY_MS);
}

async function collectFor(tenantId: string, principalId: string) {
  const { db } = testDb;
  return db.uow.withTenant(ctxFor({ ...testDb.tenantA, tenantId, principalId }), (tx) =>
    db.diagnostics.collect(tx, NOW),
  );
}

describe('readiness collect', () => {
  it('counts contacts, deals, records and examples on a hand-built tenant', async () => {
    const { tenantA } = testDb;
    const t = tenantA.typeIds;

    // Pipeline: 'signed' is marked won, 'dead' is marked kind lost, and
    // 'closed_won' stays unmarked so the name fallback must catch it.
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: pipelineTypeId,
      data: {
        name: 'Sales',
        stages: [
          { key: 'prospect', name: 'Prospect', position: 0 },
          { key: 'signed', name: 'Signed', position: 1, won: true },
          { key: 'dead', name: 'Dead', position: 2, kind: 'lost' },
          { key: 'closed_won', name: 'Closed Won', position: 3 },
        ],
      },
    });

    const company1 = await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.company,
      data: { name: 'Acme Corp', domain: 'acme.example.test' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.company,
      data: { name: 'Beta Inc', domain: 'beta.example.test' },
    });

    const c1 = await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { name: 'Ada Lovelace', email: 'ada@example.test' },
    });
    const c2 = await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { name: '   ', email: 'ADA@example.test' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { name: 'Grace Hopper', email: 'not-an-email' },
    });
    const c4 = await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { name: 'Alan Turing' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { email: 'five@example.test' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { name: 'Archived Ann', email: 'arch@example.test' },
      deletedAt: NOW,
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.contact,
      data: { name: 'Old Timer', email: 'old@example.test' },
      updatedAt: daysAgo(100),
    });
    await insertRelation(tenantA.tenantId, tenantA.relationTypeId, c1, company1);

    const d1 = await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: {
        title: 'Big deal',
        amount_minor: 50000,
        currency: 'USD',
        stage: 'prospect',
        expected_close: '2026-06-01',
      },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'No amount deal', stage: 'prospect' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'Stale deal', amount_minor: 100, stage: 'prospect' },
      updatedAt: daysAgo(40),
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'Signed deal', amount_minor: 200, stage: 'signed' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'Dead deal', amount_minor: 10, stage: 'dead' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'Regex won', amount_minor: 300, stage: 'closed_won' },
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'Orphan deal', amount_minor: 50, stage: 'prospect' },
    });
    // Exactly on the 30 day boundary: strictly older is stale, equal is not.
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: {
        title: 'Boundary deal',
        amount_minor: 75,
        stage: 'prospect',
        expected_close: '2026-07-01',
      },
      updatedAt: new Date(NOW.getTime() - 30 * DAY_MS),
    });
    await insertObject({
      tenantId: tenantA.tenantId,
      typeId: t.deal,
      data: { title: 'Archived deal', amount_minor: 10, stage: 'prospect' },
      deletedAt: NOW,
    });
    await insertRelation(tenantA.tenantId, dealContactTypeId, d1, c1);

    const raw = await collectFor(tenantA.tenantId, tenantA.principalId);

    expect(raw.contacts).toEqual({
      total: 6,
      with_name: 4,
      with_email: 5,
      valid_email: 4,
      duplicate_email_rows: 2,
      with_company: 1,
      ready_for_questions: 3,
    });
    expect(raw.deals).toEqual({
      total: 8,
      open: 5,
      open_with_amount: 4,
      open_with_close_date: 2,
      open_stale_30d: 1,
      with_contact: 1,
      ready_for_questions: 7,
    });
    // contacts 6 + companies 2 + deals 8; the 100 day old contact is the only
    // record outside the 90 day window.
    expect(raw.records_total).toBe(16);
    expect(raw.records_touched_90d).toBe(15);

    const ex = raw.examples;
    expect(ex.contacts_without_email).toEqual([{ id: c4, label: 'Alan Turing' }]);
    expect(ex.duplicate_emails).toHaveLength(2);
    expect(ex.duplicate_emails.map((e) => e.id).sort()).toEqual([c1, c2].sort());
    expect(ex.deals_without_amount).toEqual([{ id: expect.any(String), label: 'No amount deal' }]);
    expect(ex.stale_deals).toEqual([{ id: expect.any(String), label: 'Stale deal' }]);
    expect(ex.contacts_without_company).toHaveLength(5);
    expect(ex.deals_without_contact).toHaveLength(5);
    for (const list of Object.values(ex)) {
      expect(list.length).toBeLessThanOrEqual(5);
    }
    // The nameless contact falls back to its email as the label.
    const dupLabels = ex.duplicate_emails.map((e) => e.label);
    expect(dupLabels).toContain('Ada Lovelace');
    expect(dupLabels).toContain('ADA@example.test');
  });

  it('counts members, invitations, api keys, waiting plans and the ai flag', async () => {
    const { tenantA } = testDb;

    // A second member on the admin role: managers count owner or admin.
    // The membership directory trigger runs as bc_migrator under forced RLS,
    // so the writes need the tenant GUC.
    await withGuc(testDb.admin, tenantA.tenantId, async () => {
      const { rows: principals } = await testDb.admin.query<{ id: string }>(
        `INSERT INTO public.principals (tenant_id, subject, kind)
         VALUES ($1, $2, 'user') RETURNING id`,
        [tenantA.tenantId, `d13-staff-${randomUUID()}`],
      );
      const id = principals[0]?.id ?? '';
      const { rows: roles } = await testDb.admin.query<{ id: string }>(
        `SELECT id FROM public.roles WHERE tenant_id = $1 AND name = 'admin'`,
        [tenantA.tenantId],
      );
      await testDb.admin.query(
        `INSERT INTO public.memberships (tenant_id, principal_id, role_id) VALUES ($1, $2, $3)`,
        [tenantA.tenantId, id, roles[0]?.id],
      );
    });

    const invite = (overrides: { expires: Date; accepted?: boolean; revoked?: boolean }) =>
      testDb.admin.query(
        `INSERT INTO public.workspace_invitations
           (tenant_id, role_id, email_normalized, token_sha256, created_by, expires_at, accepted_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          tenantA.tenantId,
          tenantA.roleId,
          `invite-${randomUUID()}@example.test`,
          hex(32),
          tenantA.principalId,
          overrides.expires.toISOString(),
          overrides.accepted === true ? NOW.toISOString() : null,
          overrides.revoked === true ? NOW.toISOString() : null,
        ],
      );
    await invite({ expires: daysAhead(1) });
    await invite({ expires: daysAgo(1) });
    await invite({ expires: daysAhead(1), accepted: true });
    await invite({ expires: daysAhead(1), revoked: true });

    const apiKey = (overrides: { lastUsed: Date | null; revoked?: boolean }) =>
      testDb.admin.query(
        `INSERT INTO public.api_keys
           (tenant_id, principal_id, key_id, secret_sha256, name, scope, last_used_at, revoked_at)
         VALUES ($1, $2, $3, $4, $5, 'read', $6, $7)`,
        [
          tenantA.tenantId,
          tenantA.principalId,
          hex(8),
          hex(32),
          `key-${randomUUID().slice(0, 8)}`,
          overrides.lastUsed?.toISOString() ?? null,
          overrides.revoked === true ? NOW.toISOString() : null,
        ],
      );
    await apiKey({ lastUsed: null });
    await apiKey({ lastUsed: daysAgo(100) });
    await apiKey({ lastUsed: daysAgo(10) });
    await apiKey({ lastUsed: NOW });
    await apiKey({ lastUsed: null, revoked: true });

    const agentPlan = (overrides: { state: string; created: Date; expires: Date }) =>
      testDb.admin.query(
        `INSERT INTO public.agent_plans
           (tenant_id, principal_id, plan_hash, state, steps, expires_at, created_at)
         VALUES ($1, $2, $3, $4, '[{"type":"object.update"}]'::jsonb, $5, $6)`,
        [
          tenantA.tenantId,
          tenantA.principalId,
          hex(32),
          overrides.state,
          overrides.expires.toISOString(),
          overrides.created.toISOString(),
        ],
      );
    await agentPlan({ state: 'PROPOSED', created: daysAgo(4), expires: daysAhead(1) });
    await agentPlan({ state: 'PROPOSED', created: daysAgo(1), expires: daysAhead(1) });
    await agentPlan({ state: 'PROPOSED', created: daysAgo(4), expires: daysAgo(1) });
    await agentPlan({ state: 'DONE', created: daysAgo(4), expires: daysAhead(1) });

    const before = await collectFor(tenantA.tenantId, tenantA.principalId);
    expect(before.ai_enabled).toBe(true);
    expect(before.members).toEqual({ total: 2, owners: 1, managers: 2 });
    expect(before.invitations_expired).toBe(1);
    expect(before.api_keys_idle).toBe(2);
    expect(before.agent_plans_waiting_3d).toBe(1);

    await testDb.admin.query(
      `INSERT INTO public.workspace_settings (tenant_id, ai_enabled) VALUES ($1, false)`,
      [tenantA.tenantId],
    );
    const after = await collectFor(tenantA.tenantId, tenantA.principalId);
    expect(after.ai_enabled).toBe(false);
  });

  it('saves and lists snapshots newest first with a bounded limit', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'snap-1');

    const first = await db.uow.withTenant(ctx, (tx) =>
      db.diagnostics.saveSnapshot(tx, { overall_level: 4, areas: { data_quality: 5, pipeline_hygiene: null } }),
    );
    expect(first.created_by).toBe(tenantA.principalId);
    expect(first.overall_level).toBe(4);
    expect(first.areas).toEqual({ data_quality: 5, pipeline_hygiene: null });
    expect(first.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const second = await db.uow.withTenant(ctxFor(tenantA, 'snap-2'), (tx) =>
      db.diagnostics.saveSnapshot(tx, { overall_level: null, areas: {} }),
    );
    expect(second.overall_level).toBeNull();

    const listed = await db.uow.withTenant(ctxFor(tenantA, 'snap-3'), (tx) =>
      db.diagnostics.listSnapshots(tx, 10),
    );
    expect(listed.length).toBeGreaterThanOrEqual(2);
    expect(listed[0]?.id).toBe(second.id);
    expect(listed[0]?.created_by).toBe(tenantA.principalId);

    const one = await db.uow.withTenant(ctxFor(tenantA, 'snap-4'), (tx) =>
      db.diagnostics.listSnapshots(tx, 1),
    );
    expect(one).toHaveLength(1);
    expect(one[0]?.id).toBe(second.id);

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'snap-5'), (tx) => db.diagnostics.listSnapshots(tx, 0)),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'snap-6'), (tx) => db.diagnostics.listSnapshots(tx, 51)),
      'VALIDATION_ERROR',
    );

    // The audit trail records the snapshot write.
    const { rows } = await testDb.admin.query<{ outcome: string; capability: string }>(
      `SELECT outcome, capability FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'diagnostic_snapshot' AND target_id = $2`,
      [tenantA.tenantId, first.id],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.capability).toBe('audit:read');
  });

  it('sees an empty report for a tenant with no records', async () => {
    const { tenantB } = testDb;
    const raw = await collectFor(tenantB.tenantId, tenantB.principalId);
    expect(raw.contacts.total).toBe(0);
    expect(raw.deals.total).toBe(0);
    expect(raw.records_total).toBe(0);
    expect(raw.records_touched_90d).toBe(0);
    expect(raw.members.total).toBe(1);
    expect(raw.ai_enabled).toBe(true);
    for (const list of Object.values(raw.examples)) {
      expect(list).toEqual([]);
    }
  });

  // Keep this test last: it fills tenant-b with 20,000 contacts, which the
  // empty-tenant check above must not see.
  it('collects a 20,000 contact tenant in under one second', async () => {
    const { tenantB } = testDb;
    await testDb.admin.query(
      `INSERT INTO public.objects (tenant_id, type_id, data)
       SELECT $1, $2, jsonb_build_object(
         'name', 'Sample Person ' || g,
         'email', 'person' || g || '@example.test')
       FROM generate_series(1, 20000) AS g`,
      [tenantB.tenantId, tenantB.typeIds.contact],
    );

    const started = performance.now();
    const raw = await collectFor(tenantB.tenantId, tenantB.principalId);
    const elapsedMs = performance.now() - started;
    console.info(`diagnostics collect on 20000 contacts: ${elapsedMs.toFixed(1)} ms`);

    expect(raw.contacts.total).toBe(20000);
    expect(raw.records_total).toBe(20000);
    expect(elapsedMs).toBeLessThan(1000);
  });
});
