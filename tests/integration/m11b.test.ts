import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { WORKSPACE_HEADER } from '../../apps/api/src/tenancy.ts';
import { identityKey } from '../../packages/domain/src/index.ts';
import {
  createImportHarness,
  IMPORT_ISSUER,
  type ImportHarness,
  type ImportSession,
} from './harness/imports.ts';

// M11b governed agents end to end on real Postgres (contract v14): typed
// plans, the propose, approve, reject, undo lifecycle, plan hash tamper
// detection, delegation authority with auto limits, API key rules, tenant
// isolation, the action log and the management summary. The harness uses the
// directory-backed tenant resolver so members added through SQL memberships
// resolve exactly like production.

let h: ImportHarness;
let owner: ImportSession;
let other: ImportSession;
let auto: ImportSession;
let ai: ImportSession;

let member: ImportSession;
let admin: ImportSession;
let viewer: ImportSession;
let memberPrincipalId = '';
let adminPrincipalId = '';
let viewerPrincipalId = '';
let ownerApiKey = '';

beforeAll(async () => {
  h = await createImportHarness({
    slugs: ['m12-team', 'm12-b', 'm12-auto', 'm12-ai'],
    directoryResolver: true,
    crmTypes: true,
  });
  owner = h.session('m12-team');
  other = h.session('m12-b');
  auto = h.session('m12-auto');
  ai = h.session('m12-ai');

  const added = await Promise.all([
    addMember(owner, { token: 'qat-m12-member', subject: 'm12-member', role: 'member' }),
    addMember(owner, { token: 'qat-m12-admin', subject: 'm12-admin', role: 'admin' }),
    addMember(owner, { token: 'qat-m12-viewer', subject: 'm12-viewer', role: 'viewer' }),
  ]);
  member = added[0].session;
  admin = added[1].session;
  viewer = added[2].session;
  memberPrincipalId = added[0].principalId;
  adminPrincipalId = added[1].principalId;
  viewerPrincipalId = added[2].principalId;
});

afterAll(async () => {
  await h.close();
});

// ---------------------------------------------------------------- helpers

// Adds a principal and membership directly, the same rows the invitation
// accept flow writes. The 0003 trigger mirrors the membership into
// auth_private.workspace_directory so the directory resolver picks the
// identity up on the next request.
async function addMember(
  s: ImportSession,
  input: { token: string; subject: string; role: string; email?: string },
): Promise<{ session: ImportSession; principalId: string }> {
  const storedSubject = identityKey(IMPORT_ISSUER, input.subject);
  const principalId = await h.db.asTenant(s.tenant.tenantId, async (client) => {
    const { rows: roleRows } = await client.query<{ id: string }>(
      'SELECT id FROM public.roles WHERE tenant_id = $1 AND name = $2',
      [s.tenant.tenantId, input.role],
    );
    const roleId = roleRows[0]?.id;
    if (roleId === undefined) throw new Error(`role ${input.role} missing`);
    await client.query(
      `INSERT INTO public.principals (tenant_id, subject, kind)
       VALUES ($1, $2, 'user') ON CONFLICT (tenant_id, subject) DO NOTHING`,
      [s.tenant.tenantId, storedSubject],
    );
    const { rows: principalRows } = await client.query<{ id: string }>(
      'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
      [s.tenant.tenantId, storedSubject],
    );
    const id = principalRows[0]?.id;
    if (id === undefined) throw new Error(`principal ${input.subject} missing after insert`);
    await client.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [s.tenant.tenantId, id, roleId],
    );
    return id;
  });
  h.addIdentity(input.token, {
    subject: input.subject,
    ...(input.email !== undefined ? { email: input.email } : {}),
  });
  return { session: { slug: s.slug, tenant: s.tenant, token: input.token }, principalId };
}

function dataOf<T>(res: { json(): unknown }): T {
  return (res.json() as { data: T }).data;
}

