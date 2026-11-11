import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';

// Mock handlers for the M11c readiness report (contract v15). Snapshots live
// per workspace in sessionStorage. The report is built to exercise every
// state the contract defines: overall level 3, areas at levels 1 through 5,
// one area with no data, metrics with examples and an action link.

type Schema = components['schemas'];
type ReadinessReport = Schema['ReadinessReport'];
type ReadinessArea = Schema['ReadinessArea'];
type ReadinessMetric = Schema['ReadinessMetric'];
type ReadinessSnapshot = Schema['ReadinessSnapshot'];
type ReadinessAreaKey = ReadinessArea['key'];

const STORE_KEY = 'bc-mock-readiness-v1';
const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';

// Synthetic ids and names only; nothing here is real customer data.
const EXAMPLES = {
  contactsWithoutEmail: [
    { id: '11111111-1111-4111-8111-111111111111', label: 'Ada Example' },
    { id: '22222222-2222-4222-8222-222222222222', label: 'Ben Sample' },
  ],
  contactsWithoutName: [
    { id: '33333333-3333-4333-8333-333333333333', label: 'Cora Fixture' },
  ],
  duplicateEmails: [
    { id: '44444444-4444-4444-8444-444444444444', label: 'Dee Demo' },
    { id: '55555555-5555-4555-8555-555555555555', label: 'Eli Example' },
  ],
  dealsWithoutAmount: [
    { id: '66666666-6666-4666-8666-666666666666', label: 'Fern Fixture' },
    { id: '77777777-7777-4777-8777-777777777777', label: 'Gus Sample' },
  ],
  staleDeals: [{ id: '88888888-8888-4888-8888-888888888888', label: 'Hal Demo' }],
};

type ReadinessStore = {
  snapshots: Record<string, ReadinessSnapshot[]>;
};

function emptyStore(): ReadinessStore {
  return { snapshots: {} };
}

const memoryStores = new Map<string, unknown>();

function loadStore<T>(key: string, fallback: T): T {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw !== null) return JSON.parse(raw) as T;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return (memoryStores.get(key) as T | undefined) ?? fallback;
}

function saveStore<T>(key: string, value: T): void {
  memoryStores.set(key, value);
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

function store(): ReadinessStore {
  const loaded = loadStore<ReadinessStore>(STORE_KEY, emptyStore());
  if (!loaded.snapshots || typeof loaded.snapshots !== 'object') loaded.snapshots = {};
  return loaded;
}

function saveStoreAll(value: ReadinessStore): void {
  saveStore(STORE_KEY, value);
}

export function resetReadinessMocks(): void {
  saveStore(STORE_KEY, emptyStore());
}

// ------------------------------------------------------------------ helpers

function requestId(): string {
  return crypto.randomUUID();
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function ok(data: unknown, status = 200) {
  return respond({ data, meta: { request_id: requestId() } }, status);
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function workspaceGate(request: Request): { workspace: string } | { error: ReturnType<typeof respond> } {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return { error: errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400) };
  }
  if (workspace === FORBIDDEN_WORKSPACE_ID) {
    return { error: errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403) };
  }
  return { workspace };
}

function isNoData(metric: ReadinessMetric): boolean {
  return metric.level === null;
}

function areaLevel(metrics: ReadinessMetric[]): number | null {
  const levels = metrics.filter((metric) => !isNoData(metric)).map((metric) => metric.level as number);
  if (levels.length === 0) return null;
  return Math.floor(levels.reduce((sum, level) => sum + level, 0) / levels.length);
}

function recommendationFor(level: number | null): ReadinessArea['recommendation'] {
  if (level === null) return 'no_data';
  if (level <= 1) return 'fix_now';
  if (level <= 3) return 'next';
  return 'leave';
}

function metric(
  partial: Partial<ReadinessMetric> & Pick<ReadinessMetric, 'key' | 'label' | 'unit' | 'target'>,
): ReadinessMetric {
  return {
    value: null,
    level: null,
    count: null,
    total: null,
    examples: [],
    action: null,
    ...partial,
  };
}

function area(
  key: ReadinessAreaKey,
  title: string,
  summary: string,
  metrics: ReadinessMetric[],
): ReadinessArea {
  const level = areaLevel(metrics);
  return { key, title, level, recommendation: recommendationFor(level), summary, metrics };
}

