import {
  DomainError,
  type AgentStep,
  type AgentStepOutcome,
  type AgentStepResult,
  type AgentStepType,
  type ObjectRecord,
  type ObjectType,
  type TenantTx,
} from '@bc/contracts';

import type { ApiDeps } from '../routes.ts';

// M11b executor (contract v14 section 3). Steps run inside the caller's
// transaction so a failure rolls back every write; undo reverses them in
// reverse order and skips anything that changed since execution.

const RESULT_KEYS = new Set([
  'object_id',
  'relation_id',
  'before_version',
  'after_version',
  'before',
  'absent',
  'error',
  'playbook_run_id',
]);

export class AgentStepFailure extends DomainError {
  readonly stepIndex: number;
  readonly stepError: DomainError;
  constructor(stepError: DomainError, stepIndex: number) {
    super(stepError.code, stepError.message, stepError.details);
    this.name = 'AgentStepFailure';
    this.stepIndex = stepIndex;
    this.stepError = stepError;
  }
}

function latestPublishedByKey(types: readonly ObjectType[], key: string): ObjectType | null {
  let best: ObjectType | null = null;
  for (const type of types) {
    if (type.key === key && (best === null || type.version > best.version)) best = type;
  }
  return best;
}

function diffPatch(
  record: ObjectRecord,
  patch: Record<string, unknown>,
): { before: Record<string, unknown>; absent: string[] } {
  const before: Record<string, unknown> = {};
  const absent: string[] = [];
  for (const field of Object.keys(patch)) {
    if (field in record.data) before[field] = record.data[field];
    else {
      before[field] = null;
      absent.push(field);
    }
  }
  return { before, absent };
}

async function runStep(deps: ApiDeps, tx: TenantTx, step: AgentStep): Promise<AgentStepResult> {
  switch (step.type) {
    case 'object.create': {
      const types = await deps.objectTypes.listPublished(tx);
      const type = latestPublishedByKey(types, step.type_key);
      if (type === null) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `Object type '${step.type_key}' is not published`,
        );
      }
      const record = await deps.objects.create(tx, { type_id: type.id, data: step.data });
      return { object_id: record.id, after_version: record.version };
    }
    case 'object.update':
    case 'deal.move_stage': {
      const record = await deps.objects.get(tx, step.object_id);
      if (record === null) throw new DomainError('NOT_FOUND', 'Object not found');
      const patch = step.type === 'object.update' ? step.patch : { stage: step.to_stage };
      const { before, absent } = diffPatch(record, patch);
      const updated = await deps.objects.update(tx, record.id, {
        expectedVersion: step.expected_version,
        patch,
      });
      return {
        object_id: record.id,
        before_version: record.version,
        after_version: updated.version,
        before,
        absent,
      };
    }
    case 'relation.create': {
      const relationTypes = await deps.relationTypes.list(tx);
      const relationType = relationTypes.find((item) => item.key === step.relation_type_key);
      if (relationType === undefined) {
        throw new DomainError(
          'VALIDATION_ERROR',
          `Relation type '${step.relation_type_key}' is not defined`,
        );
      }
      const relation = await deps.relations.create(tx, {
        relation_type_id: relationType.id,
        source_id: step.source_id,
        target_id: step.target_id,
      });
      return { relation_id: relation.id };
    }
    case 'playbook.start': {
      if (deps.playbooks === undefined) {
        throw new DomainError('NOT_CONFIGURED', 'Playbooks are not configured.');
      }
      const playbook = await deps.playbooks.getByKey(tx, step.playbook_key);
      if (playbook === null || playbook.archived) {
        throw new DomainError('NOT_FOUND', 'Playbook not found');
      }
      const run = await deps.playbooks.startRun(tx, {
        playbook_id: playbook.id,
        object_id: step.object_id,
      });
      return { playbook_run_id: run.id };
    }
  }
}

export async function executeSteps(
  deps: ApiDeps,
  tx: TenantTx,
  steps: readonly AgentStep[],
): Promise<AgentStepOutcome[]> {
  const outcomes: AgentStepOutcome[] = [];
  for (const [index, step] of steps.entries()) {
    try {
      const result = await runStep(deps, tx, step);
      outcomes.push({ step: index, type: step.type, state: 'done', result });
    } catch (error) {
      if (error instanceof DomainError) throw new AgentStepFailure(error, index);
      throw error;
    }
  }
  return outcomes;
}

function safeResult(result: AgentStepResult | undefined): AgentStepResult {
  const out: Record<string, unknown> = {};
  if (result === undefined) return out;
  for (const [key, value] of Object.entries(result)) {
    if (RESULT_KEYS.has(key)) out[key] = value;
  }
  return out as AgentStepResult;
}

