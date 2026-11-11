import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import {
  DomainError,
  type Capability,
  type TenantContext,
  type TenantTx,
} from '@bc/contracts';

import { executeSteps, undoSteps, AgentStepFailure } from '../../src/agent/executor.ts';
import { genericPreview, previewStep } from '../../src/agent/plan-service.ts';
import {
  parseAgentAuthority,
  parseAgentPlanCreate,
  parseAgentReject,
  parseAgentStep,
  parseAgentSteps,
  parseAssistantPlanRequest,
  stepCapability,
  validateAgentSteps,
} from '../../src/agent/steps.ts';
import type { ApiDeps } from '../../src/routes.ts';
import { createMemoryStore } from '../fakes/memory-store.ts';

const TENANT = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function ctxFor(capabilities: Iterable<Capability> = []): TenantContext {
  return {
    tenantId: TENANT,
    principalId: PRINCIPAL,
    requestId: 'req-agent-unit',
    capabilities: new Set(capabilities),
  };
}

function depsFor(store: ReturnType<typeof createMemoryStore>): ApiDeps {
  return {
    objects: store.objects,
    objectTypes: store.objectTypes,
    relationTypes: store.relationTypes,
    relations: store.relations,
    playbooks: store.playbooks,
  } as unknown as ApiDeps;
}

const VALID_ID = '123e4567-e89b-42d3-a456-426614174000';

describe('parseAgentSteps', () => {
  it('parses all four step types', () => {
    const steps = parseAgentSteps([
      { type: 'object.create', type_key: 'contact', data: { name: 'Ada' } },
      { type: 'object.update', object_id: VALID_ID, patch: { name: 'Bo' }, expected_version: 2 },
      { type: 'deal.move_stage', object_id: VALID_ID, to_stage: 'won', expected_version: 1 },
      {
        type: 'relation.create',
        relation_type_key: 'deal_contact',
        source_id: VALID_ID,
        target_id: randomUUID(),
      },
    ]);
    expect(steps).toHaveLength(4);
    expect(steps[0]).toEqual({ type: 'object.create', type_key: 'contact', data: { name: 'Ada' } });
  });

  it('rejects an unknown step type', () => {
    expect(() =>
      parseAgentSteps([{ type: 'object.delete', object_id: VALID_ID }]),
    ).toThrowError(DomainError);
    try {
      parseAgentSteps([{ type: 'object.delete', object_id: VALID_ID }]);
    } catch (error) {
      expect((error as DomainError).code).toBe('VALIDATION_ERROR');
    }
  });

  it('rejects an unknown key on a step', () => {
    expect(() =>
      parseAgentStep({ type: 'object.create', type_key: 'contact', data: {}, extra: 1 }, 'steps[0]'),
    ).toThrowError(DomainError);
  });

  it('rejects 26 steps and an empty list', () => {
    const step = { type: 'object.create', type_key: 'contact', data: {} };
    expect(() => parseAgentSteps(Array(26).fill(step))).toThrowError(DomainError);
    expect(() => parseAgentSteps([])).toThrowError(DomainError);
    expect(() => parseAgentSteps('nope')).toThrowError(DomainError);
  });

  it('rejects a bad uuid and underscore patch keys', () => {
    expect(() =>
      parseAgentStep(
        { type: 'object.update', object_id: 'not-a-uuid', patch: { a: 1 }, expected_version: 1 },
        'steps[0]',
      ),
    ).toThrowError(DomainError);
    expect(() =>
      parseAgentStep(
        { type: 'object.update', object_id: VALID_ID, patch: { _secret: 1 }, expected_version: 1 },
        'steps[0]',
      ),
    ).toThrowError(DomainError);
  });

  it('rejects an empty patch and a bad expected_version', () => {
    expect(() =>
      parseAgentStep(
        { type: 'object.update', object_id: VALID_ID, patch: {}, expected_version: 1 },
        'steps[0]',
      ),
    ).toThrowError(DomainError);
    expect(() =>
      parseAgentStep(
        { type: 'object.update', object_id: VALID_ID, patch: { a: 1 }, expected_version: 0 },
        'steps[0]',
      ),
    ).toThrowError(DomainError);
  });

  it('rejects a type_key outside the CRM enum', () => {
    expect(() =>
      parseAgentStep({ type: 'object.create', type_key: 'invoice', data: {} }, 'steps[0]'),
    ).toThrowError(DomainError);
  });
});

