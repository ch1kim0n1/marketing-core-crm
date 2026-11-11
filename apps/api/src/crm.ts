import type { FastifyInstance } from 'fastify';
import {
  DomainError,
  type FilterAst,
  type FilterClause,
  type ObjectRecord,
  type ObjectType,
  type TenantTx,
} from '@bc/contracts';

import { ApiHttpError, successEnvelope, type ErrorDetail } from './envelope.ts';
import { runRead, runWrite, tenantContext, type ApiDeps } from './routes.ts';
import { isPlainObject, parseCursorQuery, uuidParam, validationFailed } from './validate.ts';
import {
  toApiCrmView,
  toApiObjectRecord,
  toApiPipeline,
  toApiSegment,
  type ApiMetric,
} from './types.ts';

// CRM routes from the crm-endpoints contract (CONTRACTS.md v8). CRM records
// are generic objects; the handlers resolve published object types by key and
// project the stored data into the Pipeline, Segment, CrmView and Metric wire
// shapes. Pure helpers are exported so unit tests can exercise them without a
// server.

const STAGE_KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_PIPELINE_NAME = 128;
const MAX_STAGES = 30;
const MAX_TYPE_KEY = 64;
const MAX_COLUMN = 64;
const MAX_SORT_ITEMS = 50;
const MAX_COLUMNS = 100;
const SEGMENT_PAGE_SIZE = 50;
const OBJECT_PAGE_SIZE = 100;

const FILTER_FIELD_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;
const FILTER_CMPS = new Set<FilterClause['cmp']>([
  'eq',
  'neq',
  'contains',
  'gt',
  'gte',
  'lt',
  'lte',
  'is_null',
  'not_null',
]);
const FILTER_NULL_CMPS = new Set<FilterClause['cmp']>(['is_null', 'not_null']);
const FILTER_ORDER_CMPS = new Set<FilterClause['cmp']>(['gt', 'gte', 'lt', 'lte']);
const MAX_FILTER_DEPTH = 4;
const MAX_FILTER_CLAUSES = 50;

function unexpectedKeys(body: Record<string, unknown>, allowed: readonly string[]): ErrorDetail[] {
  return Object.keys(body)
    .filter((key) => !allowed.includes(key))
    .map((key) => ({ path: key, reason: 'unexpected_field' }));
}

function invalid(details: readonly ErrorDetail[]): never {
  return validationFailed(details);
}

// Filter AST validation for segment and view writes. Stricter than the query
// parameter parser: nesting is capped at 4 group levels, at most 50 leaf
// clauses, and is_null/not_null reject a value key entirely.
export function parseCrmFilterAst(value: unknown): FilterAst {
  const state = { clauses: 0 };
  const node = parseFilterAstNode(value, 'filter_ast', 1, state);
  if (!('op' in node)) {
    invalid([{ path: 'filter_ast', reason: 'must be an and/or group' }]);
  }
  return node;
}