export interface UndoPlanShape {
  readonly steps: readonly AgentStep[];
  readonly execution: { readonly steps: readonly AgentStepOutcome[] } | null;
}

async function undoStep(
  deps: ApiDeps,
  tx: TenantTx,
  step: AgentStep,
  index: number,
  prior: AgentStepOutcome | undefined,
): Promise<AgentStepOutcome> {
  const base = { step: index, type: step.type as AgentStepType };
  if (prior === undefined || prior.state !== 'done') {
    return { ...base, state: 'skipped', result: { error: 'step did not run' } };
  }
  const priorResult = safeResult(prior.result);

  try {
    switch (step.type) {
      case 'object.create': {
        const objectId = priorResult.object_id;
        const record = typeof objectId === 'string' ? await deps.objects.get(tx, objectId) : null;
        if (record !== null && record.version === priorResult.after_version) {
          await deps.objects.archive(tx, record.id, priorResult.after_version as number);
          return { ...base, state: 'undone', result: priorResult };
        }
        return {
          ...base,
          state: 'skipped',
          result: {
            ...priorResult,
            error: record === null ? 'record is gone' : 'record changed since the plan ran',
          },
        };
      }
      case 'object.update':
      case 'deal.move_stage': {
        const objectId =
          typeof priorResult.object_id === 'string' ? priorResult.object_id : step.object_id;
        const record = await deps.objects.get(tx, objectId);
        const before = priorResult.before;
        if (
          record !== null &&
          record.version === priorResult.after_version &&
          typeof before === 'object' &&
          before !== null
        ) {
          await deps.objects.update(tx, record.id, {
            expectedVersion: priorResult.after_version as number,
            patch: { ...(before as Record<string, unknown>) },
          });
          return { ...base, state: 'undone', result: priorResult };
        }
        return {
          ...base,
          state: 'skipped',
          result: { ...priorResult, error: 'record changed since the plan ran' },
        };
      }
      case 'relation.create': {
        const relationId = priorResult.relation_id;
        if (typeof relationId !== 'string') {
          return {
            ...base,
            state: 'skipped',
            result: { ...priorResult, error: 'missing relation id' },
          };
        }
        try {
          await deps.relations.delete(tx, relationId);
          return { ...base, state: 'undone', result: priorResult };
        } catch (error) {
          if (error instanceof DomainError && error.code === 'NOT_FOUND') {
            return {
              ...base,
              state: 'skipped',
              result: { ...priorResult, error: 'relation is gone' },
            };
          }
          throw error;
        }
      }
      case 'playbook.start': {
        const playbooks = deps.playbooks;
        const runId = priorResult.playbook_run_id;
        if (playbooks === undefined || typeof runId !== 'string') {
          return {
            ...base,
            state: 'skipped',
            result: { ...priorResult, error: 'missing playbook run id' },
          };
        }
        const run = await playbooks.getRun(tx, runId);
        if (run === null) {
          return {
            ...base,
            state: 'skipped',
            result: { ...priorResult, error: 'playbook run is gone' },
          };
        }
        if (run.state !== 'OPEN') {
          return {
            ...base,
            state: 'skipped',
            result: { ...priorResult, error: 'playbook run already finished' },
          };
        }
        if (run.steps.some((runStep) => runStep.done)) {
          return {
            ...base,
            state: 'skipped',
            result: { ...priorResult, error: 'already worked on' },
          };
        }
        await playbooks.cancelRun(tx, runId);
        return { ...base, state: 'undone', result: priorResult };
      }
    }
  } catch (error) {
    if (error instanceof DomainError) {
      return {
        ...base,
        state: 'skipped',
        result: { ...priorResult, error: error.message.slice(0, 120) },
      };
    }
    throw error;
  }
}

// Undoes a DONE plan. Prior outcomes come from the stored execution so every
// step gets an undone or skipped outcome.
export async function undoSteps(
  deps: ApiDeps,
  tx: TenantTx,
  plan: UndoPlanShape,
): Promise<AgentStepOutcome[]> {
  const prior = new Map<number, AgentStepOutcome>();
  for (const outcome of plan.execution?.steps ?? []) {
    prior.set(outcome.step, outcome);
  }
  const results: AgentStepOutcome[] = [];
  for (let index = plan.steps.length - 1; index >= 0; index -= 1) {
    const step = plan.steps[index] as AgentStep;
    results.unshift(await undoStep(deps, tx, step, index, prior.get(index)));
  }
  return results;
}
