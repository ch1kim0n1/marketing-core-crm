import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { identityKey } from '../../packages/domain/src/index.ts';
import { STARTER_PLAYBOOKS } from '../../packages/domain/src/playbooks.ts';
import { loadFixture } from './harness/fixtures.ts';
import {
  createImportHarness,
  drainWorker,
  fixtureFile,
  IMPORT_ISSUER,
  importJobRow,
  objectCountOfType,
  objectsOfType,
  postMapping,
  postValidate,
  startImport,
  statusOf,
  type ImportHarness,
  type ImportSession,
  type ObjectRecordData,
  type UploadFile,
} from './harness/imports.ts';
import { field, ir } from './imports/irs.ts';

// M11d one-click setup and playbooks end to end on real Postgres (contract
// v16): the server-side orchestrator driven by runSetupTick with no timers,
// the auto-approval rules and their plain-language reasons, undo, playbooks,
// the playbook.start agent step and tenant isolation. The orchestrator module
// lands with api14; it is imported lazily so this file still compiles and
// every other check runs before it exists.

let h: ImportHarness;
let owner: ImportSession;
let other: ImportSession;
let member: ImportSession;
let viewer: ImportSession;
let noimport: ImportSession;
let noapprove: ImportSession;
let tempimport: ImportSession;
let memOwner: ImportSession;
let memMember: ImportSession;
let pbOwner: ImportSession;
let pbMember: ImportSession;
let pbMemberPrincipalId = '';
let pbAdmin: ImportSession;
let pbPlanOnly: ImportSession;

beforeAll(async () => {
  h = await createImportHarness({
    slugs: ['m11d-main', 'm11d-b', 'm11d-mem', 'm11d-pb'],
    directoryResolver: true,
  });
  owner = h.session('m11d-main');
  other = h.session('m11d-b');
  memOwner = h.session('m11d-mem');
  pbOwner = h.session('m11d-pb');

  await ensureRole(owner, 'noimport', ['object:read', 'object:update']);
  await ensureRole(owner, 'noapprove', [
    'object:read',
    'object:update',
    'import:create',
    'import:execute',
  ]);
  await ensureRole(owner, 'tempimport', [
    'object:read',
    'object:update',
    'import:create',
    'import:approve',
    'import:execute',
  ]);
  await ensureRole(pbOwner, 'planonly', ['object:read', 'agent:plan']);

  // Sequential on purpose: asTenant shares one runtime client, so parallel
  // membership inserts would interleave BEGIN and set_config on it.
  const added = [
    await addMember(owner, { token: 'qat-m11d-member', subject: 'm11d-member', role: 'member' }),
    await addMember(owner, { token: 'qat-m11d-viewer', subject: 'm11d-viewer', role: 'viewer' }),
    await addMember(owner, { token: 'qat-m11d-noimport', subject: 'm11d-noimport', role: 'noimport' }),
    await addMember(owner, { token: 'qat-m11d-noapprove', subject: 'm11d-noapprove', role: 'noapprove' }),
    await addMember(owner, { token: 'qat-m11d-temp', subject: 'm11d-temp', role: 'tempimport' }),
    await addMember(memOwner, { token: 'qat-m11d-mem-member', subject: 'm11d-mem-member', role: 'member' }),
    await addMember(pbOwner, { token: 'qat-m11d-pb-member', subject: 'm11d-pb-member', role: 'member' }),
    await addMember(pbOwner, { token: 'qat-m11d-pb-admin', subject: 'm11d-pb-admin', role: 'admin' }),
    await addMember(pbOwner, { token: 'qat-m11d-pb-plan', subject: 'm11d-pb-plan', role: 'planonly' }),
  ];
  const at = <T>(list: readonly T[], index: number): T => {
    const value = list[index];
    if (value === undefined) throw new Error(`member setup entry ${index} missing`);
    return value;
  };
  member = at(added, 0).session;
  viewer = at(added, 1).session;
  noimport = at(added, 2).session;
  noapprove = at(added, 3).session;
  tempimport = at(added, 4).session;
  memMember = at(added, 5).session;
  pbMember = at(added, 6).session;
  pbMemberPrincipalId = at(added, 6).principalId;
  pbAdmin = at(added, 7).session;
  pbPlanOnly = at(added, 8).session;
});

afterAll(async () => {
  await h.close();
});

// ---------------------------------------------------------------- helpers

function dataOf<T>(res: { json(): unknown }): T {
  return (res.json() as { data: T }).data;
}

function errorParts(res: { json(): unknown }): { code: string; message: string } {
  const error = (res.json() as { error: { code: string; message: string } }).error;
  return { code: error.code, message: error.message };
}

// Adds a principal and membership directly, the same rows the invitation
// accept flow writes (mirrors the m11b helper).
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

// Creates a custom role with exactly the given capabilities, for the
// permission-loss and missing-capability cases the four standard roles
// cannot express.
async function ensureRole(
  s: ImportSession,
  name: string,
  capabilities: readonly string[],
): Promise<void> {
  await h.db.asTenant(s.tenant.tenantId, async (client) => {
    const { rows: existing } = await client.query<{ id: string }>(
      'SELECT id FROM public.roles WHERE tenant_id = $1 AND name = $2',
      [s.tenant.tenantId, name],
    );
    let roleId = existing[0]?.id;
    if (roleId === undefined) {
      const { rows } = await client.query<{ id: string }>(
        'INSERT INTO public.roles (tenant_id, name) VALUES ($1, $2) RETURNING id',
        [s.tenant.tenantId, name],
      );
      roleId = rows[0]?.id;
      if (roleId === undefined) throw new Error(`role ${name} insert returned no id`);
    }
    for (const capability of capabilities) {
      await client.query(
        `INSERT INTO public.grants (tenant_id, role_id, capability, resource_type)
         VALUES ($1, $2, $3, '*') ON CONFLICT DO NOTHING`,
        [s.tenant.tenantId, roleId, capability],
      );
    }
  });
}

// ---------------------------------------------------------------- orchestrator

// runSetupTick is exported by apps/api/src/setup/orchestrator.ts (api14,
// contract v16). The specifier stays a plain string so this file compiles
// before that module exists; the first tick fails loudly until it lands.
type RunSetupTick = (deps: unknown) => Promise<unknown>;
let runSetupTick: RunSetupTick | null = null;

async function tickSetup(): Promise<void> {
  if (runSetupTick === null) {
    const specifier: string = '../../apps/api/src/setup/orchestrator.ts';
    const mod = (await import(specifier)) as { runSetupTick?: RunSetupTick };
    if (mod.runSetupTick === undefined) {
      throw new Error('apps/api/src/setup/orchestrator.ts does not export runSetupTick yet');
    }
    runSetupTick = mod.runSetupTick;
  }
  await runSetupTick(h.apiDeps);
}

// One orchestrator pass plus the import worker drain, so a mapping the tick
// saved is validated and an approval it gave is executed before the next
// look at the run. Setup queue retries wait 30 seconds in production; tests
// pull the row's available_at forward instead of sleeping.
async function tickOnce(): Promise<void> {
  await tickSetup();
  await drainWorker(h.worker);
  // Retry backoff is 30 seconds in production; tests pull every queue row's
  // available_at forward instead of sleeping.
  await h.db.admin.query(
    `UPDATE worker_private.setup_queue SET available_at = now() WHERE available_at > now()`,
  );
  await h.db.admin.query(
    `UPDATE worker_private.import_queue SET available_at = now() WHERE available_at > now()`,
  );
}

// ---------------------------------------------------------------- wire types

