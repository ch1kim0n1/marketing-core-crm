import type { components } from '@bc/contracts';

import { createApi, mutationHeaders, newIdempotencyKey, sessionHeaders } from './api.ts';
import { extractApiError, type ApiErrorInfo } from './wizard.ts';
import { apiError } from './screens/errors.ts';

export type Schema = components['schemas'];
export type ObjectRecord = Omit<Schema['ObjectRecord'], 'data'> & {
  data: Record<string, unknown>;
  type_key?: string;
};
export type CrmPipeline = Schema['Pipeline'];
export type CrmStage = CrmPipeline['stages'][number];
// The spec types filter_ast as a bare object; the crm-endpoints contract
// defines it as a FilterAst, so the client type is narrowed here.
export type CrmSegment = Omit<Schema['Segment'], 'filter_ast'> & { filter_ast: FilterAst };
export type CrmView = Schema['CrmView'];
export type CrmMetric = Schema['Metric'];

// Filter AST shared by segments, views and the objects filter parameter.
// Shape follows FilterAst in packages/contracts/src/domain-ports.ts.
export type FilterCmp =
  | 'eq'
  | 'neq'
  | 'contains'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'is_null'
  | 'not_null';

export type FilterClause = {
  field: string;
  cmp: FilterCmp;
  value?: string | number | boolean | null;
};

export type FilterAst = {
  op: 'and' | 'or';
  clauses: Array<FilterClause | FilterAst>;
};

export function isFilterAst(node: unknown): node is FilterAst {
  if (!node || typeof node !== 'object') return false;
  const candidate = node as { op?: unknown; clauses?: unknown };
  return (
    (candidate.op === 'and' || candidate.op === 'or') &&
    Array.isArray(candidate.clauses)
  );
}

export function isFilterClause(node: unknown): node is FilterClause {
  if (!node || typeof node !== 'object' || isFilterAst(node)) return false;
  const candidate = node as { field?: unknown; cmp?: unknown };
  return typeof candidate.field === 'string' && typeof candidate.cmp === 'string';
}

// ---------------------------------------------------------------- operators

export type OperatorKey =
  | 'equals'
  | 'not_equal'
  | 'contains'
  | 'greater'
  | 'less'
  | 'is_empty'
  | 'is_not_empty';

export const OPERATORS: { key: OperatorKey; label: string; cmp: FilterCmp; needsValue: boolean }[] = [
  { key: 'equals', label: 'equals', cmp: 'eq', needsValue: true },
  { key: 'not_equal', label: 'not equal', cmp: 'neq', needsValue: true },
  { key: 'contains', label: 'contains', cmp: 'contains', needsValue: true },
  { key: 'greater', label: 'greater', cmp: 'gt', needsValue: true },
  { key: 'less', label: 'less', cmp: 'lt', needsValue: true },
  { key: 'is_empty', label: 'is empty', cmp: 'is_null', needsValue: false },
  { key: 'is_not_empty', label: 'is not empty', cmp: 'not_null', needsValue: false },
];

export function operatorByKey(key: string) {
  return OPERATORS.find((item) => item.key === key) ?? OPERATORS[0]!;
}

// Fields offered by the segment builder. Segments only target contacts.
export const CONTACT_FIELDS: { key: string; label: string }[] = [
  { key: 'name', label: 'Name' },
  { key: 'email', label: 'Email' },
  { key: 'phone', label: 'Phone' },
  { key: 'lifecycle_stage', label: 'Stage' },
  { key: 'source', label: 'Source' },
  { key: 'external_id', label: 'External ID' },
];

export function fieldLabel(field: string): string {
  return CONTACT_FIELDS.find((item) => item.key === field)?.label ?? field;
}

// ---------------------------------------------------------------- builder

export type BuilderRow = {
  id: string;
  field: string;
  operator: OperatorKey;
  value: string;
};

export type BuilderGroup = {
  id: string;
  op: 'and' | 'or';
  rows: BuilderRow[];
};