function buildAreas(): ReadinessArea[] {
  return [
    area('data_quality', 'Data quality', 'Most contacts have no email address: 70 of 120 contacts are missing one.', [
      metric({
        key: 'contacts_with_email',
        label: 'Contacts with an email address',
        unit: 'percent',
        value: 41.7,
        level: 1,
        target: '95% or more',
        count: 50,
        total: 120,
        examples: EXAMPLES.contactsWithoutEmail,
        action: {
          kind: 'open_records',
          type_key: 'contact',
          label: 'Show contacts without an email',
          // The generated type is Record<string, never> for the free-form
          // filter_ast object; the runtime value is a normal FilterAst.
          filter_ast: {
            op: 'and',
            clauses: [{ field: 'email', cmp: 'is_null' }],
          } as unknown as Record<string, never>,
        },
      }),
      metric({
        key: 'emails_valid',
        label: 'Email addresses that look valid',
        unit: 'percent',
        value: 78.0,
        level: 3,
        target: '95% or more',
        count: 39,
        total: 50,
        examples: [],
        action: null,
      }),
      metric({
        key: 'contacts_with_name',
        label: 'Contacts with a first and last name',
        unit: 'percent',
        value: 35.0,
        level: 1,
        target: '95% or more',
        count: 42,
        total: 120,
        examples: EXAMPLES.contactsWithoutName,
        action: null,
      }),
      metric({
        key: 'duplicate_emails',
        label: 'Contacts sharing an email address',
        unit: 'percent',
        value: 12.5,
        level: 2,
        target: 'None',
        count: 15,
        total: 120,
        examples: EXAMPLES.duplicateEmails,
        action: null,
      }),
    ]),
    area('pipeline_hygiene', 'Pipeline hygiene', 'A third of open deals have no amount on them.', [
      metric({
        key: 'deals_have_amount',
        label: 'Open deals with an amount',
        unit: 'percent',
        value: 61.7,
        level: 2,
        target: '85% or more',
        count: 29,
        total: 47,
        examples: EXAMPLES.dealsWithoutAmount,
        action: {
          kind: 'open_records',
          type_key: 'deal',
          label: 'Show deals without an amount',
          filter_ast: {
            op: 'and',
            clauses: [{ field: 'amount_minor', cmp: 'is_null' }],
          } as unknown as Record<string, never>,
        },
      }),
      metric({
        key: 'deals_have_close_date',
        label: 'Open deals with an expected close date',
        unit: 'percent',
        value: 74.5,
        level: 3,
        target: '85% or more',
        count: 35,
        total: 47,
        examples: [],
        action: null,
      }),
      metric({
        key: 'stale_open_deals',
        label: 'Open deals with no activity in 30 days',
        unit: 'percent',
        value: 12.8,
        level: 3,
        target: '15% or less',
        count: 6,
        total: 47,
        examples: EXAMPLES.staleDeals,
        action: null,
      }),
    ]),
    area('relationships', 'Connections between records', 'Contacts and deals are well linked to their companies.', [
      metric({
        key: 'contacts_with_company',
        label: 'Contacts linked to a company',
        unit: 'percent',
        value: 96.7,
        level: 5,
        target: '95% or more',
        count: 116,
        total: 120,
        examples: [],
        action: null,
      }),
      metric({
        key: 'deals_with_contact',
        label: 'Deals linked to a contact',
        unit: 'percent',
        value: 95.7,
        level: 5,
        target: '95% or more',
        count: 45,
        total: 47,
        examples: [],
        action: null,
      }),
    ]),
    area('freshness', 'Freshness', 'Most records were updated in the last 90 days.', [
      metric({
        key: 'records_touched_90d',
        label: 'Records updated in the last 90 days',
        unit: 'percent',
        value: 63.5,
        level: 4,
        target: '50% or more',
        count: 127,
        total: 200,
        examples: [],
        action: null,
      }),
    ]),
    area('access', 'Ownership and access', 'Not enough data yet to score ownership and access.', [
      metric({
        key: 'managers',
        label: 'People who manage at least one record',
        unit: 'count',
        value: null,
        level: null,
        target: '2 or more',
        count: null,
        total: null,
        examples: [],
        action: null,
      }),
      metric({
        key: 'expired_invitations',
        label: 'Invitations past their expiry date',
        unit: 'count',
        value: null,
        level: null,
        target: 'None',
        count: null,
        total: null,
        examples: [],
        action: null,
      }),
      metric({
        key: 'idle_api_keys',
        label: 'API keys not used in the last 30 days',
        unit: 'count',
        value: null,
        level: null,
        target: 'None',
        count: null,
        total: null,
        examples: [],
        action: null,
      }),
    ]),
    area('ai_readiness', 'AI readiness', 'Plans are waiting for review before the AI can use the data.', [
      metric({
        key: 'records_ready_for_questions',
        label: 'Contacts and deals ready for AI questions',
        unit: 'percent',
        value: 71.9,
        level: 3,
        target: '70% or more',
        count: 120,
        total: 167,
        examples: [],
        action: null,
      }),
      metric({
        key: 'plans_waiting',
        label: 'AI plans waiting for review',
        unit: 'count',
        value: 3,
        level: 3,
        target: '5 or fewer',
        count: 3,
        total: null,
        examples: [],
        action: null,
      }),
    ]),
  ];
}