describe('parseAgentPlanCreate and friends', () => {
  it('validates title bounds and unexpected keys', () => {
    const steps = [{ type: 'object.create', type_key: 'contact', data: {} }];
    expect(() => parseAgentPlanCreate({ title: '', steps })).toThrowError(DomainError);
    expect(() => parseAgentPlanCreate({ title: 'x'.repeat(121), steps })).toThrowError(DomainError);
    expect(() => parseAgentPlanCreate({ title: 'ok', steps, bogus: 1 })).toThrowError(DomainError);
    expect(parseAgentPlanCreate({ title: 'ok', steps }).title).toBe('ok');
  });

  it('parses reject reason and rejects overlong reasons', () => {
    expect(parseAgentReject(undefined)).toEqual({ reason: null });
    expect(parseAgentReject({ reason: 'no' })).toEqual({ reason: 'no' });
    expect(() => parseAgentReject({ reason: 'x'.repeat(201) })).toThrowError(DomainError);
  });

  it('validates authority rules', () => {
    expect(parseAgentAuthority({})).toEqual({});
    expect(
      parseAgentAuthority({ 'object.update': { mode: 'auto', daily_limit: 5 } }),
    ).toEqual({ 'object.update': { mode: 'auto', daily_limit: 5 } });
    expect(() =>
      parseAgentAuthority({ 'object.update': { mode: 'approve', daily_limit: 5 } }),
    ).toThrowError(DomainError);
    expect(() =>
      parseAgentAuthority({ 'object.update': { mode: 'auto', daily_limit: 501 } }),
    ).toThrowError(DomainError);
    expect(() => parseAgentAuthority({ 'object.delete': { mode: 'auto' } })).toThrowError(DomainError);
    expect(() => parseAgentAuthority({ 'object.update': { mode: 'auto', extra: 1 } })).toThrowError(
      DomainError,
    );
  });

  it('validates the assistant plan request', () => {
    expect(() => parseAssistantPlanRequest({ instruction: 'hi' })).toThrowError(DomainError);
    expect(() => parseAssistantPlanRequest({ instruction: 'x'.repeat(1001) })).toThrowError(DomainError);
    expect(parseAssistantPlanRequest({ instruction: 'do the thing' })).toEqual({
      instruction: 'do the thing',
    });
  });
});

async function seedContact(store: ReturnType<typeof createMemoryStore>, tx: TenantTx) {
  const draft = await store.objectTypes.createDraft(tx, {
    key: 'contact',
    schema_json: { type: 'object', properties: { name: { type: 'string' } } },
  });
  return store.objectTypes.publish(tx, draft.id, draft.version);
}

describe('agent executor', () => {
  it('executes create and update steps and records before values', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const contact = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      const record = await store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
      return { type, record };
    });

    const outcomes = await store.uow.withTenant(ctx, (tx) =>
      executeSteps(deps, tx, [
        { type: 'object.update', object_id: contact.record.id, patch: { name: 'Grace' }, expected_version: 1 },
        { type: 'object.create', type_key: 'contact', data: { name: 'New' } },
      ]),
    );

    expect(outcomes.map((outcome) => outcome.state)).toEqual(['done', 'done']);
    expect(outcomes[0]?.result.before).toEqual({ name: 'Ada' });
    expect(outcomes[0]?.result.after_version).toBe(2);
    expect(outcomes[1]?.result.object_id).toBeDefined();

    const updated = await store.uow.withTenant(ctx, (tx) =>
      store.objects.get(tx, contact.record.id),
    );
    expect(updated?.data.name).toBe('Grace');
  });

  it('records absent patch fields as null in before', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const contact = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      return store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
    });
    const outcomes = await store.uow.withTenant(ctx, (tx) =>
      executeSteps(deps, tx, [
        {
          type: 'object.update',
          object_id: contact.id,
          patch: { nickname: 'Ace' },
          expected_version: 1,
        },
      ]),
    );
    expect(outcomes[0]?.result.before).toEqual({ nickname: null });
    expect(outcomes[0]?.result.absent).toEqual(['nickname']);
  });

  it('wraps a stale version in AgentStepFailure', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const contact = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      const record = await store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
      await store.objects.update(tx, record.id, { expectedVersion: 1, patch: { name: 'Bo' } });
      return record;
    });
    const error = await store
      .uow.withTenant(ctx, (tx) =>
        executeSteps(deps, tx, [
          {
            type: 'object.update',
            object_id: contact.id,
            patch: { name: 'Cy' },
            expected_version: 1,
          },
        ]),
      )
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(AgentStepFailure);
    expect((error as AgentStepFailure).stepError.code).toBe('VERSION_CONFLICT');
    expect((error as AgentStepFailure).stepIndex).toBe(0);
  });

  it('undoes a create by archiving and an update by restoring', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const contact = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      return store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
    });

    const plan = {
      steps: [
        {
          type: 'object.update' as const,
          object_id: contact.id,
          patch: { name: 'Grace' },
          expected_version: 1,
        },
        { type: 'object.create' as const, type_key: 'contact', data: { name: 'Temp' } },
      ],
      execution: null,
    };
    const outcomes = await store.uow.withTenant(ctx, (tx) =>
      executeSteps(deps, tx, plan.steps),
    );
    const withExecution = {
      ...plan,
      execution: { steps: outcomes },
    };

    const undoOutcomes = await store.uow.withTenant(ctx, (tx) => undoSteps(deps, tx, withExecution));
    expect(undoOutcomes.map((outcome) => outcome.state)).toEqual(['undone', 'undone']);

    const restored = await store.uow.withTenant(ctx, (tx) => store.objects.get(tx, contact.id));
    expect(restored?.data.name).toBe('Ada');
    const created = await store.uow.withTenant(ctx, (tx) =>
      store.objects.get(tx, String(outcomes[1]?.result.object_id)),
    );
    expect(created).toBeNull();
  });

  it('skips undo when the record changed since execution', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const contact = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      return store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
    });
    const steps = [
      {
        type: 'object.update' as const,
        object_id: contact.id,
        patch: { name: 'Grace' },
        expected_version: 1,
      },
    ];
    const outcomes = await store.uow.withTenant(ctx, (tx) => executeSteps(deps, tx, steps));
    // Someone else edits the record, moving the version past after_version.
    await store.uow.withTenant(ctx, (tx) =>
      store.objects.update(tx, contact.id, { expectedVersion: 2, patch: { name: 'Other' } }),
    );
    const undoOutcomes = await store.uow.withTenant(ctx, (tx) =>
      undoSteps(deps, tx, { steps, execution: { steps: outcomes } }),
    );
    expect(undoOutcomes[0]?.state).toBe('skipped');
    const record = await store.uow.withTenant(ctx, (tx) => store.objects.get(tx, contact.id));
    expect(record?.data.name).toBe('Other');
  });
});