function parseFilterAstNode(
  value: unknown,
  path: string,
  depth: number,
  state: { clauses: number },
): FilterClause | FilterAst {
  if (!isPlainObject(value)) {
    invalid([{ path, reason: 'invalid' }]);
  }
  if ('op' in value || 'clauses' in value) {
    if (depth > MAX_FILTER_DEPTH) {
      invalid([{ path, reason: `filter_ast nesting exceeds ${MAX_FILTER_DEPTH} levels` }]);
    }
    const errors = unexpectedKeys(value, ['op', 'clauses']);
    const op = value.op === 'and' || value.op === 'or' ? value.op : undefined;
    if (op === undefined) errors.push({ path: `${path}.op`, reason: 'invalid' });
    const rawClauses = value.clauses;
    const clauses: Array<FilterClause | FilterAst> = [];
    if (!Array.isArray(rawClauses)) {
      errors.push({ path: `${path}.clauses`, reason: 'required' });
    } else {
      rawClauses.forEach((child, index) => {
        try {
          clauses.push(parseFilterAstNode(child, `${path}.clauses[${index}]`, depth + 1, state));
        } catch (error) {
          if (error instanceof DomainError) {
            errors.push(...(error.details ?? [{ path: `${path}.clauses[${index}]`, reason: 'invalid' }]));
          } else {
            throw error;
          }
        }
      });
    }
    if (errors.length > 0 || op === undefined) invalid(errors);
    return { op, clauses };
  }

  state.clauses += 1;
  if (state.clauses > MAX_FILTER_CLAUSES) {
    invalid([{ path, reason: `filter_ast exceeds ${MAX_FILTER_CLAUSES} clauses` }]);
  }
  const errors = unexpectedKeys(value, ['field', 'cmp', 'value']);
  const field = value.field;
  if (typeof field !== 'string' || !FILTER_FIELD_PATTERN.test(field)) {
    errors.push({ path: `${path}.field`, reason: 'invalid' });
  }
  const cmp = value.cmp;
  const validCmp = typeof cmp === 'string' && FILTER_CMPS.has(cmp as FilterClause['cmp']);
  if (!validCmp) errors.push({ path: `${path}.cmp`, reason: 'invalid' });
  const hasValue = 'value' in value;
  let clauseValue: string | number | boolean | null | undefined;
  if (hasValue) {
    const raw = value.value;
    if (raw === null || ['string', 'number', 'boolean'].includes(typeof raw)) {
      clauseValue = raw as string | number | boolean | null;
    } else {
      errors.push({ path: `${path}.value`, reason: 'invalid' });
    }
  }
  if (validCmp) {
    const cmpValue = cmp as FilterClause['cmp'];
    if (FILTER_NULL_CMPS.has(cmpValue) && hasValue) {
      errors.push({ path: `${path}.value`, reason: 'takes_no_value' });
    }
    if (!FILTER_NULL_CMPS.has(cmpValue) && !hasValue) {
      errors.push({ path: `${path}.value`, reason: 'required' });
    }
    if (cmpValue === 'contains' && typeof clauseValue !== 'string') {
      errors.push({ path: `${path}.value`, reason: 'contains_requires_string' });
    }
    if (FILTER_ORDER_CMPS.has(cmpValue) && clauseValue === null) {
      errors.push({ path: `${path}.value`, reason: 'ordering_requires_non_null' });
    }
  }
  if (errors.length > 0) invalid(errors);
  return {
    field: field as string,
    cmp: cmp as FilterClause['cmp'],
    ...(hasValue ? { value: clauseValue ?? null } : {}),
  };
}

// --- Metric window boundary math -----------------------------------------
// "7d" and "30d" mean created_at >= now minus N days, floored to the start of
// that day in the requested IANA timezone. `now` is injectable for tests.

const tzFormatters = new Map<string, Intl.DateTimeFormat>();

function tzFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = tzFormatters.get(timeZone);
  if (formatter === undefined) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    tzFormatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    tzFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface WallTime {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function wallTime(date: Date, timeZone: string): WallTime {
  const parts = tzFormatter(timeZone).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: read('hour'),
    minute: read('minute'),
    second: read('second'),
  };
}

function wallTimeAsUtc(wall: WallTime): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

// UTC instant of local midnight on the wall-clock date that `date` falls on
// in `timeZone`. Two fixed-point iterations converge across DST changes.
export function startOfDayInTimeZone(date: Date, timeZone: string): Date {
  const wall = wallTime(date, timeZone);
  const target = Date.UTC(wall.year, wall.month - 1, wall.day);
  let guess = target;
  for (let i = 0; i < 3; i += 1) {
    const offset = wallTimeAsUtc(wallTime(new Date(guess), timeZone)) - guess;
    guess = target - offset;
  }
  return new Date(guess);
}

export type CrmMetricWindow = 'all' | '7d' | '30d';

export const CRM_WINDOWS: readonly CrmMetricWindow[] = ['all', '7d', '30d'];

