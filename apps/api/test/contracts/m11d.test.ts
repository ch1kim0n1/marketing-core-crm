import { randomUUID } from 'node:crypto';

import type { Capability, ImportJob, ImportState, TenantContext } from '@bc/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  ALL_CAPABILITIES,
  call,
  createTestApp,
  PRINCIPAL_A,
  TENANT_A,
  TENANT_B,
  type TestApp,
} from '../helpers.ts';

// M11d contract tests (contract v16): playbook and playbook-run routes plus
// the setup run routes. Synthetic data only; the setup queue is driven by
// calling runSetupTick through the harness deps like qa14 does.

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp({});
  ctx.store.seedCrmTypes(TENANT_A);
  ctx.store.seedCrmTypes(TENANT_B);
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

function tenantCtx(tenantId: string, principalId = PRINCIPAL_A): TenantContext {
  return {
    tenantId,
    principalId,
    requestId: 'test-driver-m11d',
    capabilities: new Set<Capability>(ALL_CAPABILITIES),
  };
}

async function contactTypeId(tenantId = TENANT_A): Promise<string> {
  return ctx.store.uow.withTenant(tenantCtx(tenantId), async (tx) => {
    const types = await ctx.store.objectTypes.listPublished(tx);
    const contact = types.find((type) => type.key === 'contact');
    if (contact === undefined) throw new Error('contact type missing');
    return contact.id;
  });
}

async function seedContact(name: string): Promise<{ id: string; typeId: string; version: number }> {
  const typeId = await contactTypeId();
  return ctx.store.uow.withTenant(tenantCtx(TENANT_A), async (tx) => {
    const record = await ctx.store.objects.create(tx, { type_id: typeId, data: { name } });
    return { id: record.id, typeId, version: record.version };
  });
}

const IMPORT_PATHS: Record<ImportState, readonly ImportState[]> = {
  CREATED: [],
  UPLOADING: ['UPLOADING'],
  UPLOADED: ['UPLOADING', 'UPLOADED'],
  SCANNING: ['UPLOADING', 'UPLOADED', 'SCANNING'],
  PROFILED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED'],
  MAPPING_PROPOSED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED'],
  REVIEW_REQUIRED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED'],
  VALIDATING: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING'],
  VALIDATED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING', 'VALIDATED'],
  AWAITING_APPROVAL: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING', 'VALIDATED', 'AWAITING_APPROVAL'],
  APPROVED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING', 'VALIDATED', 'AWAITING_APPROVAL', 'APPROVED'],
  IMPORTING: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING', 'VALIDATED', 'AWAITING_APPROVAL', 'APPROVED', 'IMPORTING'],
  RECONCILING: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING', 'VALIDATED', 'AWAITING_APPROVAL', 'APPROVED', 'IMPORTING', 'RECONCILING'],
  COMPLETE: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED', 'VALIDATING', 'VALIDATED', 'AWAITING_APPROVAL', 'APPROVED', 'IMPORTING', 'RECONCILING', 'COMPLETE'],
  FAILED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'FAILED'],
  CANCEL_REQUESTED: [],
  CANCELLED: [],
  NEEDS_REVIEW: [],
};

async function seedImportJob(state: ImportState = 'MAPPING_PROPOSED'): Promise<ImportJob> {
  const tctx = tenantCtx(TENANT_A);
  return ctx.store.uow.withTenant(tctx, async (tx) => {
    const artifact = await ctx.store.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      uploaded_by: tctx.principalId,
      filename: 'contacts.csv',
      size_bytes: 64,
    });
    let job = await ctx.store.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: tctx.principalId,
      metadata: { correlation_id: 'seed-setup' },
    });
    for (const next of IMPORT_PATHS[state]) {
      job = await ctx.store.imports.transition(tx, job.id, {
        from: job.state,
        to: next,
        expectedRevision: job.job_revision,
        actor: tctx.principalId,
      });
    }
    return job;
  });
}

async function createPlaybook(token = ctx.tokens.alice): Promise<{ id: string; key: string }> {
  const res = await call(ctx.app, {
    method: 'POST',
    path: '/v1/playbooks',
    ...authed(token),
    body: {
      key: `pb-${randomUUID().slice(0, 8)}`,
      title: 'Welcome series',
      description: 'Say hello',
      applies_to: 'contact',
      steps: [{ title: 'Send welcome email' }, { title: 'Book a call' }],
    },
    idempotencyKey: `pb-${randomUUID()}`,
  });
  expect(res.statusCode).toBe(200);
  const data = res.json().data as { id: string; key: string };
  return { id: data.id, key: data.key };
}