interface SetupItemData {
  readonly import_id: string;
  readonly label: string;
  readonly source: string;
  readonly status: string;
  readonly reasons: readonly string[];
  readonly records: number | null;
}

interface SetupRunData {
  readonly id: string;
  readonly state: string;
  readonly created_by: string;
  readonly created_at: string;
  readonly finished_at: string | null;
  readonly undone_at: string | null;
  readonly items: readonly SetupItemData[];
  readonly summary: {
    readonly records_by_type: Record<string, number>;
    readonly imports_complete: number;
    readonly imports_total: number;
  } | null;
  readonly readiness: { readonly overall_level: number | null; readonly overall_label: string } | null;
  readonly suggestions: readonly { playbook_key: string; title: string; reason: string }[];
}

interface PlaybookData {
  readonly id: string;
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly applies_to: string | null;
  readonly steps: readonly { title: string; detail?: string }[];
  readonly source: string;
  readonly archived: boolean;
  readonly open_runs: number;
}

interface PlaybookRunStepData {
  readonly title: string;
  readonly detail?: string;
  readonly done: boolean;
  readonly done_by: string | null;
  readonly done_at: string | null;
}

interface PlaybookRunData {
  readonly id: string;
  readonly playbook_id: string;
  readonly playbook_key: string;
  readonly playbook_title: string;
  readonly object_id: string;
  readonly object_label: string;
  readonly object_type: string;
  readonly state: string;
  readonly steps: readonly PlaybookRunStepData[];
  readonly started_by: string;
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly due_at: string | null;
}

interface AgentPlanData {
  readonly id: string;
  readonly state: string;
  readonly undone_at: string | null;
  readonly steps: readonly {
    readonly step: number;
    readonly type: string;
    readonly outcome: { readonly state: string; readonly result: Record<string, unknown> } | null;
  }[];
}

// ---------------------------------------------------------------- api helpers

async function createSetupRun(
  s: ImportSession,
  importIds: readonly string[],
  idemKey = `setup-${randomUUID()}`,
) {
  return h.call(s, 'POST', '/v1/setup/runs', {
    body: { import_ids: [...importIds] },
    idemKey,
  });
}

async function getSetupRun(s: ImportSession, id: string): Promise<SetupRunData> {
  const res = await h.call(s, 'GET', `/v1/setup/runs/${id}`);
  expect(res.statusCode).toBe(200);
  return dataOf<SetupRunData>(res);
}

async function listSetupRuns(s: ImportSession): Promise<SetupRunData[]> {
  const res = await h.call(s, 'GET', '/v1/setup/runs');
  expect(res.statusCode).toBe(200);
  return [...dataOf<readonly SetupRunData[]>(res)];
}

// Drives the orchestrator until the run leaves RUNNING. NEEDS_REVIEW runs
// stay queued, so callers that expect a person to finish an import resume
// with driveSetupRun again after the human step.
async function driveSetupRun(s: ImportSession, runId: string, maxPasses = 60): Promise<SetupRunData> {
  let run = await getSetupRun(s, runId);
  for (let pass = 0; pass < maxPasses && run.state === 'RUNNING'; pass += 1) {
    await tickOnce();
    run = await getSetupRun(s, runId);
  }
  if (run.state === 'RUNNING') {
    throw new Error(`setup run ${runId} still RUNNING after ${maxPasses} passes`);
  }
  return run;
}

// Keeps ticking while the run is RUNNING or NEEDS_REVIEW, for the case where
// a person finished the blocking import and the run should flip to DONE.
async function driveSetupRunToDone(s: ImportSession, runId: string, maxPasses = 80): Promise<SetupRunData> {
  let run = await getSetupRun(s, runId);
  for (
    let pass = 0;
    pass < maxPasses && (run.state === 'RUNNING' || run.state === 'NEEDS_REVIEW');
    pass += 1
  ) {
    await tickOnce();
    run = await getSetupRun(s, runId);
  }
  if (run.state !== 'DONE') {
    throw new Error(`setup run ${runId} ended in ${run.state}, expected DONE: ${JSON.stringify(run.items.map((i) => [i.label, i.status, i.reasons]))}`);
  }
  return run;
}

function itemOf(run: SetupRunData, importId: string): SetupItemData {
  const item = run.items.find((entry) => entry.import_id === importId);
  if (item === undefined) throw new Error(`run ${run.id} has no item for import ${importId}`);
  return item;
}

// ---------------------------------------------------------------- csv builders

// A contacts CSV the deterministic proposer cannot map: no column resembles a
// contact field, so the worker stores no suggestion and the orchestrator must
// leave the import for a person. Values still look like real fields so the
// hand-written mapping below validates cleanly.
function unmappableCsv(): UploadFile {
  const lines = ['Who,Contact Detail'];
  for (let i = 1; i <= 3; i += 1) lines.push(`person-${i},contact-${i}@example.com`);
  return {
    bytes: new TextEncoder().encode(`${lines.join('\n')}\n`),
    filename: 'unmappable_contacts.csv',
  };
}

// A small contacts file with a caller-chosen prefix so every test gets fresh
// dedupe keys. Reusing f01 across tests would collide on email and send the
// second import to duplicate review instead of clean completion.
function uniqueContactsCsv(prefix: string, rows = 2): UploadFile {
  const lines = ['name,email'];
  for (let i = 1; i <= rows; i += 1) {
    lines.push(`${prefix} Person ${i},${prefix}-${i}@example.com`);
  }
  return {
    bytes: new TextEncoder().encode(`${lines.join('\n')}\n`),
    filename: `${prefix}_contacts.csv`,
  };
}

// name,email headers map cleanly to the contact type. The first `bad` rows
// have an empty name, which fails the required-field check at validation.
// `offset` keeps the files' emails disjoint so imports do not collide on the
// dedupe key.
function percentInvalidCsv(bad: number, total = 100, offset = 0): UploadFile {
  const lines = ['name,email'];
  for (let i = 1; i <= total; i += 1) {
    const email = `person${offset + i}@example.com`;
    lines.push(i <= bad ? `,${email}` : `Person ${i},${email}`);
  }
  return {
    bytes: new TextEncoder().encode(`${lines.join('\n')}\n`),
    filename: `percent_invalid_${offset}_${bad}.csv`,
  };
}

// 201 bad rows inside 5000 is under the 5 percent line but over the
// SETUP_MAX_INVALID_ROWS cap of 200, so it must wait for a person too.
function overRowCapCsv(): UploadFile {
  const lines = ['name,email'];
  for (let i = 1; i <= 5000; i += 1) {
    const email = `rowcap-${i}@example.com`;
    lines.push(i <= 201 ? `,${email}` : `Rowcap Person ${i},${email}`);
  }
  return {
    bytes: new TextEncoder().encode(`${lines.join('\n')}\n`),
    filename: 'rowcap_invalid.csv',
  };
}

// The f05 latin1 file decodes with a windows-1252 warning the reviewer never
// acknowledged, so its validation run is FAILED with ENCODING_NOT_UTF8.
async function latin1Csv(): Promise<UploadFile> {
  const fixture = await loadFixture('f05');
  return fixtureFile(fixture, 'f05_latin1_contacts.csv');
}

async function f01Csv(): Promise<UploadFile> {
  const fixture = await loadFixture('f01');
  return fixtureFile(fixture, 'f01_contacts.csv');
}

