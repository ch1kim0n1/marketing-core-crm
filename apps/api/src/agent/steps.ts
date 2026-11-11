import {
  DomainError,
  type AgentAuthority,
  type AgentStep,
  type AgentStepType,
  type Capability,
  type ObjectRecord,
  type ObjectType,
  type TenantContext,
  type TenantTx,
} from '@bc/contracts';

import type { ApiDeps } from '../routes.ts';
import { effectiveCapabilities } from '../routes.ts';
import { isUuid } from '../tenancy.ts';
import { isPlainObject, validationFailed } from '../validate.ts';
import type { ErrorDetail } from '../envelope.ts';
import { pipelineStageKeys } from '../crm.ts';

// M11b step parsing and proposal-time validation (contract v14 section 3).
// parseAgentSteps is pure; validateAgentSteps runs inside the caller's tenant
// transaction and checks existence, schema, stage and capability rules without
// writing anything.

export const AGENT_STEP_TYPE_SET: ReadonlySet<string> = new Set([
  'object.create',
  'object.update',
  'deal.move_stage',
  'relation.create',
  'playbook.start',
]);

const MAX_PLAN_STEPS = 25;
const MAX_TITLE = 120;
const MAX_PATCH_KEYS = 20;
const MAX_STAGE = 60;
const MAX_RELATION_KEY = 60;
const MAX_PLAYBOOK_KEY = 60;
const PLAYBOOK_KEY_PATTERN = /^[a-z][a-z0-9-]{1,59}$/;
const MAX_REASON = 200;
const DEFAULT_PLAN_TTL_HOURS = 24;

// AgentStepCreate.type_key is an enum in openapi.json.
const CREATE_TYPE_KEYS = new Set(['contact', 'company', 'deal', 'lead', 'campaign']);

export function agentPlanTtlHours(deps: ApiDeps): number {
  return deps.agentPlanTtlHours ?? DEFAULT_PLAN_TTL_HOURS;
}

export function stepCapability(type: AgentStepType): Capability {
  switch (type) {
    case 'object.create':
      return 'object:create';
    case 'object.update':
    case 'deal.move_stage':
      return 'object:update';
    case 'relation.create':
      return 'relation:create';
    case 'playbook.start':
      return 'object:update';
  }
}

export function unexpectedKeys(
  body: Record<string, unknown>,
  allowed: readonly string[],
): ErrorDetail[] {
  return Object.keys(body)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ path: key, reason: 'unexpected_field' }));
}

function invalid(details: readonly ErrorDetail[]): never {
  return validationFailed(details);
}

function reqUuid(
  body: Record<string, unknown>,
  key: string,
  path: string,
  errors: ErrorDetail[],
): string | undefined {
  const value = body[key];
  if (!isUuid(value)) {
    errors.push({ path: `${path}.${key}`, reason: value === undefined ? 'required' : 'invalid' });
    return undefined;
  }
  return value;
}

function reqInt(
  body: Record<string, unknown>,
  key: string,
  path: string,
  errors: ErrorDetail[],
): number | undefined {
  const value = body[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    errors.push({ path: `${path}.${key}`, reason: value === undefined ? 'required' : 'invalid' });
    return undefined;
  }
  return value;
}

function reqString(
  body: Record<string, unknown>,
  key: string,
  path: string,
  errors: ErrorDetail[],
  max: number,
): string | undefined {
  const value = body[key];
  if (typeof value !== 'string' || value.length < 1 || value.length > max) {
    errors.push({ path: `${path}.${key}`, reason: value === undefined ? 'required' : 'invalid' });
    return undefined;
  }
  return value;
}

function reqDataObject(
  body: Record<string, unknown>,
  key: string,
  path: string,
  errors: ErrorDetail[],
): Record<string, unknown> | undefined {
  const value = body[key];
  if (!isPlainObject(value)) {
    errors.push({ path: `${path}.${key}`, reason: value === undefined ? 'required' : 'invalid' });
    return undefined;
  }
  return value;
}

function parsePatch(
  value: unknown,
  path: string,
  errors: ErrorDetail[],
): Record<string, unknown> | undefined {
  if (!isPlainObject(value)) {
    errors.push({ path: `${path}.patch`, reason: value === undefined ? 'required' : 'invalid' });
    return undefined;
  }
  const keys = Object.keys(value);
  if (keys.length < 1 || keys.length > MAX_PATCH_KEYS) {
    errors.push({
      path: `${path}.patch`,
      reason: `must have between 1 and ${MAX_PATCH_KEYS} keys`,
    });
    return undefined;
  }
  for (const key of keys) {
    if (key.startsWith('_')) {
      errors.push({ path: `${path}.patch.${key}`, reason: 'reserved field name' });
      return undefined;
    }
  }
  return value;
}