describe('step previews', () => {
  it('previews a create with a label and per-field changes', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const preview = await store.uow.withTenant(ctx, (tx) =>
      previewStep(deps, tx, {
        type: 'object.create',
        type_key: 'contact',
        data: { name: 'Ada', email: 'ada@example.test' },
      }),
    );
    expect(preview.summary).toBe('Create contact Ada');
    expect(preview.changes).toEqual([
      { field: 'name', before: null, after: 'Ada' },
      { field: 'email', before: null, after: 'ada@example.test' },
    ]);
  });

  it('falls back to a generic create label without name, title or email', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const preview = await store.uow.withTenant(ctx, (tx) =>
      previewStep(deps, tx, { type: 'object.create', type_key: 'deal', data: { amount: 5 } }),
    );
    expect(preview.summary).toBe('Create a deal record');
  });

  it('previews an update with before values and nulls for absent fields', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const contact = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      return store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
    });
    const preview = await store.uow.withTenant(ctx, (tx) =>
      previewStep(deps, tx, {
        type: 'object.update',
        object_id: contact.id,
        patch: { name: 'Bo', nickname: 'Ace' },
        expected_version: 1,
      }),
    );
    expect(preview.summary).toBe('Update Ada');
    expect(preview.changes).toEqual([
      { field: 'name', before: 'Ada', after: 'Bo' },
      { field: 'nickname', before: null, after: 'Ace' },
    ]);
  });

  it('previews a stage move with the stage display name', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    store.seedCrmTypes(TENANT);
    const ids = await store.uow.withTenant(ctx, async (tx) => {
      const all = await store.objectTypes.listPublished(tx);
      const byKey = (key: string) => {
        const found = all.find((type) => type.key === key);
        if (found === undefined) throw new Error(`missing type ${key}`);
        return found.id;
      };
      await store.objects.create(tx, {
        type_id: byKey('pipeline'),
        data: {
          name: 'Main pipeline',
          stages: [
            { key: 'prospect', name: 'Prospect', position: 0 },
            { key: 'won', name: 'Won', position: 1 },
          ],
        },
      });
      const deal = await store.objects.create(tx, {
        type_id: byKey('deal'),
        data: { title: 'Big deal', currency: 'USD', stage: 'prospect' },
      });
      return deal.id;
    });
    const preview = await store.uow.withTenant(ctx, (tx) =>
      previewStep(deps, tx, {
        type: 'deal.move_stage',
        object_id: ids,
        to_stage: 'won',
        expected_version: 1,
      }),
    );
    expect(preview.summary).toBe('Move deal Big deal to Won');
    expect(preview.changes).toEqual([{ field: 'stage', before: 'prospect', after: 'won' }]);
  });

  it('previews a relation with both record labels', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor();
    const deps = depsFor(store);
    const ids = await store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      const first = await store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
      const second = await store.objects.create(tx, { type_id: type.id, data: { name: 'Bo' } });
      return { first: first.id, second: second.id };
    });
    const preview = await store.uow.withTenant(ctx, (tx) =>
      previewStep(deps, tx, {
        type: 'relation.create',
        relation_type_key: 'contact_company',
        source_id: ids.first,
        target_id: ids.second,
      }),
    );
    expect(preview.summary).toBe('Link Ada to Bo');
    expect(preview.changes).toEqual([]);
  });

  it('generic preview hides record detail for callers without object:read', () => {
    expect(
      genericPreview({
        type: 'object.update',
        object_id: VALID_ID,
        patch: { name: 'Secret' },
        expected_version: 1,
      }),
    ).toEqual({ summary: 'Update a record', changes: [] });
    expect(
      genericPreview({ type: 'object.create', type_key: 'contact', data: { name: 'Ada' } }),
    ).toEqual({ summary: 'Create a contact record', changes: [] });
  });
});