export function windowStartIso(now: Date, window: '7d' | '30d', timeZone: string): string {
  const days = window === '7d' ? 7 : 30;
  const shifted = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return startOfDayInTimeZone(shifted, timeZone).toISOString();
}

// --- Metric definitions ----------------------------------------------------

export interface CrmMetricDefinition {
  readonly key: string;
  readonly typeKey: 'contact' | 'company' | 'lead' | 'deal' | 'campaign';
  readonly unit: 'count' | 'minor_currency';
  readonly filter: FilterAst | null;
  readonly neededField: string | null;
  readonly sentence: string;
}

const OPEN_DEAL_FILTER: FilterAst = {
  op: 'and',
  clauses: [
    { field: 'stage', cmp: 'neq', value: 'won' },
    { field: 'stage', cmp: 'neq', value: 'lost' },
  ],
};

const WON_DEAL_FILTER: FilterAst = {
  op: 'and',
  clauses: [{ field: 'stage', cmp: 'eq', value: 'won' }],
};

const OPEN_LEAD_FILTER: FilterAst = {
  op: 'and',
  clauses: [
    { field: 'status', cmp: 'neq', value: 'won' },
    { field: 'status', cmp: 'neq', value: 'lost' },
    { field: 'status', cmp: 'neq', value: 'closed' },
  ],
};

const ACTIVE_CAMPAIGN_FILTER: FilterAst = {
  op: 'and',
  clauses: [{ field: 'status', cmp: 'eq', value: 'active' }],
};

export const CRM_METRICS: readonly CrmMetricDefinition[] = [
  {
    key: 'contacts_total',
    typeKey: 'contact',
    unit: 'count',
    filter: null,
    neededField: null,
    sentence: 'Counts every contact record in the workspace.',
  },
  {
    key: 'companies_total',
    typeKey: 'company',
    unit: 'count',
    filter: null,
    neededField: null,
    sentence: 'Counts every company record in the workspace.',
  },
  {
    key: 'leads_open_count',
    typeKey: 'lead',
    unit: 'count',
    filter: OPEN_LEAD_FILTER,
    neededField: 'status',
    sentence: 'Counts lead records whose status is not won, lost or closed.',
  },
  {
    key: 'deals_open_count',
    typeKey: 'deal',
    unit: 'count',
    filter: OPEN_DEAL_FILTER,
    neededField: 'stage',
    sentence: 'Counts deal records whose stage is not won or lost, including deals with no stage.',
  },
  {
    key: 'deals_open_value_minor',
    typeKey: 'deal',
    unit: 'minor_currency',
    filter: OPEN_DEAL_FILTER,
    neededField: 'amount_minor',
    sentence: 'Adds up the value of open deals. Shows no total when the deals use different currencies.',
  },
  {
    key: 'deals_won_count',
    typeKey: 'deal',
    unit: 'count',
    filter: WON_DEAL_FILTER,
    neededField: 'stage',
    sentence: 'Counts deal records whose stage is won.',
  },
  {
    key: 'deals_won_value_minor',
    typeKey: 'deal',
    unit: 'minor_currency',
    filter: WON_DEAL_FILTER,
    neededField: 'amount_minor',
    sentence: 'Adds up the value of won deals. Shows no total when the deals use different currencies.',
  },
  {
    key: 'campaigns_active_count',
    typeKey: 'campaign',
    unit: 'count',
    filter: ACTIVE_CAMPAIGN_FILTER,
    neededField: 'status',
    sentence: 'Counts campaign records whose status is active.',
  },
];

export function metricDefinition(key: string): CrmMetricDefinition | null {
  return CRM_METRICS.find((metric) => metric.key === key) ?? null;
}

