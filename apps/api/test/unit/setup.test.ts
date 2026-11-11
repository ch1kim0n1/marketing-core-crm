import { randomUUID } from 'node:crypto';

import type {
  Capability,
  ImportJob,
  ImportJobMetadata,
  ImportState,
  MappingIr,
  TenantContext,
} from '@bc/contracts';
import { describe, expect, it } from 'vitest';

import type { ApiDeps } from '../../src/routes.ts';
import { advanceSetupRun, runSetupTick } from '../../src/setup/orchestrator.ts';
import { createFakeMappingValidator } from '../fakes/mapping.ts';
import { createMemoryStore } from '../fakes/memory-store.ts';

// M11d orchestrator unit tests: every branch of evaluateItem and the tick
// loop, against the in-memory repositories. Synthetic data only.

const TENANT = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const ALL_CAPS = [
  'object:read',
  'object:create',
  'object:update',
  'object:delete',
  'import:create',
  'import:approve',
  'import:execute',
  'import:read',
  'workspace:admin',
  'agent:propose',
  'agent:approve',
] as Capability[];

function ctxFor(capabilities: Iterable<Capability> = ALL_CAPS, principalId = PRINCIPAL): TenantContext {
  return {
    tenantId: TENANT,
    principalId,
    requestId: 'req-setup-unit',
    capabilities: new Set(capabilities),
  };
}

function depsFor(
  store: ReturnType<typeof createMemoryStore>,
  setupConfig?: Partial<NonNullable<ApiDeps['setupConfig']>>,
): ApiDeps {
  return {
    uow: store.uow,
    objects: store.objects,
    objectTypes: store.objectTypes,
    relationTypes: store.relationTypes,
    relations: store.relations,
    imports: store.imports,
    importQueue: store.importQueue,
    setup: store.setup,
    setupQueue: store.setupQueue,
    playbooks: store.playbooks,
    diagnostics: store.diagnostics,
    access: store.access,
    mapping: createFakeMappingValidator(),
    setupConfig: {
      minConfidence: 0.8,
      maxInvalidPercent: 5,
      maxInvalidRows: 200,
      tickMs: 3000,
      autoEnabled: true,
      ...setupConfig,
    },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  } as unknown as ApiDeps;
}

const PATHS: Record<ImportState, readonly ImportState[]> = {
  CREATED: [],
  UPLOADING: ['UPLOADING'],
  UPLOADED: ['UPLOADING', 'UPLOADED'],
  SCANNING: ['UPLOADING', 'UPLOADED', 'SCANNING'],
  PROFILED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED'],
  MAPPING_PROPOSED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED'],
  REVIEW_REQUIRED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'PROFILED', 'MAPPING_PROPOSED', 'REVIEW_REQUIRED'],
  VALIDATING: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
  ],
  VALIDATED: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
  ],
  AWAITING_APPROVAL: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
    'AWAITING_APPROVAL',
  ],
  APPROVED: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
    'AWAITING_APPROVAL',
    'APPROVED',
  ],
  IMPORTING: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
    'AWAITING_APPROVAL',
    'APPROVED',
    'IMPORTING',
  ],
  RECONCILING: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
    'AWAITING_APPROVAL',
    'APPROVED',
    'IMPORTING',
    'RECONCILING',
  ],
  COMPLETE: [
    'UPLOADING',
    'UPLOADED',
    'SCANNING',
    'PROFILED',
    'MAPPING_PROPOSED',
    'REVIEW_REQUIRED',
    'VALIDATING',
    'VALIDATED',
    'AWAITING_APPROVAL',
    'APPROVED',
    'IMPORTING',
    'RECONCILING',
    'COMPLETE',
  ],
  FAILED: ['UPLOADING', 'UPLOADED', 'SCANNING', 'FAILED'],
  CANCEL_REQUESTED: [],
  CANCELLED: [],
  NEEDS_REVIEW: [],
};

interface Seeded {
  readonly job: ImportJob;
  readonly ctx: TenantContext;
}

async function seedJob(
  store: ReturnType<typeof createMemoryStore>,
  state: ImportState,
  metadataPatch?: ImportJobMetadata,
  ctx: TenantContext = ctxFor(),
): Promise<Seeded> {
  await store.seedCrmTypes(TENANT);
  const { job } = await store.uow.withTenant(ctx, async (tx) => {
    const artifact = await store.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256: randomUUID().replaceAll('-', '').padEnd(64, '0'),
      uploaded_by: ctx.principalId,
      filename: 'contacts.csv',
      size_bytes: 128,
    });
    let job = await store.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: ctx.principalId,
      metadata: { correlation_id: 'seed-setup' },
    });
    for (const next of PATHS[state]) {
      job = await store.imports.transition(tx, job.id, {
        from: job.state,
        to: next,
        expectedRevision: job.job_revision,
        actor: ctx.principalId,
      });
    }
    if (metadataPatch !== undefined) {
      await store.imports.patchMetadata(tx, job.id, metadataPatch);
      job = (await store.imports.getJob(tx, job.id))!;
    }
    return { job };
  });
  return { job, ctx };
}