export function parseAgentStep(raw: unknown, path: string): AgentStep {
  if (!isPlainObject(raw)) invalid([{ path, reason: 'invalid' }]);
  const type = raw.type;
  if (typeof type !== 'string' || !AGENT_STEP_TYPE_SET.has(type)) {
    invalid([{ path: `${path}.type`, reason: type === undefined ? 'required' : 'invalid' }]);
  }
  // additionalProperties is per step type; check the exact key set for the
  // declared type.
  const errors: ErrorDetail[] = [];
  const allowedByType: Record<string, readonly string[]> = {
    'object.create': ['type', 'type_key', 'data'],
    'object.update': ['type', 'object_id', 'patch', 'expected_version'],
    'deal.move_stage': ['type', 'object_id', 'to_stage', 'expected_version'],
    'relation.create': ['type', 'relation_type_key', 'source_id', 'target_id'],
    'playbook.start': ['type', 'playbook_key', 'object_id'],
  };
  for (const detail of unexpectedKeys(raw, allowedByType[type as string] ?? [])) {
    errors.push({ ...detail, path: `${path}.${detail.path}` });
  }

  switch (type as AgentStepType) {
    case 'object.create': {
      const typeKey = reqString(raw, 'type_key', path, errors, 64);
      if (typeKey !== undefined && !CREATE_TYPE_KEYS.has(typeKey)) {
        errors.push({ path: `${path}.type_key`, reason: 'invalid' });
      }
      const data = reqDataObject(raw, 'data', path, errors);
      if (errors.length > 0 || typeKey === undefined || data === undefined) invalid(errors);
      return {
        type: 'object.create',
        type_key: typeKey as string,
        data: data as Record<string, unknown>,
      };
    }
    case 'object.update': {
      const objectId = reqUuid(raw, 'object_id', path, errors);
      const patch = parsePatch(raw.patch, path, errors);
      const expectedVersion = reqInt(raw, 'expected_version', path, errors);
      if (
        errors.length > 0 ||
        objectId === undefined ||
        patch === undefined ||
        expectedVersion === undefined
      ) {
        invalid(errors);
      }
      return {
        type: 'object.update',
        object_id: objectId as string,
        patch: patch as Record<string, unknown>,
        expected_version: expectedVersion as number,
      };
    }
    case 'deal.move_stage': {
      const objectId = reqUuid(raw, 'object_id', path, errors);
      const toStage = reqString(raw, 'to_stage', path, errors, MAX_STAGE);
      const expectedVersion = reqInt(raw, 'expected_version', path, errors);
      if (
        errors.length > 0 ||
        objectId === undefined ||
        toStage === undefined ||
        expectedVersion === undefined
      ) {
        invalid(errors);
      }
      return {
        type: 'deal.move_stage',
        object_id: objectId as string,
        to_stage: toStage as string,
        expected_version: expectedVersion as number,
      };
    }
    case 'relation.create': {
      const relationKey = reqString(raw, 'relation_type_key', path, errors, MAX_RELATION_KEY);
      const sourceId = reqUuid(raw, 'source_id', path, errors);
      const targetId = reqUuid(raw, 'target_id', path, errors);
      if (
        errors.length > 0 ||
        relationKey === undefined ||
        sourceId === undefined ||
        targetId === undefined
      ) {
        invalid(errors);
      }
      return {
        type: 'relation.create',
        relation_type_key: relationKey as string,
        source_id: sourceId as string,
        target_id: targetId as string,
      };
    }
    case 'playbook.start': {
      const playbookKey = reqString(raw, 'playbook_key', path, errors, MAX_PLAYBOOK_KEY);
      if (playbookKey !== undefined && !PLAYBOOK_KEY_PATTERN.test(playbookKey)) {
        errors.push({ path: `${path}.playbook_key`, reason: 'invalid' });
      }
      const objectId = reqUuid(raw, 'object_id', path, errors);
      if (errors.length > 0 || playbookKey === undefined || objectId === undefined) {
        invalid(errors);
      }
      return {
        type: 'playbook.start',
        playbook_key: playbookKey as string,
        object_id: objectId as string,
      };
    }
  }
}

export function parseAgentSteps(raw: unknown): AgentStep[] {
  if (!Array.isArray(raw)) invalid([{ path: 'steps', reason: 'required' }]);
  if (raw.length < 1 || raw.length > MAX_PLAN_STEPS) {
    invalid([{ path: 'steps', reason: `must have between 1 and ${MAX_PLAN_STEPS} items` }]);
  }
  return raw.map((step, index) => parseAgentStep(step, `steps[${index}]`));
}

export interface AgentPlanCreateInput {
  readonly title: string;
  readonly steps: AgentStep[];
}