// Mirrors the database aggregate rule: data->>field cast to numeric, non
// numeric values ignored.
export function toMinorUnits(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasNeededField(record: ObjectRecord, field: string | null): boolean {
  if (field === null) return true;
  if (field === 'amount_minor') return toMinorUnits(record.data[field]) !== null;
  const value = record.data[field];
  return value !== null && value !== undefined;
}

export interface MetricEvaluation {
  readonly value: number | null;
  readonly sourceCoverage: number;
  readonly mixedCurrencies: boolean;
  /** Set when a money metric has a value: the one currency of the counted deals. */
  readonly currency?: string;
}

// Computes the metric over the already window-filtered counted records.
// value_minor metrics sum amount_minor only when every counted record shares
// one non-empty currency; otherwise the value is null and mixedCurrencies is
// set so the definition can say so.
export function evaluateMetricRecords(
  definition: CrmMetricDefinition,
  records: readonly ObjectRecord[],
): MetricEvaluation {
  const counted = records.length;
  if (counted === 0) {
    return {
      value: definition.unit === 'count' ? 0 : null,
      sourceCoverage: 1,
      mixedCurrencies: false,
    };
  }
  const covered = records.filter((record) => hasNeededField(record, definition.neededField)).length;
  const sourceCoverage = covered / counted;
  if (definition.unit === 'count') {
    return { value: counted, sourceCoverage, mixedCurrencies: false };
  }
  const currencies = new Set<string | null>();
  let sum = 0;
  for (const record of records) {
    const currency = record.data.currency;
    currencies.add(typeof currency === 'string' && currency !== '' ? currency : null);
    sum += toMinorUnits(record.data.amount_minor) ?? 0;
  }
  const single = currencies.size === 1 ? [...currencies][0] : undefined;
  if (typeof single === 'string') {
    return { value: sum, sourceCoverage, mixedCurrencies: false, currency: single };
  }
  return { value: null, sourceCoverage, mixedCurrencies: true };
}

// --- Request body parsers ---------------------------------------------------

export interface PipelineStageInput {
  readonly key: string;
  readonly name: string;
  readonly position: number;
}

export interface PipelineCreateInput {
  readonly name: string;
  readonly stages: readonly PipelineStageInput[];
}

export function parsePipelineCreate(body: unknown): PipelineCreateInput {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors = unexpectedKeys(body, ['name', 'stages']);
  const name = body.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > MAX_PIPELINE_NAME) {
    errors.push({ path: 'name', reason: name === undefined ? 'required' : 'invalid' });
  }
  const rawStages = body.stages;
  const stages: PipelineStageInput[] = [];
  if (!Array.isArray(rawStages)) {
    errors.push({ path: 'stages', reason: 'required' });
  } else {
    if (rawStages.length < 1 || rawStages.length > MAX_STAGES) {
      errors.push({ path: 'stages', reason: `must have between 1 and ${MAX_STAGES} items` });
    }
    const seenKeys = new Set<string>();
    const seenPositions = new Set<number>();
    rawStages.forEach((raw, index) => {
      const path = `stages[${index}]`;
      if (!isPlainObject(raw)) {
        errors.push({ path, reason: 'invalid' });
        return;
      }
      errors.push(...unexpectedKeys(raw, ['key', 'name', 'position']).map((d) => ({
        ...d,
        path: `${path}.${d.path}`,
      })));
      const key = raw.key;
      const stageName = raw.name;
      const position = raw.position;
      let stageOk = true;
      if (typeof key !== 'string' || !STAGE_KEY_PATTERN.test(key)) {
        errors.push({ path: `${path}.key`, reason: 'invalid' });
        stageOk = false;
      } else if (seenKeys.has(key)) {
        errors.push({ path: `${path}.key`, reason: 'duplicate' });
        stageOk = false;
      }
      if (typeof stageName !== 'string' || stageName.length < 1 || stageName.length > MAX_PIPELINE_NAME) {
        errors.push({ path: `${path}.name`, reason: 'invalid' });
        stageOk = false;
      }
      if (typeof position !== 'number' || !Number.isInteger(position) || position < 0) {
        errors.push({ path: `${path}.position`, reason: 'invalid' });
        stageOk = false;
      } else if (seenPositions.has(position)) {
        errors.push({ path: `${path}.position`, reason: 'duplicate' });
        stageOk = false;
      }
      if (stageOk) {
        seenKeys.add(key as string);
        seenPositions.add(position as number);
        stages.push({
          key: key as string,
          name: stageName as string,
          position: position as number,
        });
      }
    });
  }
  if (errors.length > 0 || typeof name !== 'string') invalid(errors);
  return { name: name as string, stages };
}