function suggestionFor(artifactId: string, patch?: Partial<MappingIr>): MappingIr {
  return {
    version: '1',
    source: { artifact_id: artifactId, table: 'contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [
      { source: 'Full Name', target: 'name', transform: 'trim' },
      { source: 'Email Address', target: 'email', transform: 'trim_lower' },
    ],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
    ...patch,
  } as MappingIr;
}

function eligibleProfile(artifactId: string, patch?: Record<string, unknown>): ImportJobMetadata {
  // Callers either pass nothing (the default eligible profile) or a full
  // `profile` override for the negative cases.
  const profile =
    patch !== undefined && 'profile' in patch
      ? patch.profile
      : {
          tables: [
            {
              key: 'contacts',
              row_count: 2,
              columns: [{ name: 'Full Name' }, { name: 'Email Address' }],
              key_candidates: [],
              relation_candidates: [],
            },
          ],
          suggested_mappings: [suggestionFor(artifactId)],
          warnings: [],
          ...patch,
        };
  return { profile } as ImportJobMetadata;
}

// The setup queue resolves the acting principal's grants from the member
// directory, so tests seed one before ticking.
function seedMember(
  store: ReturnType<typeof createMemoryStore>,
  capabilities: readonly string[] = ALL_CAPS,
): void {
  store.seedMember(TENANT, {
    principal_id: PRINCIPAL,
    role: 'owner',
    capabilities: [...capabilities],
    created_at: '2026-01-01T00:00:00.000Z',
    role_id: randomUUID(),
    email: null,
  });
}

async function createSetupRun(
  store: ReturnType<typeof createMemoryStore>,
  seeded: Seeded[],
): Promise<string> {
  seedMember(store);
  const first = seeded[0];
  if (first === undefined) throw new Error('no seeded imports');
  return store.uow.withTenant(first.ctx, async (tx) => {
    const run = await store.setup.create(
      tx,
      seeded.map((item) => ({ import_id: item.job.id, label: 'contacts.csv', source: 'file' })),
    );
    return run.id;
  });
}

async function getRun(store: ReturnType<typeof createMemoryStore>, ctx: TenantContext, runId: string) {
  return store.uow.withTenant(ctx, (tx) => store.setup.get(tx, runId));
}

describe('runSetupTick: MAPPING_PROPOSED', () => {
  it('saves an eligible suggestion and enqueues validation', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    // Patch profile after seeding because the artifact id is inside the job.
    const meta = eligibleProfile(seeded.job.artifact_id);
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const job = await store.uow.withTenant(seeded.ctx, (tx) => store.imports.getJob(tx, seeded.job.id));
    expect(job?.state).toBe('VALIDATING');
    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.state).toBe('RUNNING');
    expect(run?.items[0]?.status).toBe('working');
  });

  it('moves to needs_review when confidence is below the threshold', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const ir = suggestionFor(seeded.job.artifact_id, {
      fields: [{ source: 'Full Name', target: 'phone', transform: 'trim' }],
    });
    // phone vs fullname has no synonym: confidence falls back to 0.5.
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: {
        tables: [
          {
            key: 'contacts',
            row_count: 2,
            columns: [{ name: 'Full Name' }],
            key_candidates: [],
            relation_candidates: [],
          },
        ],
        suggested_mappings: [ir],
        warnings: [],
      },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('confidence');
    const job = await store.uow.withTenant(seeded.ctx, (tx) => store.imports.getJob(tx, seeded.job.id));
    expect(job?.state).toBe('MAPPING_PROPOSED');
  });

  it('lets one unmapped column through and notes it', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: {
        tables: [
          {
            key: 'contacts',
            row_count: 2,
            columns: [{ name: 'Full Name' }, { name: 'Email Address' }, { name: 'Nickname' }],
            key_candidates: [],
            relation_candidates: [],
          },
        ],
        suggested_mappings: [suggestionFor(seeded.job.artifact_id)],
        warnings: [],
      },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('working');
    expect(run?.items[0]?.notes.join(' ')).toContain('Nickname');
  });

  it('moves to needs_review when most columns are unmapped', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: {
        tables: [
          {
            key: 'contacts',
            row_count: 2,
            columns: [{ name: 'Full Name' }, { name: 'Nickname' }, { name: 'Shoe size' }, { name: 'Pet' }],
            key_candidates: [],
            relation_candidates: [],
          },
        ],
        suggested_mappings: [suggestionFor(seeded.job.artifact_id)],
        warnings: [],
      },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('most columns');
  });

  it('moves to needs_review when a required field is unmapped', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const ir = suggestionFor(seeded.job.artifact_id, {
      fields: [{ source: 'Email Address', target: 'email', transform: 'trim_lower' }],
    });
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: {
        tables: [
          {
            key: 'contacts',
            row_count: 2,
            columns: [{ name: 'Email Address' }],
            key_candidates: [],
            relation_candidates: [],
          },
        ],
        suggested_mappings: [ir],
        warnings: [],
      },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('name');
  });

  it('moves to needs_review when there is no suggestion', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: {
        tables: [
          {
            key: 'contacts',
            row_count: 2,
            columns: [{ name: 'Full Name' }],
            key_candidates: [],
            relation_candidates: [],
          },
        ],
        suggested_mappings: [],
        warnings: [],
      },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('no mapping suggestion');
  });

  it('does not overwrite a mapping a human changed', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id);
    await store.uow.withTenant(seeded.ctx, async (tx) => {
      await store.imports.patchMetadata(tx, seeded.job.id, meta);
      // Simulate a human edit: a revision authored by someone else exists.
      await store.imports.addMappingRevision(tx, seeded.job.id, {
        ir: suggestionFor(seeded.job.artifact_id),
        ir_sha256: 'a'.repeat(64),
        created_by: OTHER,
      });
    });
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('changed');
  });

  it('moves to needs_review when the caller lost import permissions', async () => {
    const store = createMemoryStore();
    const weak = ctxFor(['object:read']);
    const seeded = await seedJob(store, 'MAPPING_PROPOSED', undefined, weak);
    const meta = eligibleProfile(seeded.job.artifact_id);
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await store.uow.withTenant(seeded.ctx, async (tx) => {
      const run = await store.setup.create(tx, [
        { import_id: seeded.job.id, label: 'contacts.csv', source: 'file' },
      ]);
      return run.id;
    });
    seedMember(store, ['object:read']);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('can no longer approve imports');
  });
});