export function parseAgentPlanCreate(body: unknown): AgentPlanCreateInput {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors = unexpectedKeys(body, ['title', 'steps']);
  const title = body.title;
  if (typeof title !== 'string' || title.length < 1 || title.length > MAX_TITLE) {
    errors.push({ path: 'title', reason: title === undefined ? 'required' : 'invalid' });
  }
  let steps: AgentStep[] | undefined;
  if (!('steps' in body)) {
    errors.push({ path: 'steps', reason: 'required' });
  } else {
    try {
      steps = parseAgentSteps(body.steps);
    } catch (error) {
      if (error instanceof DomainError) {
        errors.push(...(error.details ?? [{ path: 'steps', reason: 'invalid' }]));
      } else {
        throw error;
      }
    }
  }
  if (errors.length > 0 || typeof title !== 'string' || steps === undefined) invalid(errors);
  return { title: title as string, steps: steps as AgentStep[] };
}

export function parseAgentReject(body: unknown): { reason: string | null } {
  const record = isPlainObject(body) ? body : {};
  const errors = unexpectedKeys(record, ['reason']);
  let reason: string | null = null;
  if ('reason' in record && record.reason !== undefined) {
    if (typeof record.reason === 'string' && record.reason.length <= MAX_REASON) {
      reason = record.reason;
    } else {
      errors.push({ path: 'reason', reason: 'invalid' });
    }
  }
  if (errors.length > 0) invalid(errors);
  return { reason };
}

const AUTHORITY_MODES = new Set(['approve', 'auto', 'never']);

export function parseAgentAuthority(body: unknown): AgentAuthority {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors: ErrorDetail[] = [];
  const authority: Record<string, { mode: 'approve' | 'auto' | 'never'; daily_limit?: number }> =
    {};
  for (const [key, raw] of Object.entries(body)) {
    const path = `authority.${key}`;
    if (!AGENT_STEP_TYPE_SET.has(key)) {
      errors.push({ path: key, reason: 'unknown step type' });
      continue;
    }
    if (!isPlainObject(raw)) {
      errors.push({ path, reason: 'invalid' });
      continue;
    }
    errors.push(
      ...unexpectedKeys(raw, ['mode', 'daily_limit']).map((d) => ({
        ...d,
        path: `${path}.${d.path}`,
      })),
    );
    const mode = raw.mode;
    if (typeof mode !== 'string' || !AUTHORITY_MODES.has(mode)) {
      errors.push({ path: `${path}.mode`, reason: mode === undefined ? 'required' : 'invalid' });
      continue;
    }
    const rule: { mode: 'approve' | 'auto' | 'never'; daily_limit?: number } = {
      mode: mode as 'approve' | 'auto' | 'never',
    };
    if ('daily_limit' in raw && raw.daily_limit !== undefined) {
      const limit = raw.daily_limit;
      if (
        mode !== 'auto' ||
        typeof limit !== 'number' ||
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 500
      ) {
        errors.push({ path: `${path}.daily_limit`, reason: 'invalid' });
        continue;
      }
      rule.daily_limit = limit;
    }
    authority[key] = rule;
  }
  if (errors.length > 0) invalid(errors);
  return authority as AgentAuthority;
}

export function parseAssistantPlanRequest(body: unknown): { instruction: string } {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors = unexpectedKeys(body, ['instruction']);
  const instruction = body.instruction;
  const length = typeof instruction === 'string' ? [...instruction].length : 0;
  if (typeof instruction !== 'string' || length < 3 || length > 1000) {
    errors.push({
      path: 'instruction',
      reason: instruction === undefined ? 'required' : 'invalid',
    });
  }
  if (errors.length > 0) invalid(errors);
  return { instruction: instruction as string };
}

// --- proposal-time validation against ports -------------------------------

export interface AgentStepPorts {
  readonly objects: ApiDeps['objects'];
  readonly objectTypes: ApiDeps['objectTypes'];
  readonly relationTypes: ApiDeps['relationTypes'];
}

function latestPublishedByKey(types: readonly ObjectType[], key: string): ObjectType | null {
  let best: ObjectType | null = null;
  for (const type of types) {
    if (type.key === key && (best === null || type.version > best.version)) best = type;
  }
  return best;
}

async function oldestPipeline(deps: AgentStepPorts, tx: TenantTx): Promise<ObjectRecord | null> {
  const types = await deps.objectTypes.listPublished(tx);
  const pipelineType = latestPublishedByKey(types, 'pipeline');
  if (pipelineType === null) return null;
  const page = await deps.objects.list(tx, { type_id: pipelineType.id, limit: 1 });
  return page.items[0] ?? null;
}

function validationError(path: string, reason: string): never {
  throw new DomainError('VALIDATION_ERROR', 'Plan step failed validation', [{ path, reason }]);
}