export interface DealTransitionInput {
  readonly to_stage: string;
  readonly expected_version: number;
}

export function parseDealTransition(body: unknown): DealTransitionInput {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors = unexpectedKeys(body, ['to_stage', 'expected_version']);
  const toStage = body.to_stage;
  if (typeof toStage !== 'string' || toStage.length < 1 || toStage.length > MAX_TYPE_KEY) {
    errors.push({ path: 'to_stage', reason: toStage === undefined ? 'required' : 'invalid' });
  }
  const expectedVersion = body.expected_version;
  if (
    typeof expectedVersion !== 'number' ||
    !Number.isInteger(expectedVersion) ||
    expectedVersion < 1
  ) {
    errors.push({
      path: 'expected_version',
      reason: expectedVersion === undefined ? 'required' : 'invalid',
    });
  }
  if (errors.length > 0) invalid(errors);
  return { to_stage: toStage as string, expected_version: expectedVersion as number };
}

export interface SegmentCreateInput {
  readonly name: string;
  readonly filter_ast: FilterAst;
}

export function parseSegmentCreate(body: unknown): SegmentCreateInput {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors = unexpectedKeys(body, ['name', 'filter_ast']);
  const name = body.name;
  if (typeof name !== 'string' || name.length < 1 || name.length > MAX_PIPELINE_NAME) {
    errors.push({ path: 'name', reason: name === undefined ? 'required' : 'invalid' });
  }
  let filterAst: FilterAst | null = null;
  if (!('filter_ast' in body)) {
    errors.push({ path: 'filter_ast', reason: 'required' });
  } else {
    try {
      filterAst = parseCrmFilterAst(body.filter_ast);
    } catch (error) {
      if (error instanceof DomainError) {
        errors.push(...(error.details ?? [{ path: 'filter_ast', reason: 'invalid' }]));
      } else {
        throw error;
      }
    }
  }
  if (errors.length > 0 || filterAst === null) invalid(errors);
  return { name: name as string, filter_ast: filterAst };
}

export interface ViewCreateInput {
  readonly type: string;
  readonly filter_ast: FilterAst;
  readonly sort: readonly Record<string, unknown>[];
  readonly columns: readonly string[];
  readonly name?: string;
}