describe('playbook routes', () => {
  it('creates, lists, patches and isolates playbooks per tenant', async () => {
    const created = await createPlaybook();

    const list = await call(ctx.app, {
      method: 'GET',
      path: '/v1/playbooks',
      ...authed(ctx.tokens.alice),
    });
    expect(list.statusCode).toBe(200);
    const items = list.json().data as Array<{ id: string; key: string }>;
    expect(items.some((item) => item.id === created.id)).toBe(true);

    // Tenant B sees none of tenant A's playbooks.
    const other = await call(ctx.app, {
      method: 'GET',
      path: '/v1/playbooks',
      ...authed(ctx.tokens.bob, TENANT_B),
    });
    expect(other.statusCode).toBe(200);
    expect((other.json().data as unknown[]).length).toBe(0);

    const patched = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/playbooks/${created.id}`,
      ...authed(ctx.tokens.alice),
      body: { title: 'Renamed series', archived: true },
    });
    expect(patched.statusCode).toBe(200);
    const playbook = patched.json().data as { title: string; archived: boolean };
    expect(playbook.title).toBe('Renamed series');
    expect(playbook.archived).toBe(true);
  });

  it('rejects duplicate keys, bad keys and non-admin callers', async () => {
    const first = await createPlaybook();
    const dupe = await call(ctx.app, {
      method: 'POST',
      path: '/v1/playbooks',
      ...authed(ctx.tokens.alice),
      body: {
        key: first.key,
        title: 'Dupe',
        steps: [{ title: 'One' }],
      },
      idempotencyKey: `pb-${randomUUID()}`,
    });
    expect(dupe.statusCode).toBe(409);

    const badKey = await call(ctx.app, {
      method: 'POST',
      path: '/v1/playbooks',
      ...authed(ctx.tokens.alice),
      body: { key: 'Bad_Key', title: 'Bad', steps: [{ title: 'One' }] },
      idempotencyKey: `pb-${randomUUID()}`,
    });
    expect(badKey.statusCode).toBe(400);

    // carol is a viewer without workspace:admin.
    const forbidden = await call(ctx.app, {
      method: 'POST',
      path: '/v1/playbooks',
      ...authed(ctx.tokens.carol),
      body: { key: 'nope-key', title: 'Nope', steps: [{ title: 'One' }] },
      idempotencyKey: `pb-${randomUUID()}`,
    });
    expect(forbidden.statusCode).toBe(403);
  });

  it('installs the twelve starters idempotently', async () => {
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/playbooks/starters',
      ...authed(ctx.tokens.alice),
    });
    expect(first.statusCode).toBe(200);
    const firstBody = first.json().data as { installed: number; total: number };
    expect(firstBody.total).toBe(12);
    expect(firstBody.installed).toBe(12);

    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/playbooks/starters',
      ...authed(ctx.tokens.alice),
    });
    expect((second.json().data as { installed: number }).installed).toBe(0);
  });
});

describe('playbook run routes', () => {
  it('starts a run, ticks steps to done, and cancels', async () => {
    const playbook = await createPlaybook();
    const contact = await seedContact('Ada Example');

    const started = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbooks/${playbook.id}/runs`,
      ...authed(ctx.tokens.alice),
      body: { object_id: contact.id },
      idempotencyKey: `run-${randomUUID()}`,
    });
    expect(started.statusCode).toBe(200);
    const run = started.json().data as {
      id: string;
      state: string;
      steps: Array<{ title: string; done: boolean }>;
      object_label: string;
    };
    expect(run.state).toBe('OPEN');
    expect(run.steps).toHaveLength(2);
    expect(run.object_label).toBe('Ada Example');

    // Duplicate open run on the same record conflicts.
    const dupe = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbooks/${playbook.id}/runs`,
      ...authed(ctx.tokens.alice),
      body: { object_id: contact.id },
      idempotencyKey: `run-${randomUUID()}`,
    });
    expect(dupe.statusCode).toBe(409);

    // Tick the first step; the run stays open.
    const step1 = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/playbook-runs/${run.id}/steps/0`,
      ...authed(ctx.tokens.alice),
      body: { done: true },
    });
    expect(step1.statusCode).toBe(200);
    expect((step1.json().data as { state: string }).state).toBe('OPEN');

    // Tick the last step; the run becomes DONE.
    const step2 = await call(ctx.app, {
      method: 'PATCH',
      path: `/v1/playbook-runs/${run.id}/steps/1`,
      ...authed(ctx.tokens.alice),
      body: { done: true },
    });
    expect((step2.json().data as { state: string }).state).toBe('DONE');

    // A finished run cannot be cancelled.
    const late = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbook-runs/${run.id}/cancel`,
      ...authed(ctx.tokens.alice),
    });
    expect(late.statusCode).toBe(409);
  });

  it('enforces applies_to, record existence and tenant isolation', async () => {
    const playbook = await createPlaybook(); // applies_to contact
    const deal = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), async (tx) => {
      const types = await ctx.store.objectTypes.listPublished(tx);
      const dealType = types.find((type) => type.key === 'deal');
      if (dealType === undefined) throw new Error('deal type missing');
      return ctx.store.objects.create(tx, {
        type_id: dealType.id,
        data: { title: 'Big deal', currency: 'USD' },
      });
    });

    // Deal record does not match applies_to contact.
    const wrongType = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbooks/${playbook.id}/runs`,
      ...authed(ctx.tokens.alice),
      body: { object_id: deal.id },
      idempotencyKey: `run-${randomUUID()}`,
    });
    expect(wrongType.statusCode).toBe(400);

    // Unknown record is a 404.
    const missing = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbooks/${playbook.id}/runs`,
      ...authed(ctx.tokens.alice),
      body: { object_id: randomUUID() },
      idempotencyKey: `run-${randomUUID()}`,
    });
    expect(missing.statusCode).toBe(404);

    // Tenant B cannot start a run on tenant A's playbook.
    const crossTenant = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbooks/${playbook.id}/runs`,
      ...authed(ctx.tokens.bob, TENANT_B),
      body: { object_id: randomUUID() },
      idempotencyKey: `run-${randomUUID()}`,
    });
    expect(crossTenant.statusCode).toBe(404);
  });

  it('lists runs with mine filter and cancels an open run', async () => {
    const playbook = await createPlaybook();
    const contact = await seedContact('Bo Example');
    const started = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbooks/${playbook.id}/runs`,
      ...authed(ctx.tokens.alice),
      body: { object_id: contact.id },
      idempotencyKey: `run-${randomUUID()}`,
    });
    const run = started.json().data as { id: string };

    const mine = await call(ctx.app, {
      method: 'GET',
      path: '/v1/playbook-runs?mine=true',
      ...authed(ctx.tokens.alice),
    });
    expect(mine.statusCode).toBe(200);
    const items = mine.json().data as Array<{ id: string; started_by: string }>;
    expect(items.some((item) => item.id === run.id)).toBe(true);

    const cancelled = await call(ctx.app, {
      method: 'POST',
      path: `/v1/playbook-runs/${run.id}/cancel`,
      ...authed(ctx.tokens.alice),
    });
    expect(cancelled.statusCode).toBe(200);
    expect((cancelled.json().data as { state: string }).state).toBe('CANCELLED');
  });
});

describe('setup run routes', () => {
  it('creates a run, polls it, and undoes a finished run', async () => {
    const job = await seedImportJob('MAPPING_PROPOSED');
    const create = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(create.statusCode).toBe(200);
    const run = create.json().data as {
      id: string;
      state: string;
      items: Array<{ import_id: string; status: string; label: string }>;
      readiness: unknown;
      suggestions: unknown[];
    };
    expect(run.items).toHaveLength(1);
    expect(run.items[0]?.import_id).toBe(job.id);
    // No profile means the item parks in needs_review and the run finishes.
    expect(run.state).toBe('NEEDS_REVIEW');
    expect(run.items[0]?.status).toBe('needs_review');

    // A second run over the same import conflicts while the first exists.
    const replay = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(replay.statusCode).toBe(409);

    const got = await call(ctx.app, {
      method: 'GET',
      path: `/v1/setup/runs/${run.id}`,
      ...authed(ctx.tokens.alice),
    });
    expect(got.statusCode).toBe(200);
    expect((got.json().data as { id: string }).id).toBe(run.id);

    const list = await call(ctx.app, {
      method: 'GET',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
    });
    expect(list.statusCode).toBe(200);
    expect((list.json().data as unknown[]).length).toBeGreaterThanOrEqual(1);

    const undone = await call(ctx.app, {
      method: 'POST',
      path: `/v1/setup/runs/${run.id}/undo`,
      ...authed(ctx.tokens.alice),
    });
    expect(undone.statusCode).toBe(200);
    expect((undone.json().data as { state: string }).state).toBe('UNDONE');
  });

  it('rejects bad input and missing capabilities', async () => {
    const job = await seedImportJob('MAPPING_PROPOSED');

    const empty = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(empty.statusCode).toBe(400);

    const dupes = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [job.id, job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(dupes.statusCode).toBe(400);

    // carol lacks import:create.
    const forbidden = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.carol),
      body: { import_ids: [job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(forbidden.statusCode).toBe(403);

    // A second run over the same import conflicts.
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(first.statusCode).toBe(200);
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    expect(second.statusCode).toBe(409);
  });

  it('does not let API keys undo a setup run', async () => {
    const job = await seedImportJob('MAPPING_PROPOSED');
    const created = await call(ctx.app, {
      method: 'POST',
      path: '/v1/setup/runs',
      ...authed(ctx.tokens.alice),
      body: { import_ids: [job.id] },
      idempotencyKey: `setup-${randomUUID()}`,
    });
    const run = created.json().data as { id: string };

    const keyRes = await call(ctx.app, {
      method: 'POST',
      path: '/v1/api-keys',
      ...authed(ctx.tokens.alice),
      body: { name: `key-${randomUUID()}`, scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    const secret = keyRes.json().data.secret as string;

    const undo = await call(ctx.app, {
      method: 'POST',
      path: `/v1/setup/runs/${run.id}/undo`,
      token: secret,
      workspace: TENANT_A,
    });
    expect(undo.statusCode).toBe(403);
  });
});