let builderSequence = 0;

export function newBuilderRow(): BuilderRow {
  builderSequence += 1;
  return { id: `row-${builderSequence}`, field: '', operator: 'equals', value: '' };
}

export function newBuilderGroup(): BuilderGroup {
  builderSequence += 1;
  return { id: `group-${builderSequence}`, op: 'and', rows: [newBuilderRow()] };
}

export function emptyBuilder(): BuilderGroup[] {
  return [newBuilderGroup()];
}

function clauseFromRow(row: BuilderRow): FilterClause | null {
  if (!row.field) return null;
  const operator = operatorByKey(row.operator);
  if (operator.needsValue) {
    const value = row.value.trim();
    if (!value) return null;
    return { field: row.field, cmp: operator.cmp, value };
  }
  return { field: row.field, cmp: operator.cmp };
}

// Returns null when no complete row exists. Incomplete rows are reported by
// builderRowIssues instead of silently dropped.
export function astFromGroups(groups: BuilderGroup[]): FilterAst | null {
  const groupAsts: FilterAst[] = [];
  for (const group of groups) {
    const clauses = group.rows
      .map(clauseFromRow)
      .filter((clause): clause is FilterClause => clause !== null);
    if (clauses.length === 0) continue;
    groupAsts.push({ op: group.op, clauses });
  }
  if (groupAsts.length === 0) return null;
  if (groupAsts.length === 1) return groupAsts[0]!;
  return { op: 'and', clauses: groupAsts };
}

// Quick-filter rows on the workspace tables use the same clause shape as the
// segment builder but stay flat (no groups): every row is ANDed.
export type FilterRowDraft = { field: string; operator: OperatorKey; value: string };

export function filterAstFromRows(rows: readonly FilterRowDraft[]): FilterAst | null {
  const clauses = rows
    .map((row) => clauseFromRow({ id: '', ...row }))
    .filter((clause): clause is FilterClause => clause !== null);
  if (clauses.length === 0) return null;
  return { op: 'and', clauses };
}

// ANDs the non-null filters into one AST, or returns the single filter as is.
export function combineFilters(...filters: Array<FilterAst | null>): FilterAst | null {
  const present = filters.filter((filter): filter is FilterAst => filter !== null);
  if (present.length === 0) return null;
  if (present.length === 1) return present[0]!;
  return { op: 'and', clauses: present };
}

export function builderRowIssues(groups: BuilderGroup[]): string[] {
  const issues: string[] = [];
  let index = 0;
  for (const group of groups) {
    for (const row of group.rows) {
      index += 1;
      if (!row.field) {
        issues.push(`Condition ${index} needs a field.`);
        continue;
      }
      const operator = operatorByKey(row.operator);
      if (operator.needsValue && !row.value.trim()) {
        issues.push(`Condition ${index} needs a value.`);
      }
    }
  }
  if (astFromGroups(groups) === null && issues.length === 0) {
    issues.push('Add at least one condition.');
  }
  return issues;
}

// ------------------------------------------------------- plain-words summary

const CMP_PHRASE: Record<FilterCmp, string> = {
  eq: 'equals',
  neq: 'does not equal',
  contains: 'contains',
  gt: 'is greater than',
  gte: 'is at least',
  lt: 'is less than',
  lte: 'is at most',
  is_null: 'is empty',
  not_null: 'is not empty',
};

function clauseSummary(clause: FilterClause): string {
  const base = `${fieldLabel(clause.field)} ${CMP_PHRASE[clause.cmp] ?? clause.cmp}`;
  if (clause.cmp === 'is_null' || clause.cmp === 'not_null') return base;
  const value = clause.value === null || clause.value === undefined ? '' : String(clause.value);
  return value ? `${base} ${value}` : base;
}