export function parseViewCreate(body: unknown): ViewCreateInput {
  if (!isPlainObject(body)) invalid([{ path: 'body', reason: 'must be a JSON object' }]);
  const errors = unexpectedKeys(body, ['type', 'filter_ast', 'sort', 'columns', 'name']);
  const type = body.type;
  if (typeof type !== 'string' || type.length < 1 || type.length > MAX_TYPE_KEY) {
    errors.push({ path: 'type', reason: type === undefined ? 'required' : 'invalid' });
  }
  let filterAst: FilterAst | null = null;
  if (!('filter_ast' in body)) {
    errors.push({ path: 'filter_ast', reason: 'required' });
  } else {
    try {
      filterAst = parseCrmFilterAst(body.filter_ast);
    } catch (error) {
      if (error instanceof DomainError) {
        errors.push(...(error.details ?? [{ path: 'filter_ast', reason: 'invalid' }]));
      } else {
        throw error;
      }
    }
  }
  const rawSort = body.sort;
  const sort: Record<string, unknown>[] = [];
  if (!Array.isArray(rawSort)) {
    errors.push({ path: 'sort', reason: 'required' });
  } else {
    if (rawSort.length > MAX_SORT_ITEMS) {
      errors.push({ path: 'sort', reason: `must have at most ${MAX_SORT_ITEMS} items` });
    }
    rawSort.forEach((item, index) => {
      if (!isPlainObject(item)) {
        errors.push({ path: `sort[${index}]`, reason: 'invalid' });
      } else {
        sort.push(item);
      }
    });
  }
  const rawColumns = body.columns;
  const columns: string[] = [];
  if (!Array.isArray(rawColumns)) {
    errors.push({ path: 'columns', reason: 'required' });
  } else {
    if (rawColumns.length > MAX_COLUMNS) {
      errors.push({ path: 'columns', reason: `must have at most ${MAX_COLUMNS} items` });
    }
    rawColumns.forEach((item, index) => {
      if (typeof item !== 'string' || item.length < 1 || item.length > MAX_COLUMN) {
        errors.push({ path: `columns[${index}]`, reason: 'invalid' });
      } else {
        columns.push(item);
      }
    });
  }
  let name: string | undefined;
  if ('name' in body && body.name !== undefined) {
    if (typeof body.name !== 'string' || body.name.length < 1 || body.name.length > MAX_PIPELINE_NAME) {
      errors.push({ path: 'name', reason: 'invalid' });
    } else {
      name = body.name;
    }
  }
  if (errors.length > 0 || filterAst === null) invalid(errors);
  return {
    type: type as string,
    filter_ast: filterAst,
    sort,
    columns,
    ...(name !== undefined ? { name } : {}),
  };
}

export function pipelineStageKeys(stages: unknown): Set<string> {
  const keys = new Set<string>();
  if (Array.isArray(stages)) {
    for (const stage of stages) {
      if (isPlainObject(stage) && typeof stage.key === 'string') keys.add(stage.key);
    }
  }
  return keys;
}

// --- Route handlers ---------------------------------------------------------

// Latest published version of an object type key, or null when the tenant has
// none. CRM fixtures are seeded at version 1; later versions supersede.
async function findTypeByKey(
  deps: ApiDeps,
  tx: TenantTx,
  key: string,
): Promise<ObjectType | null> {
  const types = await deps.objectTypes.listPublished(tx);
  let best: ObjectType | null = null;
  for (const type of types) {
    if (type.key === key && (best === null || type.version > best.version)) best = type;
  }
  return best;
}

async function requireTypeByKey(
  deps: ApiDeps,
  tx: TenantTx,
  key: string,
  label: string,
): Promise<ObjectType> {
  const type = await findTypeByKey(deps, tx, key);
  if (type === null) {
    throw new DomainError('NOT_FOUND', `${label} object type is not published`);
  }
  return type;
}

// Oldest pipeline object of the tenant: objects.list already orders by
// created_at, id ascending, so the first item of the first page is oldest.
async function oldestPipeline(
  deps: ApiDeps,
  tx: TenantTx,
): Promise<ObjectRecord | null> {
  const type = await findTypeByKey(deps, tx, 'pipeline');
  if (type === null) return null;
  const page = await deps.objects.list(tx, { type_id: type.id, limit: 1 });
  return page.items[0] ?? null;
}

async function collectObjects(
  deps: ApiDeps,
  tx: TenantTx,
  typeId: string,
  filter: FilterAst | null,
): Promise<ObjectRecord[]> {
  const items: ObjectRecord[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await deps.objects.list(tx, {
      type_id: typeId,
      ...(filter !== null ? { filter } : {}),
      limit: OBJECT_PAGE_SIZE,
      ...(cursor !== undefined ? { cursor } : {}),
    });
    items.push(...page.items);
    if (page.nextCursor === null) return items;
    cursor = page.nextCursor;
  }
}