// A correct contact mapping for the unmappable CSV columns, posted by hand.
function unmappableIr(artifactId: string) {
  return ir({
    artifactId,
    table: 'unmappable_contacts',
    targetType: 'contact',
    key: ['email'],
    fields: [
      field('Who', 'name'),
      field('Contact Detail', 'email', 'trim_lower'),
    ],
  });
}

// ---------------------------------------------------------------- setup runs

describe('m11d one-click setup', () => {
  it('drives a clean file and a HubSpot export to DONE with counts, readiness and suggestions', async () => {
    const f01 = await f01Csv();
    const f01Import = await startImport(h, owner, f01);
    const f14 = await loadFixture('f14');
    const f14Import = await startImport(h, owner, fixtureFile(f14, 'f14_hubspot_contacts.csv'));

    const created = await createSetupRun(owner, [f01Import.importId, f14Import.importId]);
    expect(created.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(created);
    expect(run.state).toBe('RUNNING');
    expect(run.items).toHaveLength(2);

    const done = await driveSetupRunToDone(owner, run.id);
    expect(done.state).toBe('DONE');
    expect(done.finished_at).not.toBeNull();

    const itemF01 = itemOf(done, f01Import.importId);
    const itemF14 = itemOf(done, f14Import.importId);
    expect(itemF01.status).toBe('complete');
    expect(itemF01.records).toBe(2);
    expect(itemF01.label).toContain('f01_contacts');
    expect(itemF14.status).toBe('complete');
    expect(itemF14.records).toBe(9);
    expect(itemF14.label).toContain('f14_hubspot_contacts');
    // Both files arrived by upload, so both items report source file; the
    // hubspot source label is for connector-synced imports (M11c).
    expect(itemF14.source).toBe('file');
    expect(itemF01.source).toBe('file');

    const f01Status = await statusOf(h, owner, f01Import.importId);
    const f14Status = await statusOf(h, owner, f14Import.importId);
    expect(f01Status.state).toBe('COMPLETE');
    expect(f14Status.state).toBe('COMPLETE');

    expect(done.summary).not.toBeNull();
    expect(done.summary?.imports_complete).toBe(2);
    expect(done.summary?.imports_total).toBe(2);
    expect(done.summary?.records_by_type.contact).toBe(11);

    expect(done.readiness).not.toBeNull();
    if (done.readiness?.overall_level !== null) {
      expect(done.readiness?.overall_level).toBeGreaterThanOrEqual(1);
      expect(done.readiness?.overall_level).toBeLessThanOrEqual(5);
    }
    expect(typeof done.readiness?.overall_label).toBe('string');

    // The run's admin creator triggered the one-time starter install, so
    // suggestions point at installed playbooks only.
    // The status read may already have seen the run finish; the starter install belongs to the tick, which
    // runs again within seconds in a real deployment. One more tick here.
    await tickOnce();
    const afterInstall = await getSetupRun(owner, done.id);
    const playbooksRes = await h.call(owner, 'GET', '/v1/playbooks');
    expect(playbooksRes.statusCode).toBe(200);
    const playbooks = dataOf<readonly PlaybookData[]>(playbooksRes);
    expect(playbooks).toHaveLength(STARTER_PLAYBOOKS.length);
    const installedKeys = new Set(playbooks.map((entry) => entry.key));
    expect(afterInstall.suggestions.length).toBeGreaterThan(0);
    expect(afterInstall.suggestions.length).toBeLessThanOrEqual(5);
    for (const suggestion of afterInstall.suggestions) {
      expect(installedKeys.has(suggestion.playbook_key)).toBe(true);
      expect(suggestion.reason.length).toBeGreaterThan(0);
    }
    // A finished run always offers the import review playbook first, and the
    // zero-percent contacts-with-company metric maps to the link playbook.
    expect(afterInstall.suggestions[0]?.playbook_key).toBe('data-import-review');
    expect(afterInstall.suggestions.map((entry) => entry.playbook_key)).toContain('link-contact-to-company');
  });

  it('flags an unmappable file for review, then completes it after a person maps and validates', async () => {
    const created = await startImport(h, owner, unmappableCsv());
    const runRes = await createSetupRun(owner, [created.importId]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);

    const review = await driveSetupRun(owner, run.id);
    expect(review.state).toBe('NEEDS_REVIEW');
    const item = itemOf(review, created.importId);
    expect(item.status).toBe('needs_review');
    expect(item.reasons.length).toBeGreaterThan(0);
    for (const reason of item.reasons) {
      expect(reason.length).toBeLessThanOrEqual(200);
      expect(reason).not.toContain('person-1');
      expect(reason).not.toContain('contact-1@example.com');
    }
    // The import itself was never touched: still MAPPING_PROPOSED with no
    // mapping revision saved by the orchestrator.
    const untouched = await statusOf(h, owner, created.importId);
    expect(untouched.state).toBe('MAPPING_PROPOSED');
    expect(untouched.current_mapping_revision).toBe(0);
    const job = await importJobRow(h, owner.tenant.tenantId, created.importId);
    const suggestions = (job.metadata.profile as { suggested_mappings?: unknown[] } | undefined)
      ?.suggested_mappings;
    expect(suggestions ?? []).toHaveLength(0);

    // A person maps and validates through the normal endpoints. Because the
    // mapping revision belongs to the run's creator, the next ticks take the
    // normal auto-approval path and the run finishes.
    const mapping = await postMapping(h, owner, created.importId, unmappableIr(created.artifactId));
    await postValidate(h, owner, created.importId);
    await drainWorker(h.worker);
    const done = await driveSetupRunToDone(owner, run.id);
    expect(done.state).toBe('DONE');
    expect(itemOf(done, created.importId).status).toBe('complete');
    expect((await statusOf(h, owner, created.importId)).state).toBe('COMPLETE');
    expect(mapping.revision).toBeGreaterThan(0);
  });

  it('never overwrites a mapping a different person saved', async () => {
    const created = await startImport(h, owner, unmappableCsv());
    const runRes = await createSetupRun(owner, [created.importId]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);
    const review = await driveSetupRun(owner, run.id);
    expect(review.state).toBe('NEEDS_REVIEW');

    // The member fixes the mapping and validates, but the latest mapping
    // revision is not the run creator's, so the orchestrator must not
    // auto-approve it even though it would be eligible.
    await postMapping(h, member, created.importId, unmappableIr(created.artifactId));
    await postValidate(h, member, created.importId);
    await drainWorker(h.worker);
    const status = await statusOf(h, owner, created.importId);
    expect(status.state).toBe('AWAITING_APPROVAL');

    for (let pass = 0; pass < 6; pass += 1) await tickOnce();
    const after = await statusOf(h, owner, created.importId);
    expect(after.state).toBe('AWAITING_APPROVAL');
    const stillReview = await getSetupRun(owner, run.id);
    expect(stillReview.state).toBe('NEEDS_REVIEW');
    expect(itemOf(stillReview, created.importId).status).toBe('needs_review');
  });

  it('validates but does not approve imports over the invalid-row thresholds', async () => {
    // 5 bad rows of 100 is exactly the 5 percent boundary and auto-approves;
    // 6 bad rows is over it and waits for a person. A third file sits under
    // the percent line but over the 200 row cap, so it waits as well.
    const okImport = await startImport(h, owner, percentInvalidCsv(5, 100, 0));
    const overImport = await startImport(h, owner, percentInvalidCsv(6, 100, 1000));
    const rowCapImport = await startImport(h, owner, overRowCapCsv());

    const runRes = await createSetupRun(owner, [
      okImport.importId,
      overImport.importId,
      rowCapImport.importId,
    ]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);

    const settled = await driveSetupRun(owner, run.id);
    expect(settled.state).toBe('NEEDS_REVIEW');

    const okItem = itemOf(settled, okImport.importId);
    expect(okItem.status).toBe('complete');
    expect(okItem.records).toBe(95);
    expect((await statusOf(h, owner, okImport.importId)).state).toBe('COMPLETE');

    const overItem = itemOf(settled, overImport.importId);
    expect(overItem.status).toBe('needs_review');
    expect(overItem.reasons.join(' ')).toMatch(/6 of 100 rows/);
    // Validated automatically, but the approval step is a person's call.
    expect((await statusOf(h, owner, overImport.importId)).state).toBe('AWAITING_APPROVAL');

    const capItem = itemOf(settled, rowCapImport.importId);
    expect(capItem.status).toBe('needs_review');
    expect(capItem.reasons.join(' ')).toMatch(/201 of 5000 rows/);
    expect((await statusOf(h, owner, rowCapImport.importId)).state).toBe('AWAITING_APPROVAL');

    expect(settled.summary?.imports_complete).toBe(1);
    expect(settled.summary?.imports_total).toBe(3);
    expect(settled.summary?.records_by_type.contact).toBe(95);
  });

  it('leaves a failed validation for a person with the error code in the reason', async () => {
    const created = await startImport(h, owner, await latin1Csv());
    const runRes = await createSetupRun(owner, [created.importId]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);

    const settled = await driveSetupRun(owner, run.id);
    expect(settled.state).toBe('NEEDS_REVIEW');
    const item = itemOf(settled, created.importId);
    expect(item.status).toBe('needs_review');
    expect(item.reasons.join(' ')).toMatch(/encod|utf/i);
    // The import is past mapping and validation but was never approved.
    const status = await statusOf(h, owner, created.importId);
    expect(['VALIDATED', 'AWAITING_APPROVAL']).toContain(status.state);
  });

  it('turns working items into needs_review when the queued principal loses import rights', async () => {
    const created = await startImport(h, tempimport, uniqueContactsCsv('permcheck'));
    const runRes = await createSetupRun(tempimport, [created.importId]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);

    // One pass so the item is working under tempimport's grants, then take
    // import:approve away from the role and let the next pass notice.
    await tickOnce();
    await h.db.asTenant(owner.tenant.tenantId, async (client) => {
      await client.query(
        `DELETE FROM public.grants g USING public.roles r
         WHERE g.tenant_id = $1 AND g.role_id = r.id AND r.name = 'tempimport'
           AND g.capability = 'import:approve'`,
        [owner.tenant.tenantId],
      );
    });

    const settled = await driveSetupRun(tempimport, run.id);
    expect(settled.state).toBe('NEEDS_REVIEW');
    const item = itemOf(settled, created.importId);
    expect(item.status).toBe('needs_review');
    expect(item.reasons.join(' ')).toContain('can no longer approve imports');
  });

  it('enforces roles, conflicts, idempotency and tenant isolation on setup runs', async () => {
    const staged = await startImport(h, owner, await f01Csv());

    // Denied creates run before any run claims the import, so a 409 conflict
    // can never mask a missing capability.
    const deniedRole = await createSetupRun(noimport, [staged.importId]);
    expect(deniedRole.statusCode).toBe(403);
    // Missing only import:approve is enough to refuse the run.
    const deniedApprove = await createSetupRun(noapprove, [staged.importId]);
    expect(deniedApprove.statusCode).toBe(403);
    const deniedViewer = await createSetupRun(viewer, [staged.importId]);
    expect(deniedViewer.statusCode).toBe(403);

    // A member has every import capability, so members can start runs.
    const memberRun = await createSetupRun(member, [staged.importId]);
    expect(memberRun.statusCode).toBe(200);
    const memberRunId = dataOf<SetupRunData>(memberRun).id;

    // The same import cannot join a second run while the first is going.
    const second = await createSetupRun(owner, [staged.importId]);
    expect(second.statusCode).toBe(409);
    expect(errorParts(second).code).toBe('CONFLICT');

    // Tenant B cannot see tenant A's run, and tenant A cannot reference
    // tenant B's import.
    const foreignRead = await h.call(other, 'GET', `/v1/setup/runs/${memberRunId}`);
    expect(foreignRead.statusCode).toBe(404);
    const otherRuns = await listSetupRuns(other);
    expect(otherRuns.map((entry) => entry.id)).not.toContain(memberRunId);

    const foreignImport = await startImport(h, other, await f01Csv());
    const foreignCreate = await createSetupRun(owner, [foreignImport.importId]);
    expect(foreignCreate.statusCode).toBe(404);

    // Idempotent create: the same key and body replay the same run.
    const idemImport = await startImport(h, owner, await f01Csv());
    const idemKey = `setup-idem-${randomUUID()}`;
    const first = await createSetupRun(owner, [idemImport.importId], idemKey);
    const replay = await createSetupRun(owner, [idemImport.importId], idemKey);
    expect(first.statusCode).toBe(200);
    expect(replay.statusCode).toBe(200);
    expect(dataOf<SetupRunData>(replay).id).toBe(dataOf<SetupRunData>(first).id);
  });

  it('undoes a finished run, keeps edited records and refuses a second undo', async () => {
    const created = await startImport(h, owner, uniqueContactsCsv('undo'));
    const runRes = await createSetupRun(owner, [created.importId]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);
    const done = await driveSetupRunToDone(owner, run.id);
    expect(done.state).toBe('DONE');

    const before = await objectCountOfType(h, owner.tenant.tenantId, 'contact');
    expect(before).toBeGreaterThanOrEqual(2);
    const contacts = await objectsOfType(h, owner, 'contact');
    const untouched = contacts.find((entry) => entry.data.email === 'undo-1@example.com');
    const editedRecord = contacts.find((entry) => entry.data.email === 'undo-2@example.com');
    expect(untouched).toBeDefined();
    expect(editedRecord).toBeDefined();

    // A person edits the second record after the import; undo must keep it.
    const edited = await h.call(owner, 'PATCH', `/v1/objects/${editedRecord!.id}`, {
      body: { expected_version: editedRecord!.version, patch: { name: 'Undo Person Edited' } },
      idemKey: `patch-${randomUUID()}`,
    });
    expect(edited.statusCode).toBe(200);

    const undoRes = await h.call(owner, 'POST', `/v1/setup/runs/${run.id}/undo`);
    expect(undoRes.statusCode).toBe(200);
    const undone = dataOf<SetupRunData>(undoRes);
    expect(undone.state).toBe('UNDONE');
    expect(undone.undone_at).not.toBeNull();
    expect(undone.items.every((entry) => entry.status === 'undone')).toBe(true);

    // The untouched record was archived; the edited one is kept.
    const after = await objectCountOfType(h, owner.tenant.tenantId, 'contact');
    expect(after).toBe(before - 1);
    const kept = await h.call(owner, 'GET', `/v1/objects/${editedRecord!.id}`);
    expect(kept.statusCode).toBe(200);
    expect((dataOf<ObjectRecordData>(kept).data.name)).toBe('Undo Person Edited');
    const archived = await h.call(owner, 'GET', `/v1/objects/${untouched!.id}`);
    expect(archived.statusCode).toBe(404);

    // Reading the run afterwards (the page does this) and a later tick must leave it UNDONE: the imports
    // are rolled back, not deleted, so their state is still COMPLETE.
    const reread = await getSetupRun(owner, run.id);
    expect(reread.state).toBe('UNDONE');
    await tickOnce();
    expect((await getSetupRun(owner, run.id)).state).toBe('UNDONE');

    const again = await h.call(owner, 'POST', `/v1/setup/runs/${run.id}/undo`);
    expect(again.statusCode).toBe(409);
    expect(errorParts(again).code).toBe('CONFLICT');
  });

  it('does not install starters or suggest playbooks for a member-created run', async () => {
    const created = await startImport(h, memMember, await f01Csv());
    const runRes = await createSetupRun(memMember, [created.importId]);
    expect(runRes.statusCode).toBe(200);
    const run = dataOf<SetupRunData>(runRes);
    const done = await driveSetupRunToDone(memMember, run.id);
    expect(done.state).toBe('DONE');
    expect(done.readiness).not.toBeNull();
    expect(done.suggestions).toEqual([]);

    // The member cannot install starters either, so the workspace still has
    // no playbooks at all.
    const listRes = await h.call(memOwner, 'GET', '/v1/playbooks');
    expect(listRes.statusCode).toBe(200);
    expect(dataOf<readonly PlaybookData[]>(listRes)).toHaveLength(0);
    const installDenied = await h.call(memMember, 'POST', '/v1/playbooks/starters');
    expect(installDenied.statusCode).toBe(403);
  });

  it('writes the normal import audit trail plus setup events without cell values', async () => {
    const auditA = await startImport(h, owner, uniqueContactsCsv('audita'));
    const auditB = await startImport(h, owner, uniqueContactsCsv('auditb'));
    const runRes = await createSetupRun(owner, [auditA.importId, auditB.importId]);
    const run = dataOf<SetupRunData>(runRes);
    const done = await driveSetupRunToDone(owner, run.id);
    expect(done.state).toBe('DONE');

    const { rows: setupAudit } = await h.db.admin.query<{
      outcome: string;
      target_id: string;
    }>(
      `SELECT outcome, target_id::text AS target_id FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'setup_run' AND target_id = $2`,
      [owner.tenant.tenantId, run.id],
    );
    const outcomes = new Set(setupAudit.map((row) => row.outcome));
    expect(outcomes.has('started')).toBe(true);
    expect(outcomes.has('auto_mapped')).toBe(true);
    expect(outcomes.has('auto_approved')).toBe(true);

    // Auto-approved imports went through the ordinary approval and execute
    // path: approval rows exist, consumed by execution.
    const { rows: approvals } = await h.db.admin.query<{
      import_id: string;
      approved_by: string;
      consumed_at: string | null;
    }>(
      `SELECT import_id::text AS import_id, approved_by::text AS approved_by, consumed_at::text AS consumed_at
       FROM public.import_approvals
       WHERE tenant_id = $1 AND import_id = ANY($2::uuid[])`,
      [owner.tenant.tenantId, [auditA.importId, auditB.importId]],
    );
    expect(approvals).toHaveLength(2);
    for (const approval of approvals) {
      expect(approval.approved_by).toBe(owner.tenant.principalId);
      expect(approval.consumed_at).not.toBeNull();
    }
    const { rows: transitions } = await h.db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'import_jobs' AND target_id = ANY($2::uuid[])`,
      [owner.tenant.tenantId, [auditA.importId, auditB.importId]],
    );
    expect(transitions[0]?.n ?? 0).toBeGreaterThanOrEqual(4);

    // Audit stores hashes only: no cell value from either file appears in
    // any text column of any audit row for this tenant.
    const { rows: leaks } = await h.db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_events
       WHERE tenant_id = $1
         AND (capability || '|' || target_type || '|' || coalesce(target_id::text, '') || '|' ||
              request_id || '|' || coalesce(before_hash, '') || '|' || coalesce(after_hash, '') || '|' ||
              outcome) ~* 'audita-1@example|auditb-2@example|audita person|auditb person'`,
      [owner.tenant.tenantId],
    );
    expect(leaks[0]?.n).toBe(0);
  });
});