describe('runSetupTick: VALIDATED and AWAITING_APPROVAL', () => {
  async function seedValidated(store: ReturnType<typeof createMemoryStore>) {
    const seeded = await seedJob(store, 'VALIDATED');
    const ctx = seeded.ctx;
    await store.uow.withTenant(ctx, async (tx) => {
      await store.imports.addMappingRevision(tx, seeded.job.id, {
        ir: suggestionFor(seeded.job.artifact_id),
        ir_sha256: 'b'.repeat(64),
        created_by: ctx.principalId,
      });
      await store.imports.saveValidationRun(tx, {
        import_id: seeded.job.id,
        compiled_plan_id: randomUUID(),
        validation_sha256: 'c'.repeat(64),
        status: 'VALID',
        summary: {
          parsed: 100,
          valid: 95,
          quarantined: 5,
          skipped: 0,
          unresolved_relations: 0,
          warnings: [],
          warning_counts: {},
          errors: [],
          unmapped_columns: [],
        },
      });
    });
    return seeded;
  }

  it('approves and executes an import inside the thresholds', async () => {
    const store = createMemoryStore();
    const seeded = await seedValidated(store);
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const job = await store.uow.withTenant(seeded.ctx, (tx) => store.imports.getJob(tx, seeded.job.id));
    expect(job?.state).toBe('IMPORTING');
    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('working');
  });

  it('boundary: 5 of 100 bad rows passes, 6 fails', async () => {
    const store = createMemoryStore();
    const bad = await seedValidated(store);
    await store.uow.withTenant(bad.ctx, async (tx) => {
      // The fake returns the most recently saved run as latest.
      await store.imports.saveValidationRun(tx, {
        import_id: bad.job.id,
        compiled_plan_id: randomUUID(),
        validation_sha256: 'd'.repeat(64),
        status: 'WARNINGS',
        summary: {
          parsed: 100,
          valid: 94,
          quarantined: 6,
          skipped: 0,
          unresolved_relations: 0,
          warnings: [],
          warning_counts: {},
          errors: [],
          unmapped_columns: [],
        },
      });
    });
    const runId = await createSetupRun(store, [bad]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, bad.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('6 of 100');
  });

  it('boundary: 200 bad rows passes, 201 fails when percent allows', async () => {
    const store = createMemoryStore();
    const seeded = await seedValidated(store);
    await store.uow.withTenant(seeded.ctx, async (tx) => {
      await store.imports.saveValidationRun(tx, {
        import_id: seeded.job.id,
        compiled_plan_id: randomUUID(),
        validation_sha256: 'e'.repeat(64),
        status: 'WARNINGS',
        summary: {
          parsed: 5000,
          valid: 4799,
          quarantined: 201,
          skipped: 0,
          unresolved_relations: 0,
          warnings: [],
          warning_counts: {},
          errors: [],
          unmapped_columns: [],
        },
      });
    });
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('201 of 5000');
  });

  it('moves to needs_review when validation failed with row errors', async () => {
    const store = createMemoryStore();
    const seeded = await seedValidated(store);
    await store.uow.withTenant(seeded.ctx, async (tx) => {
      await store.imports.saveValidationRun(tx, {
        import_id: seeded.job.id,
        compiled_plan_id: randomUUID(),
        validation_sha256: 'f'.repeat(64),
        status: 'FAILED',
        summary: {
          parsed: 10,
          valid: 0,
          quarantined: 0,
          skipped: 0,
          unresolved_relations: 0,
          warnings: [],
          warning_counts: {},
          errors: [
            { table_key: 'contacts', row_number: 0, error_code: 'MISSING_REQUIRED_FIELD', remediation: 'add the field' },
          ],
          unmapped_columns: [],
        },
      });
    });
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(depsFor(store));

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons.join(' ')).toContain('file');
  });

  it('needs_review stays put on the next tick', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: { tables: [], suggested_mappings: [], warnings: [] },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);
    const deps = depsFor(store);

    await runSetupTick(deps);
    await runSetupTick(deps);

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('needs_review');
    expect(run?.items[0]?.reasons).toHaveLength(1);
  });
});