export function registerCrmRoutes(app: FastifyInstance, deps: ApiDeps): void {
  app.post('/crm/pipelines', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parsePipelineCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createPipeline',
      'object:create',
      'object',
      async (tx, writeCtx) => {
        const type = await requireTypeByKey(deps, tx, 'pipeline', 'Pipeline');
        const stages = [...input.stages].sort((a, b) => a.position - b.position);
        const created = await deps.objects.create(tx, {
          type_id: type.id,
          data: {
            name: input.name,
            stages: stages.map((stage) => ({
              key: stage.key,
              name: stage.name,
              position: stage.position,
            })),
          },
        });
        return {
          status: 200,
          body: successEnvelope(toApiPipeline(created), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/crm/deals/:id/transition', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const input = parseDealTransition(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'transitionDeal',
      'object:update',
      'object',
      async (tx, writeCtx) => {
        const dealType = await requireTypeByKey(deps, tx, 'deal', 'Deal');
        const deal = await deps.objects.get(tx, id);
        if (deal === null || deal.type_id !== dealType.id) {
          throw new DomainError('NOT_FOUND', 'Deal not found');
        }
        const pipeline = await oldestPipeline(deps, tx);
        if (pipeline === null) {
          throw new ApiHttpError(422, 'VALIDATION_ERROR', 'Create a pipeline first');
        }
        if (!pipelineStageKeys(pipeline.data.stages).has(input.to_stage)) {
          throw new ApiHttpError(
            422,
            'VALIDATION_ERROR',
            'to_stage is not a stage of the tenant pipeline',
            { field: 'to_stage' },
          );
        }
        if (deal.data.stage === input.to_stage) {
          return {
            status: 200,
            body: successEnvelope(toApiObjectRecord(deal), writeCtx.requestId),
          };
        }
        try {
          const updated = await deps.objects.update(tx, id, {
            expectedVersion: input.expected_version,
            patch: { stage: input.to_stage },
          });
          return {
            status: 200,
            body: successEnvelope(toApiObjectRecord(updated), writeCtx.requestId),
          };
        } catch (error) {
          if (error instanceof DomainError && error.code === 'VERSION_CONFLICT') {
            const current = await deps.objects.get(tx, id);
            throw new ApiHttpError(409, 'VERSION_CONFLICT', error.message, {
              current: current === null ? null : toApiObjectRecord(current),
            });
          }
          throw error;
        }
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.post('/crm/segments', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseSegmentCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createSegment',
      'object:create',
      'object',
      async (tx, writeCtx) => {
        const segmentType = await requireTypeByKey(deps, tx, 'segment', 'Segment');
        const contactType = await requireTypeByKey(deps, tx, 'contact', 'Contact');
        const memberCount = await deps.objects.count(tx, {
          type_id: contactType.id,
          filter: input.filter_ast,
        });
        const created = await deps.objects.create(tx, {
          type_id: segmentType.id,
          data: {
            name: input.name,
            filter_ast: input.filter_ast,
            target_type: 'contact',
          },
        });
        return {
          status: 200,
          body: successEnvelope(toApiSegment(created, memberCount), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/crm/segments/:id/members', async (request, reply) => {
    const ctx = tenantContext(request);
    const id = uuidParam(request.params, 'id');
    const query = typeof request.query === 'object' && request.query !== null ? request.query : {};
    const cursor = parseCursorQuery((query as Record<string, unknown>).cursor);
    const members = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const segment = await deps.objects.get(tx, id);
      const segmentType = await findTypeByKey(deps, tx, 'segment');
      if (segment === null || segmentType === null || segment.type_id !== segmentType.id) {
        throw new DomainError('NOT_FOUND', 'Segment not found');
      }
      const filterAst = parseCrmFilterAst(segment.data.filter_ast);
      const contactType = await requireTypeByKey(deps, tx, 'contact', 'Contact');
      const page = await deps.objects.list(tx, {
        type_id: contactType.id,
        filter: filterAst,
        limit: SEGMENT_PAGE_SIZE,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      return { items: page.items.map(toApiObjectRecord), nextCursor: page.nextCursor };
    });
    return reply.send({
      data: members.items,
      meta: { request_id: ctx.requestId, next_cursor: members.nextCursor },
    });
  });

  app.get('/crm/views', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = typeof request.query === 'object' && request.query !== null ? request.query : {};
    const rawType = (query as Record<string, unknown>).type;
    if (rawType !== undefined && (typeof rawType !== 'string' || rawType.length < 1 || rawType.length > MAX_TYPE_KEY)) {
      invalid([{ path: 'type', reason: 'invalid' }]);
    }
    const typeFilter = rawType as string | undefined;
    const views = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const viewType = await findTypeByKey(deps, tx, 'view');
      if (viewType === null) return [];
      const records = await collectObjects(deps, tx, viewType.id, null);
      return records
        .filter(
          (record) =>
            typeFilter === undefined || record.data.type === typeFilter,
        )
        .sort(
          (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id),
        )
        .map(toApiCrmView);
    });
    return reply.send(successEnvelope(views, ctx.requestId));
  });

  app.post('/crm/views', async (request, reply) => {
    const ctx = tenantContext(request);
    const input = parseViewCreate(request.body);
    const result = await runWrite(
      deps,
      ctx,
      request,
      'createView',
      'object:create',
      'object',
      async (tx, writeCtx) => {
        const viewType = await requireTypeByKey(deps, tx, 'view', 'View');
        const created = await deps.objects.create(tx, {
          type_id: viewType.id,
          data: {
            type: input.type,
            filter_ast: input.filter_ast,
            sort: input.sort,
            columns: input.columns,
            ...(input.name !== undefined ? { name: input.name } : {}),
            owner: writeCtx.principalId,
          },
        });
        return {
          status: 200,
          body: successEnvelope(toApiCrmView(created), writeCtx.requestId),
        };
      },
    );
    return reply.status(result.status).send(result.body);
  });

  app.get('/crm/metrics', async (request, reply) => {
    const ctx = tenantContext(request);
    const query = typeof request.query === 'object' && request.query !== null ? request.query : {};
    const params = query as Record<string, unknown>;
    const metricParam = params.metric;
    if (typeof metricParam !== 'string' || metricParam.length === 0) {
      invalid([{ path: 'metric', reason: 'required' }]);
    }
    const definition = metricDefinition(metricParam as string);
    if (definition === null) {
      invalid([{ path: 'metric', reason: 'unknown' }]);
    }
    const windowParam = params.window ?? 'all';
    if (typeof windowParam !== 'string' || !CRM_WINDOWS.includes(windowParam as CrmMetricWindow)) {
      invalid([{ path: 'window', reason: 'invalid' }]);
    }
    const window = windowParam as CrmMetricWindow;
    const timezoneParam = params.timezone ?? 'UTC';
    if (typeof timezoneParam !== 'string' || !isValidTimeZone(timezoneParam)) {
      invalid([{ path: 'timezone', reason: 'invalid' }]);
    }
    const timezone = timezoneParam as string;
    const now = new Date();
    const windowStart =
      window === 'all' ? null : Date.parse(windowStartIso(now, window, timezone));
    const metric = await runRead(deps, ctx, 'object:read', 'object', async (tx) => {
      const type = await findTypeByKey(deps, tx, definition.typeKey);
      const records =
        type === null ? [] : await collectObjects(deps, tx, type.id, definition.filter);
      const counted =
        windowStart === null
          ? records
          : records.filter((record) => Date.parse(record.created_at) >= windowStart);
      return evaluateMetricRecords(definition, counted);
    });
    const mixedNote = metric.mixedCurrencies
      ? ' The counted deals have mixed currencies, so the value is null.'
      : '';
    const currencyNote = metric.currency === undefined ? '' : ` Totals are in ${metric.currency}.`;
    const body: ApiMetric = {
      key: definition.key,
      value: metric.value,
      unit: definition.unit,
      window,
      timezone,
      freshness_at: now.toISOString(),
      definition: `${definition.sentence}${mixedNote}${currencyNote}`,
      source_coverage: metric.sourceCoverage,
    };
    return reply.send(successEnvelope(body, ctx.requestId));
  });
}