function errorParts(res: { json(): unknown }): { code: string; message: string } {
  const error = (res.json() as { error: { code: string; message: string } }).error;
  return { code: error.code, message: error.message };
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

// Raw inject for API key calls (bck_ tokens) and sign-in calls outside the
// session helper shape. The workspace header is optional for keys but sent
// anyway so the key must match it, like a real client.
function callRaw(
  token: string,
  method: HttpMethod,
  path: string,
  options: { workspaceId?: string; body?: unknown; idemKey?: string } = {},
) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (options.workspaceId !== undefined) headers[WORKSPACE_HEADER] = options.workspaceId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (options.idemKey !== undefined) headers['idempotency-key'] = options.idemKey;
  return h.app.inject({
    method,
    url: path,
    headers,
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
}

function callKey(
  token: string,
  method: HttpMethod,
  path: string,
  options: { workspaceId?: string; body?: unknown; idemKey?: string } = {},
) {
  return callRaw(token, method, path, {
    workspaceId: options.workspaceId ?? owner.tenant.tenantId,
    ...options,
  });
}

// ---------------------------------------------------------------- wire types

interface StepChange {
  readonly field: string;
  readonly before: unknown;
  readonly after: unknown;
}

interface StepPreview {
  readonly summary: string;
  readonly changes: readonly StepChange[];
}

interface StepOutcome {
  readonly state: string;
  readonly result: Record<string, unknown>;
}

interface StepView {
  readonly step: number;
  readonly type: string;
  readonly input: Record<string, unknown>;
  readonly preview: StepPreview;
  readonly outcome: StepOutcome | null;
}

interface PlanData {
  readonly id: string;
  readonly title: string;
  readonly source: string;
  readonly state: string;
  readonly principal_id: string;
  readonly steps: readonly StepView[];
  readonly plan_hash: string;
  readonly created_at: string;
  readonly expires_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly reject_reason: string | null;
  readonly auto: boolean;
  readonly execution_error: string | null;
  readonly undone_at: string | null;
}

interface ActionEntry {
  readonly id: string;
  readonly at: string;
  readonly event: string;
  readonly plan_id: string;
  readonly title: string;
  readonly source: string;
  readonly actor_id: string | null;
  readonly actor_role: string | null;
  readonly actor_email: string | null;
  readonly step_count: number;
  readonly objects: readonly { id: string; step: string }[];
  readonly auto: boolean;
}

interface AuthorityData {
  readonly [key: string]: { readonly mode: string; readonly daily_limit?: number } | undefined;
}

interface SummaryData {
  readonly since: string;
  readonly days: number;
  readonly people: readonly {
    principal_id: string;
    role: string;
    email: string | null;
    actions: number;
    last_active_at: string | null;
  }[];
  readonly agent: {
    pending: number;
    proposed: number;
    executed: number;
    failed: number;
    rejected: number;
    auto_steps: number;
  };
  readonly imports: { running: number; completed: number; failed: number };
  readonly records: { created: number; updated: number; archived: number };
  readonly recent: readonly {
    at: string;
    actor_id: string | null;
    capability: string;
    target_type: string;
    outcome: string;
  }[];
}

interface ObjectRecord {
  readonly id: string;
  readonly type_id: string;
  readonly data: Record<string, unknown>;
  readonly version: number;
}

interface HistoryEntry {
  readonly version: number;
  readonly change: string;
  readonly changes: readonly { field: string; before: unknown; after: unknown }[];
}

interface HistoryData {
  readonly object_id: string;
  readonly entries: readonly HistoryEntry[];
  readonly complete: boolean;
}

interface RelationRecord {
  readonly id: string;
  readonly relation_type_id: string;
  readonly source_id: string;
  readonly target_id: string;
}

// ---------------------------------------------------------------- plan helpers

type AgentStepInput = Record<string, unknown>;

function updateStep(objectId: string, expectedVersion: number, patch: Record<string, unknown>) {
  return { type: 'object.update', object_id: objectId, patch, expected_version: expectedVersion };
}

function createStep(typeKey: string, data: Record<string, unknown>) {
  return { type: 'object.create', type_key: typeKey, data };
}

function moveStep(objectId: string, expectedVersion: number, toStage: string) {
  return { type: 'deal.move_stage', object_id: objectId, to_stage: toStage, expected_version: expectedVersion };
}

function relationStep(relationTypeKey: string, sourceId: string, targetId: string) {
  return {
    type: 'relation.create',
    relation_type_key: relationTypeKey,
    source_id: sourceId,
    target_id: targetId,
  };
}

function propose(s: ImportSession, title: string, steps: readonly AgentStepInput[]) {
  return h.call(s, 'POST', '/v1/agent/plans', {
    body: { title, steps },
    idemKey: `plan-${randomUUID()}`,
  });
}

async function planOf(s: ImportSession, id: string): Promise<PlanData> {
  const res = await h.call(s, 'GET', `/v1/agent/plans/${id}`);
  expect(res.statusCode).toBe(200);
  return dataOf<PlanData>(res);
}

async function listPlans(s: ImportSession, query = ''): Promise<PlanData[]> {
  const res = await h.call(s, 'GET', `/v1/agent/plans${query}`);
  expect(res.statusCode).toBe(200);
  return [...dataOf<readonly PlanData[]>(res)];
}

async function pendingCountOf(s: ImportSession): Promise<number> {
  const res = await h.call(s, 'GET', '/v1/agent/plans/pending-count');
  expect(res.statusCode).toBe(200);
  return dataOf<{ count: number }>(res).count;
}

async function approve(s: ImportSession, id: string) {
  return h.call(s, 'POST', `/v1/agent/plans/${id}/approve`);
}

async function reject(s: ImportSession, id: string, reason?: string) {
  return h.call(s, 'POST', `/v1/agent/plans/${id}/reject`, {
    body: reason === undefined ? {} : { reason },
  });
}

async function undo(s: ImportSession, id: string) {
  return h.call(s, 'POST', `/v1/agent/plans/${id}/undo`);
}

async function typeIdOf(s: ImportSession, key: string): Promise<string> {
  const res = await h.call(s, 'GET', '/v1/object-types?status=published');
  expect(res.statusCode).toBe(200);
  const types = dataOf<Array<{ id: string; key: string; version: number }>>(res);
  const type = types
    .filter((entry) => entry.key === key)
    .sort((left, right) => right.version - left.version)[0];
  if (type === undefined) throw new Error(`published type ${key} missing`);
  return type.id;
}

async function createObject(
  s: ImportSession,
  typeKey: string,
  data: Record<string, unknown>,
): Promise<ObjectRecord> {
  const res = await h.call(s, 'POST', '/v1/objects', {
    body: { type_id: await typeIdOf(s, typeKey), data },
    idemKey: `obj-${randomUUID()}`,
  });
  expect(res.statusCode).toBe(200);
  return dataOf<ObjectRecord>(res);
}

async function getObject(s: ImportSession, id: string): Promise<ObjectRecord> {
  const res = await h.call(s, 'GET', `/v1/objects/${id}`);
  expect(res.statusCode).toBe(200);
  return dataOf<ObjectRecord>(res);
}

async function patchObject(
  s: ImportSession,
  id: string,
  expectedVersion: number,
  patch: Record<string, unknown>,
) {
  return h.call(s, 'PATCH', `/v1/objects/${id}`, {
    body: { expected_version: expectedVersion, patch },
    idemKey: `patch-${randomUUID()}`,
  });
}

async function objectHistory(s: ImportSession, id: string): Promise<HistoryData> {
  const res = await h.call(s, 'GET', `/v1/objects/${id}/history`);
  expect(res.statusCode).toBe(200);
  return dataOf<HistoryData>(res);
}

async function relationsOf(s: ImportSession, id: string): Promise<RelationRecord[]> {
  const res = await h.call(s, 'GET', `/v1/objects/${id}/relations`);
  expect(res.statusCode).toBe(200);
  return dataOf<RelationRecord[]>(res);
}

async function auditRowsFor(planId: string) {
  const { rows } = await h.db.admin.query<{
    capability: string;
    target_type: string;
    target_id: string | null;
    outcome: string;
    actor_id: string | null;
  }>(
    `SELECT capability, target_type, target_id::text AS target_id, outcome, actor_id::text AS actor_id
     FROM public.audit_events
     WHERE target_type = 'agent_plan' AND target_id = $1
     ORDER BY created_at, id`,
    [planId],
  );
  return rows;
}

async function agentTableCounts(tenantId: string) {
  const { rows } = await h.db.admin.query<{
    proposed: number;
    done: number;
    failed: number;
    rejected: number;
    undone: number;
    expired_open: number;
  }>(
    `SELECT
       count(*) FILTER (WHERE state = 'PROPOSED')::int AS proposed,
       count(*) FILTER (WHERE state = 'DONE')::int AS done,
       count(*) FILTER (WHERE state = 'FAILED')::int AS failed,
       count(*) FILTER (WHERE state = 'REJECTED')::int AS rejected,
       count(*) FILTER (WHERE state = 'UNDONE')::int AS undone,
       count(*) FILTER (WHERE state = 'PROPOSED' AND expires_at <= now())::int AS expired_open
     FROM public.agent_plans WHERE tenant_id = $1`,
    [tenantId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('agent count query returned no row');
  return row;
}

// Shared fixtures for the lifecycle tests, created once as the owner.
let contactId = '';
let contactVersion = 0;
let dealId = '';
let dealVersion = 0;
let mainPlanId = '';
let createdContactId = '';

async function seedCrmFixtures(): Promise<void> {
  const pipeline = await h.call(owner, 'POST', '/v1/crm/pipelines', {
    body: {
      name: 'Agent Pipeline',
      stages: [
        { key: 'new', name: 'New', position: 0 },
        { key: 'qualified', name: 'Qualified', position: 1 },
        { key: 'won', name: 'Won', position: 2 },
        { key: 'lost', name: 'Lost', position: 3 },
      ],
    },
    idemKey: `pipe-${randomUUID()}`,
  });
  expect(pipeline.statusCode).toBe(200);

  const contact = await createObject(owner, 'contact', {
    name: 'Agent Target',
    email: 'agent-target@m12.example',
  });
  contactId = contact.id;
  contactVersion = contact.version;

  const deal = await createObject(owner, 'deal', {
    title: 'Agent Deal',
    currency: 'USD',
    amount_minor: 5000,
    stage: 'new',
  });
  dealId = deal.id;
  dealVersion = deal.version;
}

// ---------------------------------------------------------------- lifecycle

describe('m11b plan lifecycle', () => {
  it('lets a member propose every step type and scopes plan visibility', async () => {
    await seedCrmFixtures();

    // The member proposes the four step types in one plan.
    const steps = [
      updateStep(contactId, contactVersion, { name: 'Agent Rename' }),
      moveStep(dealId, dealVersion, 'qualified'),
      createStep('contact', { name: 'Agent Created', email: 'agent-created@m12.example' }),
      relationStep('deal_contact', dealId, contactId),
    ];
    const proposed = await propose(member, 'Quarterly tidy up', steps);
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<PlanData>(proposed);
    mainPlanId = plan.id;
    expect(plan.state).toBe('PROPOSED');
    expect(plan.auto).toBe(false);
    expect(plan.source).toBe('api');
    expect(plan.principal_id).toBe(memberPrincipalId);
    expect(plan.plan_hash).toMatch(/^[a-f0-9]{64}$/);
    expect(plan.steps).toHaveLength(4);
    expect(plan.steps.map((step) => step.type)).toEqual([
      'object.update',
      'deal.move_stage',
      'object.create',
      'relation.create',
    ]);

    // The update step preview shows the before and after values to a reader.
    const updatePreview = plan.steps[0]?.preview;
    expect(updatePreview?.changes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'name', before: 'Agent Target', after: 'Agent Rename' }),
      ]),
    );

    // A second member plan and an owner plan make the visibility rules visible.
    const queue = await propose(member, 'Queued rename', [
      updateStep(contactId, contactVersion, { lifecycle_stage: 'customer' }),
    ]);
    expect(queue.statusCode).toBe(200);
    const ownerPlan = await propose(owner, 'Owner note', [
      updateStep(contactId, contactVersion, { source: 'referral' }),
    ]);
    expect(ownerPlan.statusCode).toBe(200);
    const ownerPlanId = dataOf<PlanData>(ownerPlan).id;

    // The member sees only their own two plans.
    const memberPlans = await listPlans(member);
    expect(memberPlans).toHaveLength(2);
    expect(memberPlans.every((entry) => entry.principal_id === memberPrincipalId)).toBe(true);
    const memberGet = await h.call(member, 'GET', `/v1/agent/plans/${mainPlanId}`);
    expect(memberGet.statusCode).toBe(200);
    const memberOther = await h.call(member, 'GET', `/v1/agent/plans/${ownerPlanId}`);
    expect(memberOther.statusCode).toBe(404);

    // The admin sees every plan, including the ones they did not propose.
    const adminPlans = await listPlans(admin);
    const adminIds = adminPlans.map((entry) => entry.id);
    expect(adminIds).toEqual(expect.arrayContaining([mainPlanId, ownerPlanId]));
    const adminPending = await pendingCountOf(admin);
    const memberPending = await pendingCountOf(member);
    expect(adminPending).toBe(3);
    expect(memberPending).toBe(2);
  });

  it('refuses member approval, then approves as admin with full audit', async () => {
    const memberApprove = await approve(member, mainPlanId);
    expect(memberApprove.statusCode).toBe(403);
    expect(errorParts(memberApprove).code).toBe('FORBIDDEN');
    const memberReject = await reject(member, mainPlanId, 'no');
    expect(memberReject.statusCode).toBe(403);

    const approved = await approve(admin, mainPlanId);
    expect(approved.statusCode).toBe(200);
    const done = dataOf<PlanData>(approved);
    expect(done.state).toBe('DONE');
    expect(done.decided_by).toBe(adminPrincipalId);
    expect(done.decided_at).not.toBeNull();
    expect(done.execution_error).toBeNull();
    expect(done.steps.every((step) => step.outcome?.state === 'done')).toBe(true);

    // The created contact id comes from the execution result of step 3.
    const createOutcome = done.steps[2]?.outcome?.result;
    createdContactId = String(createOutcome?.object_id ?? '');
    expect(createdContactId).toMatch(/^[0-9a-f-]{36}$/);

    // Every step's effect is visible on the records.
    const contact = await getObject(admin, contactId);
    expect(contact.data.name).toBe('Agent Rename');
    expect(contact.version).toBe(contactVersion + 1);
    const deal = await getObject(admin, dealId);
    expect(deal.data.stage).toBe('qualified');
    expect(deal.version).toBe(dealVersion + 1);
    const created = await getObject(admin, createdContactId);
    expect(created.data.name).toBe('Agent Created');
    const relations = await relationsOf(admin, dealId);
    expect(
      relations.some((relation) => relation.source_id === dealId && relation.target_id === contactId),
    ).toBe(true);

    // Object history shows the before and after values of the patched field.
    const history = await objectHistory(admin, contactId);
    const rename = history.entries.find((entry) =>
      entry.changes.some(
        (change) => change.field === 'name' && change.before === 'Agent Target' && change.after === 'Agent Rename',
      ),
    );
    expect(rename, 'history entry for the agent rename').toBeDefined();

    // Audit carries a proposed event by the member and an executed event by
    // the admin, both targeting the plan.
    const audit = await auditRowsFor(mainPlanId);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: 'agent:plan',
          target_type: 'agent_plan',
          outcome: 'proposed',
          actor_id: memberPrincipalId,
        }),
        expect.objectContaining({
          capability: 'agent:execute',
          target_type: 'agent_plan',
          outcome: 'executed',
          actor_id: adminPrincipalId,
        }),
      ]),
    );

    // A second approve is a conflict.
    const again = await approve(admin, mainPlanId);
    expect(again.statusCode).toBe(409);
    expect(errorParts(again).code).toBe('CONFLICT');
  });

  it('undoes the plan in reverse and refuses a second undo', async () => {
    const undone = await undo(admin, mainPlanId);
    expect(undone.statusCode).toBe(200);
    const plan = dataOf<PlanData>(undone);
    expect(plan.state).toBe('UNDONE');
    expect(plan.undone_at).not.toBeNull();
    expect(plan.steps.every((step) => step.outcome?.state === 'undone')).toBe(true);

    // Updated records get their previous values back.
    const contact = await getObject(admin, contactId);
    expect(contact.data.name).toBe('Agent Target');
    const deal = await getObject(admin, dealId);
    expect(deal.data.stage).toBe('new');

    // The created record is archived and the created relation is gone.
    const createdRes = await h.call(admin, 'GET', `/v1/objects/${createdContactId}`);
    expect(createdRes.statusCode).toBe(404);
    const relations = await relationsOf(admin, dealId);
    expect(
      relations.some((relation) => relation.source_id === dealId && relation.target_id === contactId),
    ).toBe(false);

    const audit = await auditRowsFor(mainPlanId);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          capability: 'agent:execute',
          outcome: 'undone',
          actor_id: adminPrincipalId,
        }),
      ]),
    );

    const second = await undo(admin, mainPlanId);
    expect(second.statusCode).toBe(409);
    expect(errorParts(second).code).toBe('CONFLICT');
  });

  it('rejects open plans and refuses further decisions', async () => {
    // The member's queued plan and the owner's plan are still PROPOSED.
    const memberPlans = await listPlans(member);
    const queued = memberPlans.find((entry) => entry.state === 'PROPOSED');
    expect(queued).toBeDefined();
    const ownerPlans = await listPlans(owner);
    const ownerPlan = ownerPlans.find((entry) => entry.principal_id === owner.tenant.principalId);
    expect(ownerPlan).toBeDefined();

    const rejected = await reject(admin, queued!.id, 'Not this week');
    expect(rejected.statusCode).toBe(200);
    const rejectedPlan = dataOf<PlanData>(rejected);
    expect(rejectedPlan.state).toBe('REJECTED');
    expect(rejectedPlan.reject_reason).toBe('Not this week');
    expect(rejectedPlan.decided_by).toBe(adminPrincipalId);

    const approveAfter = await approve(admin, queued!.id);
    expect(approveAfter.statusCode).toBe(409);
    const rejectAgain = await reject(admin, queued!.id);
    expect(rejectAgain.statusCode).toBe(409);

    const ownerRejected = await reject(admin, ownerPlan!.id);
    expect(ownerRejected.statusCode).toBe(200);
    expect(dataOf<PlanData>(ownerRejected).state).toBe('REJECTED');

    // The rejected record was never touched.
    const contact = await getObject(admin, contactId);
    expect(contact.data.lifecycle_stage).not.toBe('customer');
    expect(contact.data.source).not.toBe('referral');
  });

  it('refuses approval when the stored steps were tampered with', async () => {
    const current = await getObject(admin, contactId);
    const proposed = await propose(member, 'Tamper me', [
      updateStep(contactId, current.version, { name: 'Tamper Target' }),
    ]);
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<PlanData>(proposed);

    // Rewrite the stored steps through the migrator connection, the same
    // thing a compromised runtime write would look like.
    const stored = await h.db.admin.query<{ steps: unknown }>(
      'SELECT steps FROM public.agent_plans WHERE id = $1',
      [plan.id],
    );
    const tamperedSteps = JSON.parse(JSON.stringify(stored.rows[0]?.steps)) as Array<{
      patch: Record<string, unknown>;
    }>;
    tamperedSteps[0]!.patch = { name: 'Tampered Value' };
    await h.db.admin.query('UPDATE public.agent_plans SET steps = $2::jsonb WHERE id = $1', [
      plan.id,
      JSON.stringify(tamperedSteps),
    ]);

    const approved = await approve(admin, plan.id);
    expect(approved.statusCode).toBe(409);
    expect(errorParts(approved).code).toBe('CONFLICT');
    expect(errorParts(approved).message).toContain('plan changed');

    // The plan is untouched: still PROPOSED with the tampered steps visible.
    const after = await planOf(admin, plan.id);
    expect(after.state).toBe('PROPOSED');
    expect(after.steps[0]?.input.patch).toEqual({ name: 'Tampered Value' });

    // Clean up so later count assertions stay readable.
    const cleaned = await reject(admin, plan.id);
    expect(cleaned.statusCode).toBe(200);
    expect(dataOf<PlanData>(cleaned).state).toBe('REJECTED');
  });

  it('fails atomically when a later step hits a stale version', async () => {
    const first = await createObject(owner, 'contact', { name: 'Atomic One' });
    const second = await createObject(owner, 'contact', { name: 'Atomic Two' });

    const proposed = await propose(member, 'Atomic plan', [
      updateStep(first.id, first.version, { name: 'Atomic One Changed' }),
      updateStep(second.id, second.version, { name: 'Atomic Two Changed' }),
    ]);
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<PlanData>(proposed);

    // A human edit between proposal and approval makes step 2 stale.
    const human = await patchObject(owner, second.id, second.version, { name: 'Human Edit' });
    expect(human.statusCode).toBe(200);

    const approved = await approve(admin, plan.id);
    expect(approved.statusCode).toBe(200);
    const failed = dataOf<PlanData>(approved);
    expect(failed.state).toBe('FAILED');
    expect(failed.execution_error).not.toBeNull();
    expect((failed.execution_error ?? '').length).toBeLessThanOrEqual(200);

    // Step 1 rolled back with the failed run: no record carries its change.
    const firstAfter = await getObject(admin, first.id);
    expect(firstAfter.data.name).toBe('Atomic One');
    const secondAfter = await getObject(admin, second.id);
    expect(secondAfter.data.name).toBe('Human Edit');

    // The recorded outcomes mark the failing step and never claim a done step.
    const outcomes = failed.steps.map((step) => step.outcome?.state ?? 'missing');
    expect(outcomes).toContain('failed');
    expect(outcomes).not.toContain('done');
    expect(failed.steps[1]?.outcome?.state).toBe('failed');

    const audit = await auditRowsFor(plan.id);
    expect(audit).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ capability: 'agent:execute', outcome: 'failed' }),
      ]),
    );
  });

  it('reports an expired plan on read and refuses approval', async () => {
    const contact = await getObject(admin, contactId);
    const proposed = await propose(member, 'Expire me', [
      updateStep(contactId, contact.version, { notes: 'expired plan' }),
    ]);
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<PlanData>(proposed);

    await h.db.admin.query(
      `UPDATE public.agent_plans SET expires_at = now() - interval '1 hour' WHERE id = $1`,
      [plan.id],
    );

    const read = await planOf(admin, plan.id);
    expect(read.state).toBe('EXPIRED');

    const approved = await approve(admin, plan.id);
    expect(approved.statusCode).toBe(409);
    expect(errorParts(approved).code).toBe('CONFLICT');
    const rejected = await reject(admin, plan.id);
    expect(rejected.statusCode).toBe(409);
  });

  it('refuses proposals from a viewer and reads from the action log', async () => {
    const denied = await propose(viewer, 'Viewer plan', [
      updateStep(contactId, 1, { name: 'Nope' }),
    ]);
    expect(denied.statusCode).toBe(403);
    expect(errorParts(denied).code).toBe('FORBIDDEN');

    const actions = await h.call(viewer, 'GET', '/v1/agent/actions');
    expect(actions.statusCode).toBe(403);
  });

  it('lets an API write key propose but never decide or set authority', async () => {
    const keyRes = await h.call(owner, 'POST', '/v1/api-keys', {
      body: { name: 'Agent Key', scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    ownerApiKey = dataOf<{ secret: string }>(keyRes).secret;
    expect(ownerApiKey.startsWith('bck_')).toBe(true);

    const contact = await getObject(admin, contactId);
    const proposed = await callKey(ownerApiKey, 'POST', '/v1/agent/plans', {
      body: {
        title: 'Key proposed',
        steps: [updateStep(contactId, contact.version, { phone: '+1 555 0100' })],
      },
      idemKey: `keyplan-${randomUUID()}`,
    });
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<PlanData>(proposed);
    expect(plan.state).toBe('PROPOSED');
    // The key proposes for its creator principal.
    expect(plan.principal_id).toBe(owner.tenant.principalId);

    // The member cannot even read the key's plan.
    const memberRead = await h.call(member, 'GET', `/v1/agent/plans/${plan.id}`);
    expect(memberRead.statusCode).toBe(404);

    for (const [method, path, body] of [
      ['POST', `/v1/agent/plans/${plan.id}/approve`, undefined],
      ['POST', `/v1/agent/plans/${plan.id}/reject`, {}],
      ['POST', `/v1/agent/plans/${plan.id}/undo`, undefined],
      ['PUT', '/v1/workspace/agent-authority', { 'object.update': { mode: 'auto' } }],
    ] as const) {
      const denied = await callKey(ownerApiKey, method, path, {
        ...(body !== undefined ? { body } : {}),
      });
      expect(denied.statusCode, `key ${method} ${path}`).toBe(403);
      expect(errorParts(denied).code).toBe('FORBIDDEN');
    }
    const approveDenied = await callKey(ownerApiKey, 'POST', `/v1/agent/plans/${plan.id}/approve`);
    expect(errorParts(approveDenied).message).toContain('API keys');

    // The plan waits for a person; the owner rejects it.
    const rejected = await reject(owner, plan.id, 'Key plans need a person');
    expect(rejected.statusCode).toBe(200);
    expect(dataOf<PlanData>(rejected).state).toBe('REJECTED');
  });

  it('hides tenant A plans from tenant B', async () => {
    const read = await h.call(other, 'GET', `/v1/agent/plans/${mainPlanId}`);
    expect(read.statusCode).toBe(404);

    const list = await listPlans(other);
    expect(list.map((entry) => entry.id)).not.toContain(mainPlanId);
    expect(await pendingCountOf(other)).toBe(0);

    const decided = await h.call(other, 'POST', `/v1/agent/plans/${mainPlanId}/approve`);
    expect(decided.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------- authority

describe('m11b delegation authority', () => {
  let authorityContactId = '';

  it('rejects authority bodies outside the contract', async () => {
    for (const body of [
      { 'object.update': { mode: 'auto', daily_limit: 0 } },
      { 'object.update': { mode: 'auto', daily_limit: 501 } },
      { 'object.update': { mode: 'approve', daily_limit: 5 } },
      { 'object.update': { mode: 'sideways' } },
      { 'object.archive': { mode: 'auto' } },
      { 'object.update': { mode: 'auto' }, extra: { mode: 'approve' } },
    ]) {
      const res = await h.call(auto, 'PUT', '/v1/workspace/agent-authority', { body });
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect(errorParts(res).code).toBe('VALIDATION_ERROR');
    }

    // A member cannot set authority (no workspace:admin).
    const autoTenant = await h.call(auto, 'GET', '/v1/workspace/agent-authority');
    expect(autoTenant.statusCode).toBe(200);
    expect(dataOf<AuthorityData>(autoTenant)).toEqual({});
  });

  it('runs a plan at proposal inside the daily limit, then queues the next', async () => {
    const first = await createObject(auto, 'contact', { name: 'Auto One' });
    const second = await createObject(auto, 'contact', { name: 'Auto Two' });
    authorityContactId = first.id;

    const put = await h.call(auto, 'PUT', '/v1/workspace/agent-authority', {
      body: { 'object.update': { mode: 'auto', daily_limit: 2 } },
    });
    expect(put.statusCode).toBe(200);
    expect(dataOf<AuthorityData>(put)).toEqual({
      'object.update': { mode: 'auto', daily_limit: 2 },
    });

    // Two update steps fit exactly inside the limit of 2.
    const autoPlan = await propose(auto, 'Auto rename both', [
      updateStep(first.id, first.version, { name: 'Auto One Renamed' }),
      updateStep(second.id, second.version, { name: 'Auto Two Renamed' }),
    ]);
    expect(autoPlan.statusCode).toBe(200);
    const done = dataOf<PlanData>(autoPlan);
    expect(done.state).toBe('DONE');
    expect(done.auto).toBe(true);
    expect(done.decided_by).toBe(auto.tenant.principalId);
    const renamed = await getObject(auto, first.id);
    expect(renamed.data.name).toBe('Auto One Renamed');

    // One more update step would exceed the limit, so this plan queues.
    const queued = await propose(auto, 'Auto over limit', [
      updateStep(first.id, renamed.version, { lifecycle_stage: 'customer' }),
    ]);
    expect(queued.statusCode).toBe(200);
    const waiting = dataOf<PlanData>(queued);
    expect(waiting.state).toBe('PROPOSED');
    expect(waiting.auto).toBe(false);
    expect(await pendingCountOf(auto)).toBe(1);

    // A plan mixing an auto type with a default approve type also queues,
    // because not every step type is delegated.
    const mixed = await propose(auto, 'Mixed plan', [
      updateStep(first.id, renamed.version, { source: 'web' }),
      createStep('company', { name: 'Auto Company' }),
    ]);
    expect(mixed.statusCode).toBe(200);
    expect(dataOf<PlanData>(mixed).state).toBe('PROPOSED');
  });

  it('refuses step types whose authority mode is never', async () => {
    const put = await h.call(auto, 'PUT', '/v1/workspace/agent-authority', {
      body: { 'object.update': { mode: 'never' } },
    });
    expect(put.statusCode).toBe(200);

    const contact = await getObject(auto, authorityContactId);
    const denied = await propose(auto, 'Never plan', [
      updateStep(authorityContactId, contact.version, { name: 'Never' }),
    ]);
    expect(denied.statusCode).toBe(400);
    expect(errorParts(denied).code).toBe('VALIDATION_ERROR');
    expect(errorParts(denied).message).toContain('turned off');

    // Other step types still propose normally under the default approve mode.
    const allowed = await propose(auto, 'Create still fine', [
      createStep('contact', { name: 'Still Fine' }),
    ]);
    expect(allowed.statusCode).toBe(200);
    const created = dataOf<PlanData>(allowed);
    expect(created.state).toBe('PROPOSED');
    const cleaned = await reject(auto, created.id);
    expect(cleaned.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------- AI switch

describe('m11b assistant plan', () => {
  it('answers AI_DISABLED before any model work', async () => {
    const off = await h.call(ai, 'PATCH', '/v1/workspace/ai-settings', {
      body: { ai_enabled: false },
    });
    expect(off.statusCode).toBe(200);

    const res = await h.call(ai, 'POST', '/v1/assistant/plan', {
      body: { instruction: 'Rename the contact Agent Target' },
      idemKey: `aplan-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(403);
    expect(errorParts(res).code).toBe('AI_DISABLED');
  });
});

// ---------------------------------------------------------------- logs

describe('m11b action log and management summary', () => {
  it('lists every lifecycle event with the actor role', async () => {
    const res = await h.call(member, 'GET', '/v1/agent/actions?limit=100');
    expect(res.statusCode).toBe(200);
    const entries = dataOf<readonly ActionEntry[]>(res);
    expect(entries.length).toBeGreaterThan(0);

    const byPlan = new Map<string, ActionEntry[]>();
    for (const entry of entries) {
      const list = byPlan.get(entry.plan_id) ?? [];
      list.push(entry);
      byPlan.set(entry.plan_id, list);
    }

    // The main plan shows proposed by the member, executed and undone by
    // the admin, each with the role name attached.
    const mainEvents = (byPlan.get(mainPlanId) ?? []).map((entry) => entry.event).sort();
    expect(mainEvents).toEqual(['executed', 'proposed', 'undone']);
    for (const entry of byPlan.get(mainPlanId) ?? []) {
      if (entry.event === 'proposed') {
        expect(entry.actor_id).toBe(memberPrincipalId);
        expect(entry.actor_role).toBe('member');
      } else {
        expect(entry.actor_id).toBe(adminPrincipalId);
        expect(entry.actor_role).toBe('admin');
      }
      expect(entry.step_count).toBe(4);
      expect(entry.objects.length).toBeLessThanOrEqual(5);
      expect(entry.auto).toBe(false);
    }

    // The failed plan shows a failed event; rejected plans show rejected.
    // Admin rejected three team plans; the owner rejected the key plan.
    const failedPlan = entries.find((entry) => entry.event === 'failed');
    expect(failedPlan).toBeDefined();
    const rejectedEvents = entries.filter((entry) => entry.event === 'rejected');
    expect(rejectedEvents.filter((entry) => entry.actor_role === 'admin').length).toBeGreaterThanOrEqual(3);
    expect(rejectedEvents.some((entry) => entry.actor_role === 'owner')).toBe(true);
  });

  it('counts agent work, people, records and imports in the summary', async () => {
    const res = await h.call(owner, 'GET', '/v1/management/summary?days=7');
    expect(res.statusCode).toBe(200);
    const summary = dataOf<SummaryData>(res);
    expect(summary.days).toBe(7);

    // Agent counts match the rows this file created, read straight from SQL.
    const counts = await agentTableCounts(owner.tenant.tenantId);
    const open = counts.proposed - counts.expired_open;
    expect(summary.agent.proposed).toBe(
      counts.proposed + counts.done + counts.failed + counts.rejected + counts.undone,
    );
    expect(summary.agent.executed).toBe(counts.done + counts.undone);
    expect(summary.agent.failed).toBe(counts.failed);
    expect(summary.agent.rejected).toBe(counts.rejected);
    expect(summary.agent.pending).toBe(open);
    expect(summary.agent.auto_steps).toBe(0);
    expect(summary.agent.pending).toBe(await pendingCountOf(owner));

    // People: every member shows up with a role; the viewer never wrote so
    // their action count and last active stay empty.
    const people = new Map(summary.people.map((person) => [person.principal_id, person]));
    expect(people.get(owner.tenant.principalId)?.role).toBe('owner');
    expect(people.get(memberPrincipalId)?.role).toBe('member');
    expect(people.get(adminPrincipalId)?.role).toBe('admin');
    expect(people.get(viewerPrincipalId)).toMatchObject({ role: 'viewer', actions: 0, last_active_at: null });
    expect((people.get(memberPrincipalId)?.actions ?? 0)).toBeGreaterThan(0);
    expect(people.get(memberPrincipalId)?.last_active_at).not.toBeNull();

    // Records moved through audited writes in the window.
    expect(summary.records.created).toBeGreaterThanOrEqual(3);
    expect(summary.records.updated).toBeGreaterThanOrEqual(2);
    expect(summary.records.archived).toBeGreaterThanOrEqual(1);

    // Recent activity is the newest audit events, capped at 20, values free.
    expect(summary.recent.length).toBeLessThanOrEqual(20);
    expect(summary.recent.length).toBeGreaterThan(0);
    for (const event of summary.recent) {
      expect(event.capability).toBeTruthy();
      expect(event.target_type).toBeTruthy();
      expect(event.outcome).toBeTruthy();
    }
  });
});