describe('runSetupTick: terminal states and run lifecycle', () => {
  it('marks an item complete when the import reaches COMPLETE', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: { tables: [], suggested_mappings: [], warnings: [] },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const deps = depsFor(store);
    const runId = await createSetupRun(store, [seeded]);

    // Drive the import to COMPLETE outside the run, then tick again.
    await store.uow.withTenant(seeded.ctx, async (tx) => {
      let job = (await store.imports.getJob(tx, seeded.job.id))!;
      for (const next of [
        'REVIEW_REQUIRED',
        'VALIDATING',
        'VALIDATED',
        'AWAITING_APPROVAL',
        'APPROVED',
        'IMPORTING',
        'RECONCILING',
        'COMPLETE',
      ] as const) {
        job = await store.imports.transition(tx, job.id, {
          from: job.state,
          to: next,
          expectedRevision: job.job_revision,
          actor: seeded.ctx.principalId,
        });
      }
    });
    await runSetupTick(deps);

    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.items[0]?.status).toBe('complete');
    expect(run?.state).toBe('DONE');
    expect(run?.summary?.imports_complete).toBe(1);
    expect(run?.summary?.imports_total).toBe(1);
  });

  it('finishes the run as NEEDS_REVIEW when every item is parked', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: { tables: [], suggested_mappings: [], warnings: [] },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);
    const deps = depsFor(store);

    await runSetupTick(deps);
    // needs_review with nothing working finishes the run as NEEDS_REVIEW.
    const run = await getRun(store, seeded.ctx, runId);
    expect(run?.state).toBe('NEEDS_REVIEW');
    expect(run?.finished_at).not.toBeNull();

    // Queue entry is done: a second tick claims nothing.
    await runSetupTick(deps);
    const after = await getRun(store, seeded.ctx, runId);
    expect(after?.state).toBe('NEEDS_REVIEW');
  });
});

describe('setup run undo state', () => {
  it('marks a finished run UNDONE through the repository', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: { tables: [], suggested_mappings: [], warnings: [] },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const deps = depsFor(store);
    const runId = await createSetupRun(store, [seeded]);

    await runSetupTick(deps);
    const undone = await store.uow.withTenant(seeded.ctx, (tx) => store.setup.markUndone(tx, runId));
    expect(undone.state).toBe('UNDONE');
    expect(undone.items[0]?.status).toBe('undone');
    expect(undone.undone_at).not.toBeNull();
  });

  it('leaves an undone run alone on later passes', async () => {
    const store = createMemoryStore();
    const seeded = await seedJob(store, 'MAPPING_PROPOSED');
    const meta = eligibleProfile(seeded.job.artifact_id, {
      profile: { tables: [], suggested_mappings: [], warnings: [] },
    });
    await store.uow.withTenant(seeded.ctx, (tx) => store.imports.patchMetadata(tx, seeded.job.id, meta));
    const runId = await createSetupRun(store, [seeded]);
    await runSetupTick(depsFor(store));
    await store.uow.withTenant(seeded.ctx, (tx) => store.setup.markUndone(tx, runId));
    // A full pass and a read-only pass over the undone run must both leave it alone.
    await store.uow.withTenant(seeded.ctx, async (tx) => {
      const undone = await store.setup.get(tx, runId);
      await advanceSetupRun(depsFor(store), tx, seeded.ctx, undone!);
      await advanceSetupRun(depsFor(store), tx, seeded.ctx, undone!, { actions: false });
    });
    const after = await getRun(store, seeded.ctx, runId);
    expect(after?.state).toBe('UNDONE');
    expect(after?.items.every((item) => item.status === 'undone')).toBe(true);
  });
});
