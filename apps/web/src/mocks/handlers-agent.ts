import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { markObjectsArchived } from '../lib/screens/archived.ts';
import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';
import { CRM_SEED_OBJECTS, recordWorkspace } from './crm-seed.ts';
import { mockAiEnabled, mockMembersFor } from './handlers-workspace.ts';
import {
  mockCancelPlaybookRunForAgent,
  mockCheckPlaybookStart,
  mockPlaybookTitleForKey,
  mockStartPlaybookRunForAgent,
} from './handlers-playbooks.ts';
import type { MockObjectRecord, MockRelation } from './handlers.ts';

// Mock handlers for the M11b governed agent surface (contract v7 section 4).
// Plans are stateful per workspace in sessionStorage like the other mock
// stores; approve, reject and undo change plan state and the shared object
// and relation stores so later record reads see the effects.
//
// The mock caller is the seeded owner, so every decision succeeds. The stale
// move-stage seed carries an expected_version one behind the stored copy of
// its deal, so approving it fails the way the real executor would.

type Schema = components['schemas'];
type AgentPlan = Schema['AgentPlan'];
type AgentStepType = Schema['AgentStepView']['type'];
type AgentAuthority = Schema['AgentAuthority'];
type AgentAuthorityRule = Schema['AgentAuthorityRule'];
type ManagementSummary = Schema['ManagementSummary'];
type ActionLogEntry = Schema['ActionLogEntry'];

type StepOutcome = { state: 'done' | 'failed' | 'undone' | 'skipped'; result: Record<string, unknown> };

// Values needed to put a record back on undo. Kept off the API shape:
// AgentStepOutcome.result must never carry record values.
type UndoData = {
  patch?: Record<string, unknown>;
};

type StoredStep = {
  step: number;
  type: AgentStepType;
  input: Record<string, unknown>;
  preview: { summary: string; changes: { field: string; before: unknown; after: unknown }[] };
  outcome: StepOutcome | null;
  undo?: UndoData;
};

type StoredPlan = Omit<AgentPlan, 'steps'> & { steps: StoredStep[]; workspace?: string };

type AgentStore = {
  plans: StoredPlan[];
  authority: Record<string, AgentAuthority>;
};

const AGENT_KEY = 'bc-mock-agent-v1';
const OBJECTS_KEY = 'bc-mock-objects-v1';
const RELATIONS_KEY = 'bc-mock-relations-v1';
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_OPEN_PLANS = 50;
const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';

const STEP_TYPES: readonly AgentStepType[] = [
  'object.create',
  'object.update',
  'deal.move_stage',
  'relation.create',
  'playbook.start',
];

const AUTHORITY_DEFAULT: AgentAuthority = {
  'object.create': { mode: 'approve' },
  'object.update': { mode: 'approve' },
  'deal.move_stage': { mode: 'approve' },
  'relation.create': { mode: 'approve' },
  'playbook.start': { mode: 'approve' },
};

// Member ids mirror the seed rows in handlers-workspace.ts.
const MEMBER_AVERY = '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a03';
const MEMBER_CASEY = '5f0c1a2e-3b4d-4e5f-8a9b-0c1d2e3f4a02';

// ----------------------------------------------------------------- storage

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

function emptyStore(): AgentStore {
  return { plans: [], authority: {} };
}

function store(): AgentStore {
  const loaded = loadStore<AgentStore>(AGENT_KEY, emptyStore());
  if (!Array.isArray(loaded.plans)) loaded.plans = [];
  if (!loaded.authority || typeof loaded.authority !== 'object') loaded.authority = {};
  return loaded;
}

function saveStoreAll(value: AgentStore): void {
  saveStore(AGENT_KEY, value);
}

export function resetAgentMocks(): void {
  saveStore(AGENT_KEY, emptyStore());
}

// ------------------------------------------------------------ record reads

function isBrowser(): boolean {
  return typeof sessionStorage !== 'undefined';
}