export function summarizeFilter(ast: FilterAst | null | undefined): string {
  if (!ast) return 'no conditions';
  const parts = ast.clauses.map((node) => {
    if (isFilterClause(node)) return clauseSummary(node);
    const inner = summarizeFilter(node);
    return `(${inner})`;
  });
  const joiner = ast.op === 'and' ? ' AND ' : ' OR ';
  return parts.join(joiner);
}

export function segmentSummary(ast: FilterAst | null | undefined): string {
  return `Contacts where ${summarizeFilter(ast)}`;
}

// ---------------------------------------------------------------- formatting

const MINOR_UNIT_DIGITS: Record<string, number> = {
  JPY: 0,
  KRW: 0,
  USD: 2,
  EUR: 2,
  GBP: 2,
  CAD: 2,
  AUD: 2,
  CHF: 2,
  CNY: 2,
  INR: 2,
  MXN: 2,
  BRL: 2,
  SEK: 2,
  NOK: 2,
  DKK: 2,
  PLN: 2,
};

export function formatMoney(minor: unknown, currency: unknown): string | null {
  if (typeof minor !== 'number' || !Number.isFinite(minor)) return null;
  const code = typeof currency === 'string' && /^[A-Z]{3}$/.test(currency) ? currency : null;
  if (!code) return `${minor.toLocaleString('en-US')} minor units`;
  const digits = MINOR_UNIT_DIGITS[code] ?? 2;
  const major = minor / 10 ** digits;
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: code }).format(major);
  } catch {
    return `${major.toLocaleString('en-US')} ${code}`;
  }
}

export function formatDate(value: unknown): string {
  if (typeof value !== 'string' || !value) return '—';
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const date = dateOnly
    ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
    : new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en-US', { dateStyle: 'medium' }).format(date);
}

export function formatCount(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  return value.toLocaleString('en-US');
}