describe('playbook.start agent step', () => {
  const PLAYBOOK_STEP = {
    type: 'playbook.start' as const,
    playbook_key: 'welcome-flow',
    object_id: VALID_ID,
  };

  async function seedPlaybookTarget(
    store: ReturnType<typeof createMemoryStore>,
    ctx: TenantContext,
    appliesTo: 'contact' | 'deal' | null = 'contact',
  ) {
    return store.uow.withTenant(ctx, async (tx) => {
      const type = await seedContact(store, tx);
      const record = await store.objects.create(tx, { type_id: type.id, data: { name: 'Ada' } });
      const playbook = await store.playbooks.create(tx, {
        key: 'welcome-flow',
        title: 'Welcome flow',
        description: 'Say hello',
        applies_to: appliesTo,
        steps: [{ title: 'Send welcome' }],
      });
      return { record, playbook };
    });
  }

  it('parses the step and maps it to object:update', () => {
    const step = parseAgentStep(PLAYBOOK_STEP, 'steps[0]');
    expect(step).toEqual(PLAYBOOK_STEP);
    expect(stepCapability(step.type)).toBe('object:update');
    expect(() =>
      parseAgentStep({ ...PLAYBOOK_STEP, playbook_key: 'Bad Key' }, 'steps[0]'),
    ).toThrowError(DomainError);
    expect(() =>
      parseAgentStep({ ...PLAYBOOK_STEP, extra: 1 }, 'steps[0]'),
    ).toThrowError(DomainError);
  });

  it('executes by starting a run and undo cancels the open run', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(['object:update']);
    const deps = depsFor(store);
    const { record, playbook } = await seedPlaybookTarget(store, ctx);

    const outcomes = await store.uow.withTenant(ctx, (tx) =>
      executeSteps(deps, tx, [{ ...PLAYBOOK_STEP, object_id: record.id }]),
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]?.state).toBe('done');
    const runId = outcomes[0]?.result.playbook_run_id;
    expect(typeof runId).toBe('string');

    const run = await store.uow.withTenant(ctx, (tx) => store.playbooks.getRun(tx, String(runId)));
    expect(run?.state).toBe('OPEN');
    expect(run?.playbook_id).toBe(playbook.id);

    const undoOutcomes = await store.uow.withTenant(ctx, (tx) =>
      undoSteps(deps, tx, {
        steps: [{ ...PLAYBOOK_STEP, object_id: record.id }],
        execution: { steps: outcomes },
      }),
    );
    expect(undoOutcomes[0]?.state).toBe('undone');
    const cancelled = await store.uow.withTenant(ctx, (tx) =>
      store.playbooks.getRun(tx, String(runId)),
    );
    expect(cancelled?.state).toBe('CANCELLED');
  });

  it('validation rejects an unknown playbook and an applies_to mismatch', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(['object:update']);
    const deps = depsFor(store);
    // welcome-flow applies to deals; the seeded record is a contact.
    const { record } = await seedPlaybookTarget(store, ctx, 'deal');
    const authority = {};

    await expect(
      store.uow.withTenant(ctx, (tx) =>
        validateAgentSteps(
          deps,
          tx,
          ctx,
          [{ ...PLAYBOOK_STEP, playbook_key: 'missing-flow', object_id: record.id }],
          authority,
        ),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    await expect(
      store.uow.withTenant(ctx, (tx) =>
        validateAgentSteps(
          deps,
          tx,
          ctx,
          [{ ...PLAYBOOK_STEP, object_id: record.id }],
          authority,
        ),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('execution fails cleanly when the playbook does not exist', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(['object:update']);
    const deps = depsFor(store);
    const { record } = await seedPlaybookTarget(store, ctx);
    const error = await store
      .uow.withTenant(ctx, (tx) =>
        executeSteps(deps, tx, [
          { ...PLAYBOOK_STEP, playbook_key: 'missing-flow', object_id: record.id },
        ]),
      )
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect(error).toBeInstanceOf(AgentStepFailure);
    expect((error as AgentStepFailure).stepError.code).toBe('NOT_FOUND');
  });
});