function loadStoredObjects(): MockObjectRecord[] {
  if (!isBrowser()) return [];
  try {
    const raw = sessionStorage.getItem(OBJECTS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? (parsed as MockObjectRecord[]) : [];
  } catch {
    return [];
  }
}

function saveStoredObjects(rows: MockObjectRecord[]): void {
  if (!isBrowser()) return;
  try {
    sessionStorage.setItem(OBJECTS_KEY, JSON.stringify(rows));
  } catch {
    // Storage blocked; reads still see the in-memory seeds.
  }
}

function loadStoredRelations(): MockRelation[] {
  if (!isBrowser()) return [];
  try {
    const raw = sessionStorage.getItem(RELATIONS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return Array.isArray(parsed) ? (parsed as MockRelation[]) : [];
  } catch {
    return [];
  }
}

function saveStoredRelations(rows: MockRelation[]): void {
  if (!isBrowser()) return;
  try {
    sessionStorage.setItem(RELATIONS_KEY, JSON.stringify(rows));
  } catch {
    // ignore
  }
}

function findRecord(workspace: string, id: string): MockObjectRecord | null {
  const stored = loadStoredObjects().find(
    (item) => item.id === id && recordWorkspace(item) === workspace,
  );
  if (stored) return stored;
  const seed = CRM_SEED_OBJECTS.find((item) => item.id === id && recordWorkspace(item) === workspace);
  return seed ?? null;
}

function recordLabel(record: MockObjectRecord | null, id: string): string {
  if (!record) return `record ${id.slice(0, 8)}`;
  const data = record.data;
  for (const key of ['name', 'title', 'email']) {
    const value = data[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return `record ${id.slice(0, 8)}`;
}

function upsertStoredRecord(record: MockObjectRecord): void {
  const rows = loadStoredObjects();
  const index = rows.findIndex((item) => item.id === record.id && recordWorkspace(item) === recordWorkspace(record));
  if (index >= 0) rows[index] = record;
  else rows.push(record);
  saveStoredObjects(rows);
}

function writeRecordUpdate(workspace: string, record: MockObjectRecord, patch: Record<string, unknown>): MockObjectRecord {
  const after: MockObjectRecord = {
    ...record,
    data: { ...record.data, ...patch },
    version: record.version + 1,
    updated_at: new Date().toISOString(),
    workspace,
  };
  upsertStoredRecord(after);
  return after;
}

// ------------------------------------------------------------ plan helpers

function hashFor(seed: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= BigInt(seed.charCodeAt(i));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, '0').repeat(4);
}

function planIsExpired(plan: StoredPlan, now = Date.now()): boolean {
  if (plan.state === 'EXPIRED') return true;
  if (plan.state !== 'PROPOSED') return false;
  const expiry = Date.parse(plan.expires_at);
  return !Number.isNaN(expiry) && expiry <= now;
}

function effectiveState(plan: StoredPlan): AgentPlan['state'] {
  return planIsExpired(plan) ? 'EXPIRED' : plan.state;
}

function serializePlan(plan: StoredPlan): AgentPlan {
  const { workspace: _workspace, ...rest } = plan;
  void _workspace;
  return {
    ...rest,
    state: effectiveState(plan),
    steps: plan.steps.map((step) => {
      const { undo: _undo, ...view } = step;
      void _undo;
      return view;
    }) as unknown as AgentPlan['steps'],
  };
}

function authorityFor(storeData: AgentStore, workspace: string): AgentAuthority {
  return storeData.authority[workspace] ?? AUTHORITY_DEFAULT;
}

function authorityMode(authority: AgentAuthority, type: AgentStepType): AgentAuthorityRule['mode'] {
  return authority[type]?.mode ?? 'approve';
}

function stepTypeOf(input: Record<string, unknown>): AgentStepType | null {
  const type = input.type;
  return typeof type === 'string' && (STEP_TYPES as readonly string[]).includes(type)
    ? (type as AgentStepType)
    : null;
}

function stageName(key: unknown): string {
  if (typeof key !== 'string' || key === '') return 'another stage';
  return key.charAt(0).toUpperCase() + key.slice(1).replaceAll('_', ' ');
}

function previewForStep(workspace: string, index: number, input: Record<string, unknown>): StoredStep {
  const type = stepTypeOf(input) ?? 'object.update';
  const base = { step: index, type, input };
  if (type === 'object.create') {
    const typeKey = typeof input.type_key === 'string' ? input.type_key : 'record';
    const data = (input.data ?? {}) as Record<string, unknown>;
    const name = typeof data.name === 'string' ? data.name : typeof data.title === 'string' ? data.title : '';
    const changes = Object.keys(data).map((field) => ({ field, before: null, after: data[field] ?? null }));
    return {
      ...base,
      preview: {
        summary: `Add a new ${typeKey}${name ? ` named ${name}` : ''}.`,
        changes,
      },
      outcome: null,
    };
  }
  if (type === 'object.update') {
    const objectId = typeof input.object_id === 'string' ? input.object_id : '';
    const record = findRecord(workspace, objectId);
    const patch = (input.patch ?? {}) as Record<string, unknown>;
    const changes = Object.keys(patch).map((field) => ({
      field,
      before: record ? (record.data[field] ?? null) : null,
      after: patch[field] ?? null,
    }));
    const fields = Object.keys(patch).map((field) => field.replaceAll('_', ' ')).join(', ');
    return {
      ...base,
      preview: {
        summary: `Update ${recordLabel(record, objectId)}: set ${fields || 'fields'}.`,
        changes,
      },
      outcome: null,
    };
  }
  if (type === 'deal.move_stage') {
    const objectId = typeof input.object_id === 'string' ? input.object_id : '';
    const record = findRecord(workspace, objectId);
    const toStage = input.to_stage;
    const before = record && typeof record.data.stage === 'string' ? record.data.stage : null;
    return {
      ...base,
      preview: {
        summary: `Move ${recordLabel(record, objectId)} from ${stageName(before)} to ${stageName(toStage)}.`,
        changes: [{ field: 'stage', before, after: toStage ?? null }],
      },
      outcome: null,
    };
  }
  if (type === 'playbook.start') {
    const key = typeof input.playbook_key === 'string' ? input.playbook_key : '';
    const objectId = typeof input.object_id === 'string' ? input.object_id : '';
    const record = findRecord(workspace, objectId);
    const title = mockPlaybookTitleForKey(workspace, key) ?? key;
    const target = record ? `${record.type_key} ${recordLabel(record, objectId)}` : recordLabel(null, objectId);
    return {
      ...base,
      preview: {
        summary: `Start '${title}' on ${target}.`,
        changes: [],
      },
      outcome: null,
    };
  }
  const sourceId = typeof input.source_id === 'string' ? input.source_id : '';
  const targetId = typeof input.target_id === 'string' ? input.target_id : '';
  const source = findRecord(workspace, sourceId);
  const target = findRecord(workspace, targetId);
  return {
    ...base,
    preview: {
      summary: `Link ${recordLabel(source, sourceId)} to ${recordLabel(target, targetId)}.`,
      changes: [],
    },
    outcome: null,
  };
}

function buildSteps(workspace: string, inputs: Record<string, unknown>[]): StoredStep[] {
  return inputs.map((input, index) => previewForStep(workspace, index, input));
}

function newPlan(
  workspace: string,
  input: { title: string; steps: Record<string, unknown>[]; source: 'api' | 'assistant'; auto: boolean },
): StoredPlan {
  const now = Date.now();
  const plan: StoredPlan = {
    id: crypto.randomUUID(),
    title: input.title.slice(0, 120),
    source: input.source,
    state: 'PROPOSED',
    principal_id: MOCK_CURRENT_PRINCIPAL_ID,
    steps: buildSteps(workspace, input.steps),
    plan_hash: hashFor(`${workspace}:${input.title}:${now}`),
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + PLAN_TTL_MS).toISOString(),
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    auto: input.auto,
    execution_error: null,
    undone_at: null,
    workspace,
  };
  return plan;
}

function openPlanCount(workspace: string): number {
  const now = Date.now();
  return plansFor(workspace).filter(
    (plan) => plan.state === 'PROPOSED' && !planIsExpired(plan, now),
  ).length;
}

function plansFor(workspace: string): StoredPlan[] {
  const storeData = store();
  if (!storeData.plans.some((plan) => plan.workspace === workspace)) {
    seedPlans(storeData, workspace);
    saveStoreAll(storeData);
  }
  return storeData.plans.filter((plan) => plan.workspace === workspace);
}

function findPlan(workspace: string, id: string): StoredPlan | null {
  return plansFor(workspace).find((plan) => plan.id === id) ?? null;
}

function savePlan(plan: StoredPlan): void {
  const storeData = store();
  const index = storeData.plans.findIndex((item) => item.id === plan.id && item.workspace === plan.workspace);
  if (index >= 0) storeData.plans[index] = plan;
  else storeData.plans.push(plan);
  saveStoreAll(storeData);
}

// ------------------------------------------------------------ seed plans

function seedStep(
  index: number,
  type: AgentStepType,
  input: Record<string, unknown>,
  summary: string,
  changes: { field: string; before: unknown; after: unknown }[],
  outcome: StepOutcome | null = null,
  undo?: UndoData,
): StoredStep {
  return { step: index, type, input, preview: { summary, changes }, outcome, undo };
}

function seedPlans(storeData: AgentStore, workspace: string): void {
  const now = Date.now();
  const hoursAgo = (hours: number) => new Date(now - hours * 60 * 60 * 1000).toISOString();
  const daysAgo = (days: number) => new Date(now - days * 24 * 60 * 60 * 1000).toISOString();

  const updatePlan: StoredPlan = {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c01',
    title: 'Update Website redesign amount',
    source: 'api',
    state: 'PROPOSED',
    principal_id: MEMBER_AVERY,
    steps: [
      seedStep(
        0,
        'object.update',
        { type: 'object.update', object_id: 'seed-deal-01', patch: { amount_minor: 140000 }, expected_version: 1 },
        'Update Website redesign: set amount minor.',
        [{ field: 'amount_minor', before: 125000, after: 140000 }],
      ),
    ],
    plan_hash: hashFor('seed-update'),
    created_at: hoursAgo(3),
    expires_at: new Date(now + 21 * 60 * 60 * 1000).toISOString(),
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    auto: false,
    execution_error: null,
    undone_at: null,
    workspace,
  };

  const movePlan: StoredPlan = {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c02',
    title: 'Move SEO audit to Proposal',
    source: 'assistant',
    state: 'PROPOSED',
    principal_id: MEMBER_CASEY,
    steps: [
      seedStep(
        0,
        'deal.move_stage',
        { type: 'deal.move_stage', object_id: 'seed-deal-03', to_stage: 'proposal', expected_version: 1 },
        'Move SEO audit from Qualified to Proposal.',
        [{ field: 'stage', before: 'qualified', after: 'proposal' }],
      ),
    ],
    plan_hash: hashFor('seed-move'),
    created_at: hoursAgo(5),
    expires_at: new Date(now + 19 * 60 * 60 * 1000).toISOString(),
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    auto: false,
    execution_error: null,
    undone_at: null,
    workspace,
  };

  const donePlan: StoredPlan = {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c03',
    title: 'Raise Spring email series budget',
    source: 'api',
    state: 'DONE',
    principal_id: MEMBER_AVERY,
    steps: [
      seedStep(
        0,
        'object.update',
        { type: 'object.update', object_id: 'seed-campaign-01', patch: { budget_minor: 600000 }, expected_version: 1 },
        'Update Spring email series: set budget minor.',
        [{ field: 'budget_minor', before: 500000, after: 600000 }],
        { state: 'done', result: { object_id: 'seed-campaign-01', before_version: 1, after_version: 2 } },
        { patch: { budget_minor: 500000 } },
      ),
    ],
    plan_hash: hashFor('seed-done'),
    created_at: daysAgo(2),
    expires_at: daysAgo(1),
    decided_at: daysAgo(1),
    decided_by: MOCK_CURRENT_PRINCIPAL_ID,
    reject_reason: null,
    auto: false,
    execution_error: null,
    undone_at: null,
    workspace,
  };

  const rejectedPlan: StoredPlan = {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c04',
    title: 'Add a new contact',
    source: 'assistant',
    state: 'REJECTED',
    principal_id: MEMBER_CASEY,
    steps: [
      seedStep(
        0,
        'object.create',
        {
          type: 'object.create',
          type_key: 'contact',
          data: { name: 'Robin Example', email: 'robin.example@example.test', lifecycle_stage: 'new' },
        },
        'Add a new contact named Robin Example.',
        [
          { field: 'name', before: null, after: 'Robin Example' },
          { field: 'email', before: null, after: 'robin.example@example.test' },
          { field: 'lifecycle_stage', before: null, after: 'new' },
        ],
      ),
    ],
    plan_hash: hashFor('seed-rejected'),
    created_at: daysAgo(3),
    expires_at: daysAgo(2),
    decided_at: daysAgo(2),
    decided_by: MOCK_CURRENT_PRINCIPAL_ID,
    reject_reason: 'We will add this person by hand.',
    auto: false,
    execution_error: null,
    undone_at: null,
    workspace,
  };

  const failedPlan: StoredPlan = {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c05',
    title: 'Update two deals and move one',
    source: 'api',
    state: 'FAILED',
    principal_id: MEMBER_AVERY,
    steps: [
      seedStep(
        0,
        'object.update',
        { type: 'object.update', object_id: 'seed-deal-05', patch: { expected_close: '2027-01-31' }, expected_version: 1 },
        'Update Landing pages: set expected close.',
        [{ field: 'expected_close', before: '2026-12-01', after: '2027-01-31' }],
        { state: 'done', result: { object_id: 'seed-deal-05', before_version: 1, after_version: 2 } },
      ),
      seedStep(
        1,
        'deal.move_stage',
        { type: 'deal.move_stage', object_id: 'seed-deal-06', to_stage: 'qualified', expected_version: 1 },
        'Move Social plan from New to Qualified.',
        [{ field: 'stage', before: 'new', after: 'qualified' }],
        { state: 'failed', result: { error: 'The record changed since the plan was proposed.' } },
      ),
    ],
    plan_hash: hashFor('seed-failed'),
    created_at: daysAgo(1),
    expires_at: hoursAgo(-1),
    decided_at: daysAgo(1),
    decided_by: MOCK_CURRENT_PRINCIPAL_ID,
    reject_reason: null,
    auto: false,
    execution_error: 'The record changed since the plan was proposed.',
    undone_at: null,
    workspace,
  };

  // A proposal whose window already passed reads as EXPIRED, so the queue can
  // show the disabled state without a special seed flag.
  const expiredPlan: StoredPlan = {
    id: '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c06',
    title: 'Old link suggestion',
    source: 'api',
    state: 'PROPOSED',
    principal_id: MEMBER_AVERY,
    steps: [
      seedStep(
        0,
        'relation.create',
        { type: 'relation.create', relation_type_key: 'campaign_segment', source_id: 'seed-campaign-02', target_id: 'seed-segment-qualified' },
        'Link Winter webinar to Qualified contacts.',
        [],
      ),
    ],
    plan_hash: hashFor('seed-expired'),
    created_at: daysAgo(2),
    expires_at: hoursAgo(6),
    decided_at: null,
    decided_by: null,
    reject_reason: null,
    auto: false,
    execution_error: null,
    undone_at: null,
    workspace,
  };

  storeData.plans.push(updatePlan, movePlan, donePlan, rejectedPlan, failedPlan, expiredPlan);

  // The move plan expects version 1 but the deal sits at version 2, and the
  // DONE plan's update is reflected on the campaign, so approve and undo show
  // real effects. Stored copies shadow the seeds at read time.
  const deal3 = findRecord(workspace, 'seed-deal-03');
  if (deal3) upsertStoredRecord({ ...deal3, version: 2, workspace });
  const campaign1 = findRecord(workspace, 'seed-campaign-01');
  if (campaign1) {
    upsertStoredRecord({
      ...campaign1,
      data: { ...campaign1.data, budget_minor: 600000 },
      version: 2,
      workspace,
    });
  }
}

// ------------------------------------------------------------ executor

type StepFailure = { index: number; message: string };

function checkStep(workspace: string, step: StoredStep): StepFailure | null {
  const input = step.input;
  if (step.type === 'object.update' || step.type === 'deal.move_stage') {
    const objectId = typeof input.object_id === 'string' ? input.object_id : '';
    const record = findRecord(workspace, objectId);
    if (!record) return { index: step.step, message: 'A record in this plan no longer exists.' };
    const expected = typeof input.expected_version === 'number' ? input.expected_version : -1;
    if (record.version !== expected) {
      return { index: step.step, message: 'The record changed since the plan was proposed.' };
    }
    return null;
  }
  if (step.type === 'object.create') {
    const typeKey = input.type_key;
    if (typeof typeKey !== 'string' || !['contact', 'company', 'deal', 'lead', 'campaign'].includes(typeKey)) {
      return { index: step.step, message: 'The record type in this plan is not known.' };
    }
    return null;
  }
  if (step.type === 'playbook.start') {
    const key = typeof input.playbook_key === 'string' ? input.playbook_key : '';
    const objectId = typeof input.object_id === 'string' ? input.object_id : '';
    const problem = mockCheckPlaybookStart(workspace, key, objectId);
    if (problem) return { index: step.step, message: problem };
    return null;
  }
  const sourceId = typeof input.source_id === 'string' ? input.source_id : '';
  const targetId = typeof input.target_id === 'string' ? input.target_id : '';
  if (!findRecord(workspace, sourceId) || !findRecord(workspace, targetId)) {
    return { index: step.step, message: 'A record in this plan no longer exists.' };
  }
  return null;
}

type RecordStore = typeof import('./handlers.ts');
let recordStorePromise: Promise<RecordStore> | null = null;

function recordStore(): Promise<RecordStore> {
  recordStorePromise ??= import('./handlers.ts');
  return recordStorePromise;
}

async function applyStep(workspace: string, step: StoredStep): Promise<Record<string, unknown>> {
  const input = step.input;
  const store = await recordStore();
  if (step.type === 'object.create') {
    const typeKey = input.type_key as keyof typeof store.OBJECT_TYPE_IDS;
    const typeId = store.OBJECT_TYPE_IDS[typeKey];
    const now = new Date().toISOString();
    const record: MockObjectRecord = {
      id: crypto.randomUUID(),
      type_id: typeId,
      type_key: typeKey,
      data: { ...((input.data ?? {}) as Record<string, unknown>) },
      version: 1,
      source_ref: null,
      created_at: now,
      updated_at: now,
      workspace,
    };
    upsertStoredRecord(record);
    return { object_id: record.id, after_version: 1 };
  }
  if (step.type === 'object.update' || step.type === 'deal.move_stage') {
    const objectId = input.object_id as string;
    const record = findRecord(workspace, objectId);
    if (!record) throw new Error('missing record');
    const patch =
      step.type === 'deal.move_stage'
        ? { stage: input.to_stage }
        : ((input.patch ?? {}) as Record<string, unknown>);
    const before: Record<string, unknown> = {};
    for (const field of Object.keys(patch)) before[field] = record.data[field] ?? null;
    const after = writeRecordUpdate(workspace, record, patch);
    step.undo = { patch: before };
    try {
      const { recordMockEdit } = await import('./handlers-record.ts');
      recordMockEdit(workspace, objectId, record, after, MOCK_CURRENT_PRINCIPAL_ID);
    } catch {
      // History is a nicety; the record write already landed.
    }
    return { object_id: objectId, before_version: record.version, after_version: after.version };
  }
  if (step.type === 'playbook.start') {
    const { playbook_run_id } = mockStartPlaybookRunForAgent(
      workspace,
      input.playbook_key as string,
      input.object_id as string,
    );
    return { playbook_run_id };
  }
  const relationTypeKey = input.relation_type_key as string;
  const relationTypeId = store.RELATION_TYPE_IDS[relationTypeKey as keyof typeof store.RELATION_TYPE_IDS];
  const relation: MockRelation = {
    id: crypto.randomUUID(),
    relation_type_id: relationTypeId,
    source_id: input.source_id as string,
    target_id: input.target_id as string,
    created_at: new Date().toISOString(),
    workspace,
  };
  saveStoredRelations([...loadStoredRelations(), relation]);
  return { relation_id: relation.id };
}

// Runs every step or none, like the real executor's rolled-back failure.
// Validation happens for all steps before any write, so a validation
// failure marks the bad step failed and the rest skipped.
async function executePlan(workspace: string, plan: StoredPlan): Promise<string | null> {
  for (const step of plan.steps) {
    const failure = checkStep(workspace, step);
    if (failure) {
      for (const other of plan.steps) {
        if (other.step === failure.index) {
          other.outcome = { state: 'failed', result: { error: failure.message } };
        } else {
          other.outcome = { state: 'skipped', result: {} };
        }
      }
      return failure.message;
    }
  }
  for (const step of plan.steps) {
    try {
      step.outcome = { state: 'done', result: await applyStep(workspace, step) };
    } catch {
      step.outcome = { state: 'failed', result: { error: 'The change could not be applied.' } };
      for (const other of plan.steps) {
        if (other.step > step.step && other.outcome === null) other.outcome = { state: 'skipped', result: {} };
      }
      return 'The change could not be applied.';
    }
  }
  return null;
}

// ------------------------------------------------------------ undo

async function undoStep(workspace: string, step: StoredStep): Promise<StepOutcome> {
  const input = step.input;
  const result = (step.outcome?.result ?? {}) as Record<string, unknown>;
  if (step.type === 'object.create') {
    const objectId = typeof result.object_id === 'string' ? result.object_id : '';
    const record = findRecord(workspace, objectId);
    const afterVersion = typeof result.after_version === 'number' ? result.after_version : 1;
    if (record && record.version === afterVersion) {
      markObjectsArchived([objectId]);
      return { state: 'undone', result: { object_id: objectId } };
    }
    return { state: 'skipped', result: { reason: 'changed since' } };
  }
  if (step.type === 'object.update' || step.type === 'deal.move_stage') {
    const objectId = typeof input.object_id === 'string' ? input.object_id : '';
    const record = findRecord(workspace, objectId);
    const afterVersion = typeof result.after_version === 'number' ? result.after_version : record?.version;
    if (!record || record.version !== afterVersion) {
      return { state: 'skipped', result: { reason: 'changed since' } };
    }
    const patch = step.undo?.patch ?? {};
    const after = writeRecordUpdate(workspace, record, patch);
    try {
      const { recordMockEdit } = await import('./handlers-record.ts');
      recordMockEdit(workspace, objectId, record, after, MOCK_CURRENT_PRINCIPAL_ID);
    } catch {
      // ignore
    }
    return { state: 'undone', result: { object_id: objectId, after_version: after.version } };
  }
  if (step.type === 'playbook.start') {
    const runId = typeof result.playbook_run_id === 'string' ? result.playbook_run_id : '';
    if (mockCancelPlaybookRunForAgent(workspace, runId) === 'cancelled') {
      return { state: 'undone', result: { playbook_run_id: runId } };
    }
    return { state: 'skipped', result: { reason: 'already worked on' } };
  }
  const relationId = typeof result.relation_id === 'string' ? result.relation_id : '';
  const rows = loadStoredRelations();
  const index = rows.findIndex((item) => item.id === relationId && recordWorkspace(item) === workspace);
  if (index >= 0) {
    rows.splice(index, 1);
    saveStoredRelations(rows);
    return { state: 'undone', result: { relation_id: relationId } };
  }
  return { state: 'skipped', result: { reason: 'already gone' } };
}

// ----------------------------------------------------------------- routes

function requestId(): string {
  return crypto.randomUUID();
}

function meta(): { request_id: string; next_cursor: string | null } {
  return { request_id: requestId(), next_cursor: null };
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function ok(data: unknown, status = 200) {
  return respond({ data, meta: meta() }, status);
}

function okList(data: unknown[], nextCursor: string | null) {
  return respond({ data, meta: { request_id: requestId(), next_cursor: nextCursor } });
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function gate(request: Request): { workspace: string } | { error: ReturnType<typeof respond> } {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) return { error: errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400) };
  if (workspace === FORBIDDEN_WORKSPACE_ID) {
    return { error: errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403) };
  }
  return { workspace };
}

function requireIdem(request: Request) {
  if (!request.headers.get('Idempotency-Key')) {
    return errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.', 400);
  }
  return null;
}

function planIdFrom(request: Request): string {
  return new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

async function parseBody(request: Request): Promise<Record<string, unknown>> {
  return asRecord(await request.json().catch(() => null)) ?? {};
}

const PLAN_STATES = new Set(['PROPOSED', 'DONE', 'FAILED', 'REJECTED', 'EXPIRED', 'UNDONE']);

function validateStepsBody(raw: unknown): { steps: Record<string, unknown>[] } | { error: string } {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 25) {
    return { error: 'steps must be a list of 1 to 25 steps.' };
  }
  const steps: Record<string, unknown>[] = [];
  for (const item of raw) {
    const step = asRecord(item);
    const type = step?.type;
    if (!step || typeof type !== 'string' || !(STEP_TYPES as readonly string[]).includes(type)) {
      return { error: 'Each step needs a known type.' };
    }
    steps.push(step);
  }
  return { steps };
}

function validatePlanCreate(
  storeData: AgentStore,
  workspace: string,
  body: Record<string, unknown>,
): { title: string; steps: Record<string, unknown>[]; auto: boolean } | { error: string } {
  const title = typeof body.title === 'string' ? body.title.trim() : '';
  if (title === '' || title.length > 120) return { error: 'title must be 1 to 120 characters.' };
  const checked = validateStepsBody(body.steps);
  if ('error' in checked) return checked;
  const authority = authorityFor(storeData, workspace);
  for (const step of checked.steps) {
    const type = stepTypeOf(step);
    if (type && authorityMode(authority, type) === 'never') {
      return { error: 'This kind of change is turned off for AI plans.' };
    }
  }
  const auto = checked.steps.every((step) => {
    const type = stepTypeOf(step);
    return type !== null && authorityMode(authority, type) === 'auto';
  });
  return { title, steps: checked.steps, auto };
}

async function createPlanFromBody(
  workspace: string,
  body: Record<string, unknown>,
  source: 'api' | 'assistant',
): Promise<{ plan: StoredPlan } | { error: string; status: number }> {
  // plansFor seeds the workspace plans first; store() then re-reads the
  // persisted copy so the push below cannot clobber the seeds.
  plansFor(workspace);
  const storeData = store();
  const validated = validatePlanCreate(storeData, workspace, body);
  if ('error' in validated) return { error: validated.error, status: 422 };
  if (openPlanCount(workspace) >= MAX_OPEN_PLANS) {
    return { error: 'This workspace already has 50 open plans.', status: 409 };
  }
  const plan = newPlan(workspace, { ...validated, source });
  if (plan.auto) {
    const failure = await executePlan(workspace, plan);
    if (failure === null) {
      plan.state = 'DONE';
      plan.decided_at = new Date().toISOString();
      plan.decided_by = MOCK_CURRENT_PRINCIPAL_ID;
    } else {
      // Auto failure leaves a reviewable PROPOSED plan, like the real API.
      plan.auto = false;
      for (const step of plan.steps) step.outcome = null;
    }
  }
  storeData.plans.push(plan);
  saveStoreAll(storeData);
  return { plan };
}

// Assistant plan: deterministic plans from the instruction, like the stub
// model the contract tests use. Keywords pick the step; anything else updates
// a deal's close date. expected_version is read live so the plan approves
// cleanly whenever the seeds have run.
function assistantStepsFor(workspace: string, instruction: string): Record<string, unknown>[] {
  const lower = instruction.toLowerCase();
  const versionOf = (id: string) => findRecord(workspace, id)?.version ?? 1;
  if (lower.includes('won') || lower.includes('close the deal')) {
    return [{ type: 'deal.move_stage', object_id: 'seed-deal-02', to_stage: 'won', expected_version: versionOf('seed-deal-02') }];
  }
  if (lower.includes('contact') || lower.includes('person')) {
    return [
      {
        type: 'object.create',
        type_key: 'contact',
        data: { name: 'Alex Example', email: 'alex.example@example.test', lifecycle_stage: 'new', source: 'assistant' },
      },
    ];
  }
  if (lower.includes('link') || lower.includes('connect')) {
    return [
      {
        type: 'relation.create',
        relation_type_key: 'campaign_segment',
        source_id: 'seed-campaign-02',
        target_id: 'seed-segment-qualified',
      },
    ];
  }
  if (lower.includes('amount') || lower.includes('budget')) {
    return [
      {
        type: 'object.update',
        object_id: 'seed-campaign-01',
        patch: { budget_minor: 750000 },
        expected_version: versionOf('seed-campaign-01'),
      },
    ];
  }
  return [
    {
      type: 'object.update',
      object_id: 'seed-deal-09',
      patch: { expected_close: '2027-01-31' },
      expected_version: versionOf('seed-deal-09'),
    },
  ];
}

function assistantTitleFor(instruction: string): string {
  const trimmed = instruction.trim();
  return trimmed.length <= 100 ? `Assistant plan: ${trimmed}` : `Assistant plan: ${trimmed.slice(0, 97)}...`;
}

// ------------------------------------------------------- action log + summary

function planEvents(plan: StoredPlan): { at: string; event: ActionLogEntry['event']; actor: string | null; outcome: string }[] {
  const events: { at: string; event: ActionLogEntry['event']; actor: string | null; outcome: string }[] = [
    { at: plan.created_at, event: 'proposed', actor: plan.principal_id, outcome: 'proposed' },
  ];
  if (plan.decided_at) {
    const event =
      plan.state === 'DONE' || plan.state === 'UNDONE'
        ? 'executed'
        : plan.state === 'FAILED'
          ? 'failed'
          : plan.state === 'REJECTED'
            ? 'rejected'
            : null;
    if (event) {
      events.push({ at: plan.decided_at, event, actor: plan.decided_by, outcome: event });
    }
  }
  if (plan.state === 'UNDONE' && plan.undone_at) {
    events.push({ at: plan.undone_at, event: 'undone', actor: MOCK_CURRENT_PRINCIPAL_ID, outcome: 'undone' });
  }
  return events;
}

function actionEntries(workspace: string): ActionLogEntry[] {
  const entries: ActionLogEntry[] = [];
  for (const plan of plansFor(workspace)) {
    for (const item of planEvents(plan)) {
      const isExecuted = item.event === 'executed';
      const objects = isExecuted
        ? plan.steps
            .map((step) => {
              const result = step.outcome?.result ?? {};
              const id = typeof result.object_id === 'string' ? result.object_id : null;
              return id ? { id, step: step.type } : null;
            })
            .filter((entry): entry is { id: string; step: AgentStepType } => entry !== null)
            .slice(0, 5)
        : [];
      entries.push({
        id: `${plan.id}-${item.event}`,
        at: item.at,
        event: item.event,
        plan_id: plan.id,
        title: plan.title,
        source: plan.source,
        actor_id: item.actor,
        actor_role: null,
        actor_email: null,
        step_count: plan.steps.length,
        objects,
        auto: plan.auto,
      });
    }
  }
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

function summaryFor(workspace: string, days: number): ManagementSummary {
  const now = Date.now();
  const since = new Date(now - days * 24 * 60 * 60 * 1000).toISOString();
  const sinceMs = now - days * 24 * 60 * 60 * 1000;
  const plans = plansFor(workspace);
  const inWindow = (iso: string | null) => iso !== null && Date.parse(iso) >= sinceMs;

  const agent = {
    pending: plans.filter((plan) => plan.state === 'PROPOSED' && !planIsExpired(plan, now)).length,
    proposed: plans.filter((plan) => Date.parse(plan.created_at) >= sinceMs).length,
    executed: plans.filter((plan) => (plan.state === 'DONE' || plan.state === 'UNDONE') && inWindow(plan.decided_at)).length,
    failed: plans.filter((plan) => plan.state === 'FAILED' && inWindow(plan.decided_at)).length,
    rejected: plans.filter((plan) => plan.state === 'REJECTED' && inWindow(plan.decided_at)).length,
    auto_steps: plans
      .filter((plan) => plan.auto && (plan.state === 'DONE' || plan.state === 'UNDONE') && inWindow(plan.decided_at))
      .reduce((total, plan) => total + plan.steps.length, 0),
  };

  const members = mockMembersFor(workspace);
  const people = members.map((member, index) => ({
    principal_id: member.principal_id,
    role: member.role,
    email: member.email ?? null,
    actions: Math.max(0, 40 - index * 9 - (days === 7 ? 18 : days === 90 ? -12 : 0)),
    last_active_at:
      index === members.length - 1
        ? null
        : new Date(now - (index + 1) * 5 * 60 * 60 * 1000).toISOString(),
  }));

  const scale = days / 30;
  const imports = {
    running: 1,
    completed: Math.round(4 * scale),
    failed: days >= 30 ? 1 : 0,
  };
  const records = {
    created: Math.round(23 * scale),
    updated: Math.round(41 * scale),
    archived: Math.round(6 * scale),
  };

  const recent: ManagementSummary['recent'] = [];
  for (const plan of plans) {
    for (const item of planEvents(plan)) {
      if (Date.parse(item.at) < sinceMs) continue;
      recent.push({
        at: item.at,
        actor_id: item.actor,
        capability: item.event === 'proposed' ? 'agent:plan' : 'agent:execute',
        target_type: 'agent_plan',
        outcome: item.outcome,
      });
    }
  }
  recent.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  return {
    since,
    days,
    people,
    agent,
    imports,
    records,
    recent: recent.slice(0, 20),
  };
}

export const agentHandlers: RequestHandler[] = [
  // ------------------------------------------------------------ plans
  http.get(/\/v1\/agent\/plans\/pending-count$/, ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    return ok({ count: openPlanCount(gated.workspace) });
  }),

  http.get(/\/v1\/agent\/plans\/[^/]+$/, ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const plan = findPlan(gated.workspace, new URL(request.url).pathname.split('/').filter(Boolean)[3] ?? '');
    if (!plan) return errorBody('NOT_FOUND', 'Plan not found.', 404);
    return ok(serializePlan(plan));
  }),

  http.get(/\/v1\/agent\/plans$/, ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const url = new URL(request.url);
    const state = url.searchParams.get('state');
    const limitParam = Number(url.searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 50;
    const cursor = Number.parseInt(url.searchParams.get('cursor') ?? '0', 10) || 0;
    let rows = plansFor(gated.workspace)
      .slice()
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (state) {
      if (state === 'open') rows = rows.filter((plan) => plan.state === 'PROPOSED' && !planIsExpired(plan));
      else if (state === 'decided') rows = rows.filter((plan) => plan.state !== 'PROPOSED');
      else if (PLAN_STATES.has(state)) rows = rows.filter((plan) => effectiveState(plan) === state);
    }
    const page = rows.slice(cursor, cursor + limit);
    const next = cursor + limit;
    return okList(page.map(serializePlan), next < rows.length ? String(next) : null);
  }),

  http.post(/\/v1\/agent\/plans$/, async ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const idem = requireIdem(request);
    if (idem) return idem;
    const body = await parseBody(request);
    const result = await createPlanFromBody(gated.workspace, body, 'api');
    if ('error' in result) return errorBody('VALIDATION_ERROR', result.error, result.status);
    return ok(serializePlan(result.plan));
  }),

  http.post(/\/v1\/agent\/plans\/[^/]+\/approve$/, async ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const plan = findPlan(gated.workspace, planIdFrom(request));
    if (!plan) return errorBody('NOT_FOUND', 'Plan not found.', 404);
    if (planIsExpired(plan)) return errorBody('CONFLICT', 'This plan expired.', 409);
    if (plan.state !== 'PROPOSED') return errorBody('CONFLICT', 'This plan was already decided.', 409);
    const failure = await executePlan(gated.workspace, plan);
    const now = new Date().toISOString();
    plan.decided_at = now;
    plan.decided_by = MOCK_CURRENT_PRINCIPAL_ID;
    if (failure === null) {
      plan.state = 'DONE';
      plan.execution_error = null;
    } else {
      plan.state = 'FAILED';
      plan.execution_error = failure.slice(0, 200);
    }
    savePlan(plan);
    return ok(serializePlan(plan));
  }),

  http.post(/\/v1\/agent\/plans\/[^/]+\/reject$/, async ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const plan = findPlan(gated.workspace, planIdFrom(request));
    if (!plan) return errorBody('NOT_FOUND', 'Plan not found.', 404);
    if (planIsExpired(plan)) return errorBody('CONFLICT', 'This plan expired.', 409);
    if (plan.state !== 'PROPOSED') return errorBody('CONFLICT', 'This plan was already decided.', 409);
    const body = await parseBody(request);
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 200) : '';
    plan.state = 'REJECTED';
    plan.decided_at = new Date().toISOString();
    plan.decided_by = MOCK_CURRENT_PRINCIPAL_ID;
    plan.reject_reason = reason === '' ? null : reason;
    savePlan(plan);
    return ok(serializePlan(plan));
  }),

  http.post(/\/v1\/agent\/plans\/[^/]+\/undo$/, async ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const plan = findPlan(gated.workspace, planIdFrom(request));
    if (!plan) return errorBody('NOT_FOUND', 'Plan not found.', 404);
    if (plan.state === 'UNDONE') return errorBody('CONFLICT', 'This plan was already undone.', 409);
    if (plan.state !== 'DONE') return errorBody('CONFLICT', 'Only a finished plan can be undone.', 409);
    for (const step of [...plan.steps].reverse()) {
      step.outcome = await undoStep(gated.workspace, step);
    }
    plan.state = 'UNDONE';
    plan.undone_at = new Date().toISOString();
    savePlan(plan);
    return ok(serializePlan(plan));
  }),

  // ------------------------------------------------------------ assistant
  http.post(/\/v1\/assistant\/plan$/, async ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    if (!mockAiEnabled(gated.workspace)) {
      return errorBody('AI_DISABLED', 'AI is turned off for this workspace.', 403);
    }
    const idem = requireIdem(request);
    if (idem) return idem;
    const body = await parseBody(request);
    const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
    if (instruction.length < 3 || instruction.length > 1000) {
      return errorBody('VALIDATION_ERROR', 'instruction must be 3 to 1000 characters.', 422);
    }
    const lower = instruction.toLowerCase();
    if (lower.includes('offline') || lower.includes('not configured')) {
      return errorBody('NOT_CONFIGURED', 'The assistant is not set up for this workspace.', 503);
    }
    if (lower.includes('cannot') || lower.includes('impossible')) {
      return errorBody('VALIDATION_ERROR', 'The assistant could not make a valid plan.', 422);
    }
    plansFor(gated.workspace);
    const storeData = store();
    if (openPlanCount(gated.workspace) >= MAX_OPEN_PLANS) {
      return errorBody('CONFLICT', 'This workspace already has 50 open plans.', 409);
    }
    const plan = newPlan(gated.workspace, {
      title: assistantTitleFor(instruction),
      steps: assistantStepsFor(gated.workspace, instruction),
      source: 'assistant',
      auto: false,
    });
    // Assistant proposals wait for a person even under auto rules.
    plan.auto = false;
    storeData.plans.push(plan);
    saveStoreAll(storeData);
    return ok(serializePlan(plan));
  }),

  // ------------------------------------------------------------ actions
  http.get(/\/v1\/agent\/actions$/, ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const url = new URL(request.url);
    const limitParam = Number(url.searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 100) : 50;
    const cursor = Number.parseInt(url.searchParams.get('cursor') ?? '0', 10) || 0;
    const rows = actionEntries(gated.workspace);
    const page = rows.slice(cursor, cursor + limit);
    const next = cursor + limit;
    return okList(page, next < rows.length ? String(next) : null);
  }),

  // ------------------------------------------------------------ authority
  http.get(/\/v1\/workspace\/agent-authority$/, ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    return ok(authorityFor(store(), gated.workspace));
  }),

  http.put(/\/v1\/workspace\/agent-authority$/, async ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const body = await parseBody(request);
    const authority: AgentAuthority = {};
    for (const [key, value] of Object.entries(body)) {
      if (!(STEP_TYPES as readonly string[]).includes(key)) {
        return errorBody('VALIDATION_ERROR', 'Unknown step type in the rules.', 422);
      }
      const rule = asRecord(value);
      const mode = rule?.mode;
      if (mode !== 'approve' && mode !== 'auto' && mode !== 'never') {
        return errorBody('VALIDATION_ERROR', 'mode must be approve, auto or never.', 422);
      }
      const limit = rule?.daily_limit;
      if (mode === 'auto') {
        const daily = typeof limit === 'number' ? limit : 20;
        if (!Number.isInteger(daily) || daily < 1 || daily > 500) {
          return errorBody('VALIDATION_ERROR', 'daily_limit must be a whole number from 1 to 500.', 422);
        }
        authority[key as AgentStepType] = { mode, daily_limit: daily };
      } else {
        if (limit !== undefined) {
          return errorBody('VALIDATION_ERROR', 'daily_limit is only valid with auto.', 422);
        }
        authority[key as AgentStepType] = { mode };
      }
    }
    const storeData = store();
    storeData.authority[gated.workspace] = authority;
    saveStoreAll(storeData);
    return ok(authority);
  }),

  // ------------------------------------------------------------ overview
  http.get(/\/v1\/management\/summary$/, ({ request }) => {
    const gated = gate(request);
    if ('error' in gated) return gated.error;
    const daysParam = Number(new URL(request.url).searchParams.get('days') ?? '30');
    const days = Number.isInteger(daysParam) ? Math.min(Math.max(daysParam, 1), 90) : 30;
    return ok(summaryFor(gated.workspace, days));
  }),
];