export function cellText(value: unknown): string {
  if (value === null || value === undefined) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// Parses a user-entered major-unit amount into integer minor units. Returns
// null when the text is not a finite non-negative number.
export function toMinorUnits(amount: string, currency: string): number | null {
  const trimmed = amount.trim();
  if (!trimmed) return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  const digits = MINOR_UNIT_DIGITS[currency] ?? 2;
  const minor = Math.round(value * 10 ** digits);
  return Number.isSafeInteger(minor) ? minor : null;
}

// The Metric schema has no currency field, so the currency note lives in the
// definition sentence. Pull an ISO code out when the API provides one.
export function metricCurrency(metric: CrmMetric): string | null {
  const match = /\b([A-Z]{3})\b/.exec(metric.definition ?? '');
  return match?.[1] ?? null;
}

export function metricValueText(metric: CrmMetric): string {
  if (metric.value === null || metric.value === undefined) return '—';
  if (metric.unit === 'minor_currency') {
    const currency = metricCurrency(metric);
    const formatted = formatMoney(metric.value, currency);
    return formatted ?? formatCount(metric.value);
  }
  return formatCount(metric.value);
}

// ------------------------------------------------------------------- metrics

export type MetricCardDef = { key: string; label: string; href: string; linkText: string };

export const METRIC_CARDS: MetricCardDef[] = [
  { key: 'contacts_total', label: 'Contacts', href: '/workspace', linkText: 'See contacts' },
  { key: 'companies_total', label: 'Companies', href: '/workspace', linkText: 'See companies' },
  { key: 'leads_open_count', label: 'Open leads', href: '/workspace', linkText: 'See leads' },
  { key: 'deals_open_count', label: 'Open deals', href: '/pipeline', linkText: 'See deals' },
  { key: 'deals_open_value_minor', label: 'Open deal value', href: '/pipeline', linkText: 'See deals' },
  { key: 'deals_won_count', label: 'Won deals', href: '/pipeline', linkText: 'See won deals' },
  { key: 'deals_won_value_minor', label: 'Won deal value', href: '/pipeline', linkText: 'See won deals' },
  { key: 'campaigns_active_count', label: 'Active campaigns', href: '/campaigns', linkText: 'See campaigns' },
];

// -------------------------------------------------------------------- fetch

export async function fetchAllObjects(typeId: string): Promise<ObjectRecord[]> {
  const api = createApi();
  const rows: ObjectRecord[] = [];
  let cursor: string | null = null;
  // Guard against a runaway cursor; 100 per page covers any realistic tenant.
  for (let page = 0; page < 50; page += 1) {
    const headers = await sessionHeaders();
    const result = (await api.GET('/v1/objects', {
      params: {
        query: {
          type_id: typeId,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        },
        header: headers,
      },
    })) as {
      data?: { data: Schema['ObjectRecord'][]; meta?: { next_cursor?: string | null } };
      error?: unknown;
      response?: { status?: number };
    };
    if (result.error || !result.data) throw apiError(result.error, result.response?.status);
    rows.push(...(result.data.data as ObjectRecord[]));
    cursor = result.data.meta?.next_cursor ?? null;
    if (!cursor) break;
  }
  return rows;
}

export function objectData(record: ObjectRecord): Record<string, unknown> {
  return (record.data ?? {}) as Record<string, unknown>;
}

export function dealStage(record: ObjectRecord): string {
  const stage = objectData(record).stage;
  return typeof stage === 'string' ? stage : '';
}

// ------------------------------------------------------- record page links

// Plain labels for object type keys, shared by the assistant sources list and
// the activity log.
export const RECORD_TYPE_LABELS: Record<string, string> = {
  contact: 'Contact',
  company: 'Company',
  deal: 'Deal',
  lead: 'Lead',
  pipeline: 'Pipeline',
  segment: 'Segment',
  view: 'View',
  campaign: 'Campaign',
  activity: 'Activity',
};

export function recordTypeLabel(typeKey: string): string {
  return RECORD_TYPE_LABELS[typeKey] ?? typeKey;
}

// Contacts and companies open the workspace detail panel through a query
// string. Other types link to the page that lists them.
export function recordHref(typeKey: string, id: string): string {
  switch (typeKey) {
    case 'contact':
    case 'company':
      return `/workspace?record=${encodeURIComponent(id)}`;
    case 'deal':
    case 'pipeline':
      return '/pipeline';
    case 'segment':
      return '/segments';
    case 'campaign':
      return '/campaigns';
    case 'import':
      return '/';
    default:
      return '/workspace';
  }
}

// ---------------------------------------------------------------- object types

export type ObjectTypeInfo = { id: string; key: string; version: number; status: string };

export async function fetchObjectTypes(): Promise<ObjectTypeInfo[]> {
  const api = createApi();
  const result = await api.GET('/v1/object-types', {
    params: { query: { status: 'published' }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data as ObjectTypeInfo[];
}

// ------------------------------------------------------------------ crm api

// A transition conflict carries the server's current copy of the deal so the
// UI can offer refresh or reapply without a second fetch (W3).
export type TransitionError = ApiErrorInfo & { current?: ObjectRecord };

function transitionError(error: unknown): TransitionError {
  const info = extractApiError(error);
  const details =
    error && typeof error === 'object' && 'error' in error
      ? ((error as { error?: { details?: unknown } }).error?.details as unknown[] | undefined)
      : undefined;
  const current = Array.isArray(details)
    ? details
        .map((item) => (item && typeof item === 'object' ? (item as { current?: unknown }).current : null))
        .find((item): item is ObjectRecord => Boolean(item) && typeof item === 'object')
    : undefined;
  return { ...info, ...(current ? { current } : {}) };
}

export async function createPipeline(input: Schema['PipelineCreate']): Promise<CrmPipeline> {
  const api = createApi();
  const result = await api.POST('/v1/crm/pipelines', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function transitionDeal(id: string, input: Schema['DealTransition']): Promise<ObjectRecord> {
  const api = createApi();
  const result = await api.POST('/v1/crm/deals/{id}/transition', {
    params: { path: { id }, header: await mutationHeaders(newIdempotencyKey()) },
    body: input,
  });
  if (result.error || !result.data) {
    throw { ...transitionError(result.error), status: result.response?.status };
  }
  return result.data.data as ObjectRecord;
}

export async function createSegment(input: { name: string; filter_ast: FilterAst }): Promise<CrmSegment> {
  const api = createApi();
  const result = await api.POST('/v1/crm/segments', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: { name: input.name, filter_ast: input.filter_ast } as unknown as Schema['SegmentCreate'],
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  const segment = result.data.data;
  return {
    ...segment,
    filter_ast: isFilterAst(segment.filter_ast) ? segment.filter_ast : input.filter_ast,
  };
}

export async function listSegmentMembers(
  id: string,
  cursor?: string | null,
): Promise<{ rows: ObjectRecord[]; nextCursor: string | null; memberCount: number | null }> {
  const api = createApi();
  const result = await api.GET('/v1/crm/segments/{id}/members', {
    params: {
      path: { id },
      query: cursor ? { cursor } : {},
      header: await sessionHeaders(),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  const meta = result.data.meta as { next_cursor?: string | null; member_count?: number } | undefined;
  return {
    rows: result.data.data as ObjectRecord[],
    nextCursor: meta?.next_cursor ?? null,
    memberCount: typeof meta?.member_count === 'number' ? meta.member_count : null,
  };
}

export async function listCrmViews(type?: string): Promise<CrmView[]> {
  const api = createApi();
  const result = await api.GET('/v1/crm/views', {
    params: { query: type ? { type } : {}, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function createCrmView(input: {
  type: string;
  filter_ast: FilterAst;
  sort?: unknown[];
  columns?: string[];
}): Promise<CrmView> {
  const api = createApi();
  const result = await api.POST('/v1/crm/views', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: {
      type: input.type,
      filter_ast: input.filter_ast,
      sort: input.sort ?? [],
      columns: input.columns ?? [],
    } as unknown as Schema['CrmViewCreate'],
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function getCrmMetric(params: {
  metric: string;
  window?: string;
  timezone?: string;
}): Promise<CrmMetric> {
  const api = createApi();
  const result = await api.GET('/v1/crm/metrics', {
    params: {
      query: {
        metric: params.metric,
        ...(params.window ? { window: params.window } : {}),
        ...(params.timezone ? { timezone: params.timezone } : {}),
      },
      header: await sessionHeaders(),
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ------------------------------------------------------- generic object api

export type CrmRelation = Schema['Relation'];

export async function createObject(input: {
  type_id: string;
  data: Record<string, unknown>;
}): Promise<ObjectRecord> {
  const api = createApi();
  const result = await api.POST('/v1/objects', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: {
      type_id: input.type_id,
      data: input.data as Schema['ObjectCreate']['data'],
    },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data as ObjectRecord;
}

export async function archiveObject(id: string, expectedVersion: number): Promise<ObjectRecord> {
  const api = createApi();
  const result = await api.DELETE('/v1/objects/{id}', {
    params: {
      path: { id },
      header: await mutationHeaders(newIdempotencyKey()),
    },
    body: { expected_version: expectedVersion },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data as ObjectRecord;
}

export async function restoreObject(id: string): Promise<ObjectRecord> {
  const api = createApi();
  const result = await api.POST('/v1/objects/{id}/restore', {
    params: { path: { id }, header: await mutationHeaders(newIdempotencyKey()) },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data as ObjectRecord;
}

export async function getObject(id: string): Promise<ObjectRecord> {
  const api = createApi();
  const result = await api.GET('/v1/objects/{id}', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data as ObjectRecord;
}

export async function createRelation(input: Schema['RelationCreate']): Promise<CrmRelation> {
  const api = createApi();
  const result = await api.POST('/v1/relations', {
    params: { header: await mutationHeaders(newIdempotencyKey()) },
    body: input,
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

export async function listObjectRelations(id: string): Promise<CrmRelation[]> {
  const api = createApi();
  const result = await api.GET('/v1/objects/{id}/relations', {
    params: { path: { id }, header: await sessionHeaders() },
  });
  if (result.error || !result.data) throw apiError(result.error, result.response?.status);
  return result.data.data;
}

// ------------------------------------------------------------- crm records

// Relation records expose only relation_type_id, never the type key, and the
// api has no relation-type lookup route. The mock mirrors the fixture ids from
// tests/fixtures/crm-types.v1.json. The real api assigns per-tenant ids, so a
// contract addition is needed before this works outside mock mode.
export const CAMPAIGN_SEGMENT_RELATION_TYPE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

// Normalizes a segment object record into the Segment response shape. The
// mock injects member_count into record data at read time; when it is absent
// the field stays undefined and the UI shows a dash instead of a guess.
export function segmentFromRecord(record: ObjectRecord): CrmSegment | null {
  const data = objectData(record);
  const name = typeof data.name === 'string' ? data.name : '';
  if (!name || !isFilterAst(data.filter_ast)) return null;
  const memberCount = typeof data.member_count === 'number' ? data.member_count : undefined;
  return {
    id: record.id,
    name,
    filter_ast: data.filter_ast,
    ...(memberCount !== undefined ? { member_count: memberCount } : {}),
  };
}

export async function listSegments(): Promise<CrmSegment[]> {
  const types = await fetchObjectTypes();
  const segmentType = types.find((item) => item.key === 'segment');
  if (!segmentType) return [];
  const rows = await fetchAllObjects(segmentType.id);
  return rows
    .map(segmentFromRecord)
    .filter((segment): segment is CrmSegment => segment !== null)
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export type CampaignListData = {
  campaigns: ObjectRecord[];
  segments: CrmSegment[];
  campaignTypeId: string | null;
};

export async function listCampaignData(): Promise<CampaignListData> {
  const types = await fetchObjectTypes();
  const campaignType = types.find((item) => item.key === 'campaign');
  const segmentType = types.find((item) => item.key === 'segment');
  const [campaignRows, segmentRows] = await Promise.all([
    campaignType ? fetchAllObjects(campaignType.id) : Promise.resolve([]),
    segmentType ? fetchAllObjects(segmentType.id) : Promise.resolve([]),
  ]);
  return {
    campaigns: campaignRows
      .slice()
      .sort((a, b) =>
        a.created_at === b.created_at ? b.id.localeCompare(a.id) : b.created_at.localeCompare(a.created_at),
      ),
    segments: segmentRows
      .map(segmentFromRecord)
      .filter((segment): segment is CrmSegment => segment !== null)
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    campaignTypeId: campaignType?.id ?? null,
  };
}

// ------------------------------------------------------------- campaign ui

export const CAMPAIGN_CHANNELS: { key: string; label: string }[] = [
  { key: 'email', label: 'Email' },
  { key: 'events', label: 'Events' },
  { key: 'social', label: 'Social' },
  { key: 'ads', label: 'Ads' },
  { key: 'other', label: 'Other' },
];

export const CAMPAIGN_STATUSES: { key: string; label: string }[] = [
  { key: 'draft', label: 'Draft' },
  { key: 'active', label: 'Active' },
  { key: 'paused', label: 'Paused' },
  { key: 'ended', label: 'Ended' },
];

export const CAMPAIGN_CURRENCIES = [
  'USD',
  'EUR',
  'GBP',
  'JPY',
  'CAD',
  'AUD',
  'CHF',
  'CNY',
  'INR',
  'MXN',
  'BRL',
  'SEK',
  'NOK',
  'DKK',
  'PLN',
  'KRW',
];

export function labeledValue(options: { key: string; label: string }[], value: unknown): string {
  if (typeof value !== 'string' || !value) return '—';
  return options.find((item) => item.key === value)?.label ?? value;
}