// ---------------------------------------------------------------- playbooks

describe('m11d playbooks', () => {
  it('installs the twelve starters once and lists them', async () => {
    const first = await h.call(pbOwner, 'POST', '/v1/playbooks/starters');
    expect(first.statusCode).toBe(200);
    expect(dataOf<{ installed: number; total: number }>(first)).toEqual({ installed: 12, total: 12 });

    const second = await h.call(pbOwner, 'POST', '/v1/playbooks/starters');
    expect(second.statusCode).toBe(200);
    expect(dataOf<{ installed: number; total: number }>(second)).toEqual({ installed: 0, total: 12 });

    const list = await h.call(pbOwner, 'GET', '/v1/playbooks');
    expect(list.statusCode).toBe(200);
    const playbooks = dataOf<readonly PlaybookData[]>(list);
    expect(playbooks).toHaveLength(12);
    expect(new Set(playbooks.map((entry) => entry.key))).toEqual(
      new Set(STARTER_PLAYBOOKS.map((entry) => entry.key)),
    );
    for (const playbook of playbooks) {
      expect(playbook.source).toBe('starter');
      expect(playbook.archived).toBe(false);
      expect(playbook.open_runs).toBe(0);
    }

    // Admins may install too; members and viewers may not.
    const memberInstall = await h.call(pbMember, 'POST', '/v1/playbooks/starters');
    expect(memberInstall.statusCode).toBe(403);
  });

  it('creates, edits and validates custom playbooks with admin-only writes', async () => {
    const body = {
      key: 'qa-checkin',
      title: 'QA check-in',
      description: 'A short synthetic checklist.',
      applies_to: 'contact',
      steps: [
        { title: 'Call the contact' },
        { title: 'Send the note', detail: 'Keep it short.' },
      ],
    };
    const created = await h.call(pbOwner, 'POST', '/v1/playbooks', {
      body,
      idemKey: `pb-${randomUUID()}`,
    });
    expect(created.statusCode).toBe(200);
    const playbook = dataOf<PlaybookData>(created);
    expect(playbook.source).toBe('custom');
    expect(playbook.key).toBe('qa-checkin');
    expect(playbook.steps).toHaveLength(2);

    const duplicate = await h.call(pbOwner, 'POST', '/v1/playbooks', {
      body,
      idemKey: `pb-${randomUUID()}`,
    });
    expect(duplicate.statusCode).toBe(409);
    expect(errorParts(duplicate).code).toBe('CONFLICT');

    const badKey = await h.call(pbOwner, 'POST', '/v1/playbooks', {
      body: { ...body, key: 'Bad Key' },
      idemKey: `pb-${randomUUID()}`,
    });
    expect(badKey.statusCode).toBe(400);
    expect(errorParts(badKey).code).toBe('VALIDATION_ERROR');

    const memberCreate = await h.call(pbMember, 'POST', '/v1/playbooks', {
      body: { ...body, key: 'qa-member' },
      idemKey: `pb-${randomUUID()}`,
    });
    expect(memberCreate.statusCode).toBe(403);

    const adminPatch = await h.call(pbAdmin, 'PATCH', `/v1/playbooks/${playbook.id}`, {
      body: { title: 'QA check-in renamed' },
    });
    expect(adminPatch.statusCode).toBe(200);
    expect(dataOf<PlaybookData>(adminPatch).title).toBe('QA check-in renamed');

    const memberPatch = await h.call(pbMember, 'PATCH', `/v1/playbooks/${playbook.id}`, {
      body: { title: 'Member edit' },
    });
    expect(memberPatch.statusCode).toBe(403);
  });

  it('enforces start rules: one open run per pair, applies_to and archive', async () => {
    const list = await h.call(pbOwner, 'GET', '/v1/playbooks');
    const all = dataOf<readonly PlaybookData[]>(list);
    const checkin = all.find((entry) => entry.key === 'qa-checkin');
    if (checkin === undefined) throw new Error('qa-checkin playbook missing');

    const contactTypeId = await typeIdOfSession(pbOwner, 'contact');
    const contact = await createObject(pbMember, contactTypeId, {
      name: 'Playbook Person',
      email: 'playbook-person@pb.example',
    });
    const companyTypeId = await typeIdOfSession(pbOwner, 'company');
    const company = await createObject(pbMember, companyTypeId, { name: 'Playbook Company' });

    const started = await h.call(pbMember, 'POST', `/v1/playbooks/${checkin.id}/runs`, {
      body: { object_id: contact.id, due_at: '2030-01-01T00:00:00.000Z' },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(started.statusCode).toBe(200);
    const run = dataOf<PlaybookRunData>(started);
    expect(run.state).toBe('OPEN');
    expect(run.playbook_key).toBe('qa-checkin');
    expect(run.object_label).toBe('Playbook Person');
    expect(run.object_type).toBe('contact');
    expect(run.steps).toHaveLength(2);
    expect(run.steps.every((step) => !step.done)).toBe(true);
    expect(run.due_at).toBe('2030-01-01T00:00:00.000Z');

    const again = await h.call(pbMember, 'POST', `/v1/playbooks/${checkin.id}/runs`, {
      body: { object_id: contact.id },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(again.statusCode).toBe(409);
    expect(errorParts(again).code).toBe('CONFLICT');

    const wrongType = await h.call(pbMember, 'POST', `/v1/playbooks/${checkin.id}/runs`, {
      body: { object_id: company.id },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(wrongType.statusCode).toBe(400);
    expect(errorParts(wrongType).code).toBe('VALIDATION_ERROR');

    // Archive hides the playbook from new runs.
    const archived = await h.call(pbOwner, 'PATCH', `/v1/playbooks/${checkin.id}`, {
      body: { archived: true },
    });
    expect(archived.statusCode).toBe(200);
    const archivedRun = await h.call(pbMember, 'POST', `/v1/playbooks/${checkin.id}/runs`, {
      body: { object_id: contact.id },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(archivedRun.statusCode).toBe(404);
    await h.call(pbOwner, 'PATCH', `/v1/playbooks/${checkin.id}`, { body: { archived: false } });
  });

  it('ticks steps to DONE, reopens on untick, cancels, and keeps the start snapshot', async () => {
    const list = await h.call(pbOwner, 'GET', '/v1/playbooks');
    const all = dataOf<readonly PlaybookData[]>(list);
    const checkin = all.find((entry) => entry.key === 'qa-checkin');
    if (checkin === undefined) throw new Error('qa-checkin playbook missing');

    const contactTypeId = await typeIdOfSession(pbOwner, 'contact');
    const target = await createObject(pbOwner, contactTypeId, { name: 'Step Target' });

    const started = await h.call(pbMember, 'POST', `/v1/playbooks/${checkin.id}/runs`, {
      body: { object_id: target.id },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(started.statusCode).toBe(200);
    const run = dataOf<PlaybookRunData>(started);

    const tick0 = await h.call(pbMember, 'PATCH', `/v1/playbook-runs/${run.id}/steps/0`, {
      body: { done: true },
    });
    expect(tick0.statusCode).toBe(200);
    const after0 = dataOf<PlaybookRunData>(tick0);
    expect(after0.steps[0]?.done).toBe(true);
    expect(after0.steps[0]?.done_by).toBe(pbMemberPrincipalId);
    expect(after0.steps[0]?.done_at).not.toBeNull();
    expect(after0.state).toBe('OPEN');

    const tick1 = await h.call(pbMember, 'PATCH', `/v1/playbook-runs/${run.id}/steps/1`, {
      body: { done: true },
    });
    expect(tick1.statusCode).toBe(200);
    const done = dataOf<PlaybookRunData>(tick1);
    expect(done.state).toBe('DONE');
    expect(done.finished_at).not.toBeNull();

    // Unticking a finished run reopens it while no other open run exists.
    const untick = await h.call(pbMember, 'PATCH', `/v1/playbook-runs/${run.id}/steps/0`, {
      body: { done: false },
    });
    expect(untick.statusCode).toBe(200);
    expect(dataOf<PlaybookRunData>(untick).state).toBe('OPEN');

    const cancel = await h.call(pbMember, 'POST', `/v1/playbook-runs/${run.id}/cancel`);
    expect(cancel.statusCode).toBe(200);
    expect(dataOf<PlaybookRunData>(cancel).state).toBe('CANCELLED');

    // A run snapshots its steps: editing the playbook later changes nothing
    // for runs already started.
    const snap = await h.call(pbOwner, 'POST', '/v1/playbooks', {
      body: {
        key: 'qa-snap',
        title: 'Snapshot playbook',
        applies_to: 'contact',
        steps: [{ title: 'Alpha' }, { title: 'Beta' }],
      },
      idemKey: `pb-${randomUUID()}`,
    });
    expect(snap.statusCode).toBe(200);
    const snapPlaybook = dataOf<PlaybookData>(snap);
    const snapTarget = await createObject(pbOwner, contactTypeId, { name: 'Snap Target' });
    const snapRunRes = await h.call(pbMember, 'POST', `/v1/playbooks/${snapPlaybook.id}/runs`, {
      body: { object_id: snapTarget.id },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(snapRunRes.statusCode).toBe(200);
    const snapRun = dataOf<PlaybookRunData>(snapRunRes);
    expect(snapRun.steps.map((step) => step.title)).toEqual(['Alpha', 'Beta']);

    const edited = await h.call(pbOwner, 'PATCH', `/v1/playbooks/${snapPlaybook.id}`, {
      body: { steps: [{ title: 'Gamma' }, { title: 'Delta' }, { title: 'Epsilon' }] },
    });
    expect(edited.statusCode).toBe(200);

    const reread = await h.call(pbMember, 'GET', `/v1/playbook-runs?object_id=${snapTarget.id}`);
    expect(reread.statusCode).toBe(200);
    const page = reread.json() as { data: readonly PlaybookRunData[] };
    const snapRunAfter = page.data.find((entry) => entry.id === snapRun.id);
    expect(snapRunAfter?.steps.map((step) => step.title)).toEqual(['Alpha', 'Beta']);
    expect(snapRunAfter?.steps).toHaveLength(2);
  });

  it('filters playbook runs by object, state and mine, and falls back for labels', async () => {
    const anyPlaybook = await h.call(pbOwner, 'POST', '/v1/playbooks', {
      body: {
        key: 'qa-any',
        title: 'Any record checklist',
        steps: [{ title: 'Look at it' }],
      },
      idemKey: `pb-${randomUUID()}`,
    });
    expect(anyPlaybook.statusCode).toBe(200);
    const playbook = dataOf<PlaybookData>(anyPlaybook);
    expect(playbook.applies_to).toBeNull();

    const contactTypeId = await typeIdOfSession(pbOwner, 'contact');
    // Label fallback objects inserted directly: the API always writes a name,
    // so the title, email and bare-id branches need rows the schema allows
    // but the forms never produce.
    const objects = await h.db.asTenant(pbOwner.tenant.tenantId, async (client) => {
      const insert = async (data: Record<string, unknown>) => {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO public.objects (tenant_id, type_id, data) VALUES ($1, $2, $3::jsonb) RETURNING id`,
          [pbOwner.tenant.tenantId, contactTypeId, JSON.stringify(data)],
        );
        const id = rows[0]?.id;
        if (id === undefined) throw new Error('object insert returned no id');
        return id;
      };
      return {
        email: await insert({ email: 'label-fallback@pb.example' }),
        title: await insert({ title: 'Fallback Title' }),
        bare: await insert({}),
        ownerTarget: await insert({ email: 'owner-target@pb.example' }),
      };
    });

    const labels = new Map<string, string>();
    for (const kind of ['email', 'title', 'bare'] as const) {
      const objectId = objects[kind];
      const res = await h.call(pbMember, 'POST', `/v1/playbooks/${playbook.id}/runs`, {
        body: { object_id: objectId },
        idemKey: `pbrun-${randomUUID()}`,
      });
      expect(res.statusCode).toBe(200);
      labels.set(kind, dataOf<PlaybookRunData>(res).object_label);
    }
    expect(labels.get('email')).toBe('label-fallback@pb.example');
    expect(labels.get('title')).toBe('Fallback Title');
    expect(labels.get('bare')).toBe(`record ${objects.bare.slice(0, 8)}`);

    // Filters: object_id narrows to one record, state and mine split the rest.
    const byObject = await h.call(pbMember, 'GET', `/v1/playbook-runs?object_id=${objects.email}`);
    expect(byObject.statusCode).toBe(200);
    const objectRuns = (byObject.json() as { data: readonly PlaybookRunData[] }).data;
    expect(objectRuns).toHaveLength(1);
    expect(objectRuns[0]?.object_id).toBe(objects.email);

    // The owner starts one run too, so the mine filter has something of
    // theirs to find and something of the member's to exclude. It goes on a
    // fresh record because the member's runs above are still open.
    const ownerStarted = await h.call(pbOwner, 'POST', `/v1/playbooks/${playbook.id}/runs`, {
      body: { object_id: objects.ownerTarget },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(ownerStarted.statusCode).toBe(200);
    const ownerRunId = dataOf<PlaybookRunData>(ownerStarted).id;

    const openForMember = await h.call(pbMember, 'GET', '/v1/playbook-runs?state=OPEN&mine=true');
    expect(openForMember.statusCode).toBe(200);
    const memberOpen = (openForMember.json() as { data: readonly PlaybookRunData[] }).data;
    expect(memberOpen.length).toBeGreaterThan(0);
    for (const entry of memberOpen) {
      expect(entry.state).toBe('OPEN');
      expect(entry.started_by).toBe(pbMemberPrincipalId);
    }
    expect(memberOpen.map((entry) => entry.id)).not.toContain(ownerRunId);

    const openForOwner = await h.call(pbOwner, 'GET', '/v1/playbook-runs?state=OPEN&mine=true');
    const ownerOpen = (openForOwner.json() as { data: readonly PlaybookRunData[] }).data;
    expect(ownerOpen.map((entry) => entry.id)).toContain(ownerRunId);
    for (const entry of ownerOpen) {
      expect(entry.started_by).toBe(pbOwner.tenant.principalId);
    }
    // Every member-started run is invisible to the owner's mine filter.
    const memberRunIds = new Set(memberOpen.map((entry) => entry.id));
    for (const entry of ownerOpen) expect(memberRunIds.has(entry.id)).toBe(false);

    const doneRuns = await h.call(pbOwner, 'GET', '/v1/playbook-runs?state=DONE');
    const doneList = (doneRuns.json() as { data: readonly PlaybookRunData[] }).data;
    for (const entry of doneList) expect(entry.state).toBe('DONE');
  });

  it('hides playbooks and runs from other tenants', async () => {
    // Tenant B installs its own starters first so the list is not trivially
    // empty; custom keys still must not leak across.
    const install = await h.call(other, 'POST', '/v1/playbooks/starters');
    expect(install.statusCode).toBe(200);
    const list = await h.call(other, 'GET', '/v1/playbooks');
    expect(list.statusCode).toBe(200);
    const foreign = dataOf<readonly PlaybookData[]>(list);
    expect(foreign).toHaveLength(12);
    expect(foreign.every((entry) => entry.source === 'starter')).toBe(true);
    expect(foreign.map((entry) => entry.key)).not.toContain('qa-checkin');
    expect(foreign.map((entry) => entry.key)).not.toContain('qa-any');

    const pbList = await h.call(pbOwner, 'GET', '/v1/playbooks');
    const checkin = dataOf<readonly PlaybookData[]>(pbList).find((entry) => entry.key === 'qa-checkin');
    if (checkin === undefined) throw new Error('qa-checkin playbook missing');
    const patchForeign = await h.call(other, 'PATCH', `/v1/playbooks/${checkin.id}`, {
      body: { title: 'Hijack' },
    });
    expect(patchForeign.statusCode).toBe(404);

    const contactTypeId = await typeIdOfSession(pbOwner, 'contact');
    const target = await createObject(pbOwner, contactTypeId, { name: 'Isolation Target' });
    const started = await h.call(pbMember, 'POST', `/v1/playbooks/${checkin.id}/runs`, {
      body: { object_id: target.id },
      idemKey: `pbrun-${randomUUID()}`,
    });
    expect(started.statusCode).toBe(200);
    const run = dataOf<PlaybookRunData>(started);
    const foreignRuns = await h.call(other, 'GET', `/v1/playbook-runs?object_id=${target.id}`);
    expect(foreignRuns.statusCode).toBe(200);
    const foreignPage = foreignRuns.json() as { data: readonly PlaybookRunData[] };
    expect(foreignPage.data.map((entry) => entry.id)).not.toContain(run.id);
    const foreignStep = await h.call(other, 'PATCH', `/v1/playbook-runs/${run.id}/steps/0`, {
      body: { done: true },
    });
    expect(foreignStep.statusCode).toBe(404);
  });
});

// ---------------------------------------------------------------- agent step

describe('m11d playbook.start agent step', () => {
  async function contactObject(name: string): Promise<{ id: string; version: number }> {
    const typeId = await typeIdOfSession(pbOwner, 'contact');
    const res = await h.call(pbOwner, 'POST', '/v1/objects', {
      body: { type_id: typeId, data: { name, email: `${name.toLowerCase().replace(/\s+/g, '-')}@agent.example` } },
      idemKey: `obj-${randomUUID()}`,
    });
    expect(res.statusCode).toBe(200);
    const record = dataOf<{ id: string; version: number }>(res);
    return { id: record.id, version: record.version };
  }

  function playbookStart(playbookKey: string, objectId: string) {
    return { type: 'playbook.start', playbook_key: playbookKey, object_id: objectId };
  }

  function proposePlan(s: ImportSession, title: string, steps: readonly Record<string, unknown>[]) {
    return h.call(s, 'POST', '/v1/agent/plans', {
      body: { title, steps },
      idemKey: `plan-${randomUUID()}`,
    });
  }

  async function playbookRunsOn(objectId: string): Promise<readonly PlaybookRunData[]> {
    const res = await h.call(pbMember, 'GET', `/v1/playbook-runs?object_id=${objectId}`);
    expect(res.statusCode).toBe(200);
    return (res.json() as { data: readonly PlaybookRunData[] }).data;
  }

  it('proposes, approves, starts and undoes a playbook run through a plan', async () => {
    const list = await h.call(pbOwner, 'GET', '/v1/playbooks');
    const checkin = dataOf<readonly PlaybookData[]>(list).find((entry) => entry.key === 'qa-checkin');
    if (checkin === undefined) throw new Error('qa-checkin playbook missing');
    const contact = await contactObject('Agent Playbook Target');

    // A member proposes; the step validates against the live playbook and
    // record, and default authority does not refuse it.
    const proposed = await proposePlan(pbMember, 'Start check-in', [
      playbookStart('qa-checkin', contact.id),
    ]);
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<AgentPlanData>(proposed);
    expect(plan.state).toBe('PROPOSED');
    expect(plan.steps[0]?.type).toBe('playbook.start');

    const approved = await h.call(pbAdmin, 'POST', `/v1/agent/plans/${plan.id}/approve`);
    expect(approved.statusCode).toBe(200);
    const executed = dataOf<AgentPlanData>(approved);
    expect(executed.state).toBe('DONE');
    const runId = executed.steps[0]?.outcome?.result.playbook_run_id as string;
    expect(typeof runId).toBe('string');

    const runs = await playbookRunsOn(contact.id);
    const started = runs.find((entry) => entry.id === runId);
    expect(started?.state).toBe('OPEN');
    expect(started?.playbook_key).toBe('qa-checkin');

    // Undo cancels the run while nobody has worked on it.
    const undone = await h.call(pbAdmin, 'POST', `/v1/agent/plans/${plan.id}/undo`);
    expect(undone.statusCode).toBe(200);
    const undonePlan = dataOf<AgentPlanData>(undone);
    expect(undonePlan.state).toBe('UNDONE');
    expect(undonePlan.steps[0]?.outcome?.state).toBe('undone');
    const afterUndo = await playbookRunsOn(contact.id);
    expect(afterUndo.find((entry) => entry.id === runId)?.state).toBe('CANCELLED');
  });

  it('skips the undo once a step of the playbook run was ticked', async () => {
    const contact = await contactObject('Agent Touched Target');
    const proposed = await proposePlan(pbMember, 'Start check-in two', [
      playbookStart('qa-checkin', contact.id),
    ]);
    expect(proposed.statusCode).toBe(200);
    const plan = dataOf<AgentPlanData>(proposed);
    const approved = await h.call(pbAdmin, 'POST', `/v1/agent/plans/${plan.id}/approve`);
    expect(approved.statusCode).toBe(200);
    const runId = dataOf<AgentPlanData>(approved).steps[0]?.outcome?.result.playbook_run_id as string;
    expect(typeof runId).toBe('string');

    // A person ticks a step, so the run is worked on and undo must skip it.
    const tick = await h.call(pbMember, 'PATCH', `/v1/playbook-runs/${runId}/steps/0`, {
      body: { done: true },
    });
    expect(tick.statusCode).toBe(200);

    const undone = await h.call(pbAdmin, 'POST', `/v1/agent/plans/${plan.id}/undo`);
    expect(undone.statusCode).toBe(200);
    const afterUndo = dataOf<AgentPlanData>(undone);
    expect(afterUndo.state).toBe('UNDONE');
    expect(afterUndo.steps[0]?.outcome?.state).toBe('skipped');
    const runs = await playbookRunsOn(contact.id);
    expect(runs.find((entry) => entry.id === runId)?.state).toBe('OPEN');
  });

  it('rejects invalid playbook.start proposals at propose time', async () => {
    const list = await h.call(pbOwner, 'GET', '/v1/playbooks');
    const all = dataOf<readonly PlaybookData[]>(list);
    const checkin = all.find((entry) => entry.key === 'qa-checkin');
    if (checkin === undefined) throw new Error('qa-checkin playbook missing');
    const contact = await contactObject('Agent Invalid Target');
    const companyTypeId = await typeIdOfSession(pbOwner, 'company');
    const companyRes = await h.call(pbOwner, 'POST', '/v1/objects', {
      body: { type_id: companyTypeId, data: { name: 'Agent Company' } },
      idemKey: `obj-${randomUUID()}`,
    });
    const company = dataOf<{ id: string }>(companyRes);

    const cases: readonly { body: Record<string, unknown>; note: string }[] = [
      { body: playbookStart('no-such-playbook', contact.id), note: 'unknown key' },
      { body: playbookStart('qa-checkin', company.id), note: 'applies_to mismatch' },
      { body: playbookStart('qa-checkin', randomUUID()), note: 'missing object' },
      { body: { type: 'playbook.start', playbook_key: 'qa-checkin' }, note: 'missing object_id' },
    ];
    for (const entry of cases) {
      const res = await proposePlan(pbMember, `Invalid ${entry.note}`, [entry.body]);
      expect(res.statusCode, entry.note).toBe(400);
      expect(errorParts(res).code, entry.note).toBe('VALIDATION_ERROR');
    }

    // An open run of the same pair refuses a second plan.
    const openPair = await proposePlan(pbMember, 'Open pair', [playbookStart('qa-checkin', contact.id)]);
    expect(openPair.statusCode).toBe(200);
    const openPlan = dataOf<AgentPlanData>(openPair);
    const approved = await h.call(pbAdmin, 'POST', `/v1/agent/plans/${openPlan.id}/approve`);
    expect(approved.statusCode).toBe(200);
    const clash = await proposePlan(pbMember, 'Clashing pair', [playbookStart('qa-checkin', contact.id)]);
    expect(clash.statusCode).toBe(400);
    expect(errorParts(clash).code).toBe('VALIDATION_ERROR');

    // A principal with agent:plan but no object:update cannot propose the
    // step either: the capability gate refuses it like every other step
    // type, with FORBIDDEN rather than a validation error.
    const planOnlyTarget = await contactObject('Agent Planonly Target');
    const denied = await proposePlan(pbPlanOnly, 'No update right', [
      playbookStart('qa-checkin', planOnlyTarget.id),
    ]);
    expect(denied.statusCode).toBe(403);
    expect(errorParts(denied).code).toBe('FORBIDDEN');
  });

  it('honours the agent authority switch for playbook.start', async () => {
    const contact = await contactObject('Agent Authority Target');
    const authority = await h.call(pbAdmin, 'PUT', '/v1/workspace/agent-authority', {
      body: { 'playbook.start': { mode: 'never' } },
    });
    expect(authority.statusCode).toBe(200);

    const denied = await proposePlan(pbMember, 'Never playbook', [
      playbookStart('qa-checkin', contact.id),
    ]);
    expect(denied.statusCode).toBe(400);
    expect(errorParts(denied).code).toBe('VALIDATION_ERROR');

    const restored = await h.call(pbAdmin, 'PUT', '/v1/workspace/agent-authority', {
      body: { 'playbook.start': { mode: 'approve' } },
    });
    expect(restored.statusCode).toBe(200);
    const allowed = await proposePlan(pbMember, 'Allowed again', [
      playbookStart('qa-checkin', contact.id),
    ]);
    expect(allowed.statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------- misc

async function typeIdOfSession(s: ImportSession, key: string): Promise<string> {
  const res = await h.call(s, 'GET', '/v1/object-types?status=published');
  expect(res.statusCode).toBe(200);
  const types = dataOf<readonly { id: string; key: string; version: number }[]>(res);
  const type = types
    .filter((entry) => entry.key === key)
    .sort((left, right) => right.version - left.version)[0];
  if (type === undefined) throw new Error(`published type ${key} missing`);
  return type.id;
}

async function createObject(
  s: ImportSession,
  typeId: string,
  data: Record<string, unknown>,
): Promise<{ id: string; version: number; data: Record<string, unknown> }> {
  const res = await h.call(s, 'POST', '/v1/objects', {
    body: { type_id: typeId, data },
    idemKey: `obj-${randomUUID()}`,
  });
  expect(res.statusCode).toBe(200);
  return dataOf(res);
}