function buildReport(areas: ReadinessArea[]): ReadinessReport {
  const levels = areas
    .map((entry) => entry.level)
    .filter((level): level is number => level !== null);
  const overall = levels.length === 0 ? null : Math.floor(levels.reduce((a, b) => a + b, 0) / levels.length);
  const labels: Record<number, string> = {
    1: 'Needs repair',
    2: 'Fragile',
    3: 'Usable',
    4: 'Solid',
    5: 'Ready',
  };
  return {
    generated_at: new Date().toISOString(),
    overall_level: overall,
    overall_label: overall === null ? 'Not enough data yet' : (labels[overall] ?? 'Usable'),
    areas,
    history: [],
  };
}

function seededSnapshots(now: number): ReadinessSnapshot[] {
  const areaLevels = (overrides: Partial<Record<ReadinessAreaKey, number | null>>): Record<string, number | null> => ({
    data_quality: 2,
    pipeline_hygiene: 3,
    relationships: 4,
    freshness: 4,
    access: null,
    ai_readiness: 3,
    ...overrides,
  });
  return [
    {
      id: crypto.randomUUID(),
      created_at: new Date(now - 3 * 24 * 60 * 60 * 1000).toISOString(),
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      overall_level: 3,
      areas: areaLevels({ data_quality: 2, relationships: 4 }),
    },
    {
      id: crypto.randomUUID(),
      created_at: new Date(now - 9 * 24 * 60 * 60 * 1000).toISOString(),
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      overall_level: 2,
      areas: areaLevels({ data_quality: 1, relationships: 3, ai_readiness: 2 }),
    },
  ];
}

function snapshotsFor(workspace: string): ReadinessSnapshot[] {
  const data = store();
  let list = data.snapshots[workspace];
  if (!list) {
    list = seededSnapshots(Date.now());
    data.snapshots[workspace] = list;
    saveStoreAll(data);
  }
  return list;
}

function reportFor(workspace: string): ReadinessReport {
  const report = buildReport(buildAreas());
  report.history = [...snapshotsFor(workspace)];
  return report;
}

// ------------------------------------------------------------------ routes

export const readinessHandlers: RequestHandler[] = [
  http.get(/\/v1\/diagnostics\/readiness$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    return ok(reportFor(gate.workspace));
  }),

  http.post(/\/v1\/diagnostics\/readiness\/snapshots$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const report = reportFor(gate.workspace);
    const snapshot: ReadinessSnapshot = {
      id: crypto.randomUUID(),
      created_at: new Date().toISOString(),
      created_by: MOCK_CURRENT_PRINCIPAL_ID,
      overall_level: report.overall_level,
      areas: Object.fromEntries(
        Object.entries(report.areas).map(([key, entry]) => [key, entry.level]),
      ) as Record<string, number | null>,
    };
    const data = store();
    const list = data.snapshots[gate.workspace] ?? [];
    list.unshift(snapshot);
    data.snapshots[gate.workspace] = list.slice(0, 10);
    saveStoreAll(data);
    return ok(snapshot, 201);
  }),
];