function validateData(
  deps: ApiDeps,
  schema: Record<string, unknown>,
  data: Record<string, unknown>,
  path: string,
): void {
  const validator = deps.schemaValidator;
  if (validator === undefined) return;
  try {
    validator.validateData(schema, data);
  } catch (error) {
    if (error instanceof DomainError) {
      throw new DomainError('VALIDATION_ERROR', 'Plan step failed validation', [
        { path, reason: error.message },
      ]);
    }
    throw error;
  }
}

async function requireLiveObject(
  deps: AgentStepPorts,
  tx: TenantTx,
  id: string,
  path: string,
): Promise<ObjectRecord> {
  const record = await deps.objects.get(tx, id);
  if (record === null) validationError(path, 'object not found');
  return record as ObjectRecord;
}

export async function validateAgentSteps(
  deps: ApiDeps,
  tx: TenantTx,
  ctx: TenantContext,
  steps: readonly AgentStep[],
  authority: AgentAuthority,
): Promise<void> {
  const ports: AgentStepPorts = {
    objects: deps.objects,
    objectTypes: deps.objectTypes,
    relationTypes: deps.relationTypes,
  };
  const capabilities = effectiveCapabilities(tx, ctx);
  const published = await deps.objectTypes.listPublished(tx);

  for (const [index, step] of steps.entries()) {
    const path = `steps[${index}]`;
    const rule = authority[step.type];
    if (rule?.mode === 'never') {
      throw new DomainError('VALIDATION_ERROR', 'This kind of change is turned off for AI plans.', [
        { path, reason: 'authority_never' },
      ]);
    }
    const capability = stepCapability(step.type);
    if (!capabilities.has(capability)) {
      throw new DomainError('FORBIDDEN', `Step ${index + 1} needs the ${capability} permission.`);
    }

    switch (step.type) {
      case 'object.create': {
        const type = latestPublishedByKey(published, step.type_key);
        if (type === null) validationError(`${path}.type_key`, 'object type is not published');
        validateData(deps, type.schema_json, step.data, `${path}.data`);
        break;
      }
      case 'object.update': {
        const record = await requireLiveObject(ports, tx, step.object_id, `${path}.object_id`);
        const merged = { ...record.data, ...step.patch };
        const type = await deps.objectTypes.getById(tx, record.type_id);
        if (type !== null && type.status === 'published') {
          validateData(deps, type.schema_json, merged, `${path}.patch`);
        }
        break;
      }
      case 'deal.move_stage': {
        const record = await requireLiveObject(ports, tx, step.object_id, `${path}.object_id`);
        const types = await deps.objectTypes.listPublished(tx);
        const dealType = latestPublishedByKey(types, 'deal');
        if (dealType === null || record.type_id !== dealType.id) {
          validationError(`${path}.object_id`, 'object is not a deal');
        }
        const pipeline = await oldestPipeline(ports, tx);
        if (pipeline === null || !pipelineStageKeys(pipeline.data.stages).has(step.to_stage)) {
          validationError(`${path}.to_stage`, 'stage is not in the tenant pipeline');
        }
        const type = await deps.objectTypes.getById(tx, record.type_id);
        if (type !== null && type.status === 'published') {
          validateData(
            deps,
            type.schema_json,
            { ...record.data, stage: step.to_stage },
            `${path}.to_stage`,
          );
        }
        break;
      }
      case 'relation.create': {
        const relationTypes = await deps.relationTypes.list(tx);
        if (!relationTypes.some((relationType) => relationType.key === step.relation_type_key)) {
          validationError(`${path}.relation_type_key`, 'relation type is not defined');
        }
        await requireLiveObject(ports, tx, step.source_id, `${path}.source_id`);
        await requireLiveObject(ports, tx, step.target_id, `${path}.target_id`);
        break;
      }
      case 'playbook.start': {
        const playbooks = deps.playbooks;
        if (playbooks === undefined) {
          throw new DomainError('NOT_CONFIGURED', 'Playbooks are not configured.');
        }
        const playbook = await playbooks.getByKey(tx, step.playbook_key);
        if (playbook === null) validationError(`${path}.playbook_key`, 'playbook not found');
        if (playbook.archived) validationError(`${path}.playbook_key`, 'playbook is archived');
        const record = await requireLiveObject(ports, tx, step.object_id, `${path}.object_id`);
        if (playbook.applies_to !== null) {
          const type = await deps.objectTypes.getById(tx, record.type_id);
          if (type === null || type.key !== playbook.applies_to) {
            validationError(`${path}.object_id`, 'playbook does not apply to this record type');
          }
        }
        const openRuns = await playbooks.listRuns(tx, { object_id: step.object_id, state: 'OPEN', limit: 100 });
        if (openRuns.items.some((run) => run.playbook_id === playbook.id)) {
          validationError(`${path}.object_id`, 'this playbook is already open on this record');
        }
        break;
      }
    }
  }
}
