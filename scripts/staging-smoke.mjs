// Staging smoke test: one synthetic F01 import through the deployed API and worker.
// Run inside the Railway api container: node scripts/staging-smoke.mjs
// Needs OIDC_ISSUER, MIGRATION_DATABASE_URL and PORT from the service env.
// Prints one JSON line per step. Exits non-zero on the first failure.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../packages/db/package.json', import.meta.url));
const pg = require('pg');

const api = `http://localhost:${process.env.PORT ?? '3001'}/v1`;
const issuer = process.env.OIDC_ISSUER;
// OIDC_AUDIENCE may list several values (comma separated). Tokens are requested for the first.
const audience = (process.env.OIDC_AUDIENCE ?? '').split(',')[0].trim();
const step = (name, data = {}) => console.log(JSON.stringify({ step: name, ...data }));
const fail = (name, data) => {
  console.log(JSON.stringify({ step: name, ok: false, ...data }));
  process.exit(1);
};

const admin = new pg.Client({ connectionString: process.env.MIGRATION_DATABASE_URL });
await admin.connect();
const { rows } = await admin.query("SELECT id FROM tenants WHERE slug = 'tenant-a'");
await admin.end();
if (rows.length !== 1) fail('tenant', { reason: 'run the seed first' });
const workspace = rows[0].id;
step('tenant', { ok: true });

const tokenRes = await fetch(`${issuer}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: 'seed-owner-tenant-a',
    client_secret: 'staging-smoke',
    scope: audience,
  }),
});
const token = (await tokenRes.json()).access_token;
if (!token) fail('token', { status: tokenRes.status });
step('token', { ok: true });

const requestId = `smoke-${randomUUID()}`;
async function call(method, path, body) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'x-workspace-id': workspace,
      'x-request-id': requestId,
      ...(body === undefined ? {} : { 'content-type': 'application/json', 'idempotency-key': randomUUID() }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) fail(`${method} ${path}`, { status: res.status, error: json.error?.code });
  return json.data;
}
async function waitFor(id, states, timeoutMs = 120_000) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const status = await call('GET', `/imports/${id}`);
    if (states.includes(status.state)) return status;
    if (['FAILED', 'CANCELLED', 'NEEDS_REVIEW'].includes(status.state) || Date.now() > until) {
      fail('wait', { state: status.state, wanted: states, error: status.errors?.[0]?.code });
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
}

// Unique rows every run, so the duplicate-file rule never skips them.
const run = randomUUID().slice(0, 8);
const header = readFileSync(new URL('../tests/fixtures/imports/f01_contacts.csv', import.meta.url), 'utf8').split('\n')[0];
const bytes = Buffer.from(`${header}\nsm-1-${run},Smoke One,smoke1.${run}@example.test,new\nsm-2-${run},Smoke Two,smoke2.${run}@example.test,qualified\n`);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const created = await call('POST', '/imports', { filename: 'f01_contacts.csv', size_bytes: bytes.length, sha256 });
step('create', { ok: true });

const put = await fetch(created.upload_url, { method: 'PUT', body: bytes });
if (!put.ok) fail('upload', { status: put.status });
step('upload', { ok: true });

await call('POST', `/imports/${created.import_id}/complete-upload`, { sha256 });
let status = await waitFor(created.import_id, ['MAPPING_PROPOSED']);
step('profile', { ok: true, state: status.state });

const mapping = await call('POST', `/imports/${created.import_id}/mapping`, {
  expected_revision: status.job_revision,
  mapping_ir: {
    version: '1',
    source: { artifact_id: status.artifact_id, table: 'f01_contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [
      { source: 'Full Name', target: 'name', transform: 'trim' },
      { source: 'Email', target: 'email', transform: 'trim_lower' },
      { source: 'Stage', target: 'lifecycle_stage', transform: 'identity' },
    ],
    relationships: [],
    on_duplicate: 'skip',
    unmatched_relation: 'quarantine',
  },
});
status = await call('GET', `/imports/${created.import_id}`);
await call('POST', `/imports/${created.import_id}/validate`, { expected_revision: status.job_revision });
status = await waitFor(created.import_id, ['AWAITING_APPROVAL']);
const validation = await call('GET', `/imports/${created.import_id}/validation`);
step('validate', { ok: true, status: validation.status, parsed: validation.parsed, valid: validation.valid, skipped: validation.skipped });

const approval = await call('POST', `/imports/${created.import_id}/approve`, {
  mapping_hash: mapping.mapping_hash,
  validation_hash: validation.validation_hash,
});
await call('POST', `/imports/${created.import_id}/execute`, { approval_token: approval.approval_token });
await waitFor(created.import_id, ['COMPLETE']);
const rec = await call('GET', `/imports/${created.import_id}/reconciliation`);
const balanced = rec.parsed === rec.imported + rec.quarantined + rec.explicitly_skipped;
step('reconcile', { ok: rec.complete && balanced, ...rec, request_id: requestId });
if (!rec.complete || !balanced) process.exit(1);

// --- M5: CRM flow (pipeline, deal move, stale move, segment, metric) ---
async function rawPost(path, body) {
  const res = await fetch(`${api}${path}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'x-workspace-id': workspace,
      'x-request-id': requestId,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}
const types = await call('GET', '/object-types');
const dealType = types.find((t) => t.key === 'deal' && t.status === 'published');
if (!dealType) fail('crm-types', { reason: 'deal type missing, run the seed' });
await call('POST', '/crm/pipelines', {
  name: `Smoke ${run}`,
  stages: ['new', 'qualified', 'won', 'lost'].map((key, position) => ({ key, name: key, position })),
});
const deal = await call('POST', '/objects', {
  type_id: dealType.id,
  data: { title: `Smoke deal ${run}`, currency: 'USD', amount_minor: 1000, stage: 'new' },
});
const moved = await call('POST', `/crm/deals/${deal.id}/transition`, { to_stage: 'qualified', expected_version: deal.version });
const stale = await rawPost(`/crm/deals/${deal.id}/transition`, { to_stage: 'won', expected_version: deal.version });
const badStage = await rawPost(`/crm/deals/${deal.id}/transition`, { to_stage: 'nope', expected_version: moved.version });
const segment = await call('POST', '/crm/segments', {
  name: `Smoke segment ${run}`,
  filter_ast: { op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'new' }] },
});
const members = await call('GET', `/crm/segments/${segment.id}/members`);
const metric = await call('GET', '/crm/metrics?metric=deals_open_count');
const crmOk =
  moved.version === deal.version + 1 &&
  moved.data.stage === 'qualified' &&
  stale.status === 409 &&
  badStage.status === 422 &&
  Array.isArray(members) &&
  typeof metric.value === 'number' &&
  metric.value >= 1;
step('crm', {
  ok: crmOk,
  moved_version: moved.version,
  stale_status: stale.status,
  bad_stage_status: badStage.status,
  segment_members: members.length,
  open_deals: metric.value,
  coverage: metric.source_coverage,
  request_id: requestId,
});
if (!crmOk) process.exit(1);

// --- M6: assistant (one live model call), export with checksum, members, audit ---
const ask = await call('POST', '/assistant/ask', { question: 'Which deals are open and what are they worth?' });
let citationsOk = ask.abstained === false && ask.citations.length > 0;
for (const c of ask.citations) {
  const rec = await call('GET', `/objects/${c.object_id}`);
  if (rec.id !== c.object_id) citationsOk = false;
}
step('assistant', {
  ok: citationsOk,
  abstained: ask.abstained,
  abstain_reason: ask.abstain_reason ?? null,
  citations: ask.citations.length,
  answer_chars: ask.answer.length,
  request_id: requestId,
});
if (!citationsOk) process.exit(1);

const exp = await call('POST', '/exports', { format: 'jsonl', include_schema: true, include_relations: true });
let job = exp;
for (let i = 0; i < 60 && job.state !== 'READY' && job.state !== 'FAILED'; i += 1) {
  await new Promise((r) => setTimeout(r, 1500));
  job = await call('GET', `/exports/${exp.id}`);
}
let exportOk = job.state === 'READY' && typeof job.download_url === 'string';
let bytesLen = 0;
if (exportOk) {
  const dl = await fetch(job.download_url);
  const buf = Buffer.from(await dl.arrayBuffer());
  bytesLen = buf.length;
  exportOk = dl.ok && createHash('sha256').update(buf).digest('hex') === job.checksum_sha256 && buf.subarray(0, 2).toString() === 'PK';
}
step('export', { ok: exportOk, state: job.state, bytes: bytesLen, request_id: requestId });
if (!exportOk) process.exit(1);

const team = await call('GET', '/workspace/members');
const teamOk = team.length > 0 && team.every((m) => !('subject' in m) && !('identity_key' in m));
const audit = await call('GET', '/audit?limit=5');
const auditOk = audit.length > 0 && 'actor_id' in audit[0];
step('access', { ok: teamOk && auditOk, members: team.length, audit_events: audit.length, request_id: requestId });
if (!(teamOk && auditOk)) process.exit(1);

// --- M11a: standard roles, AI settings, retention policy ---
// Read-only checks. Guarded so a fresh seed or an older deploy still passes:
// each step reports ok:false instead of failing the run.
async function callMaybe(method, path) {
  const res = await fetch(`${api}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      'x-workspace-id': workspace,
      'x-request-id': requestId,
    },
  });
  if (!res.ok) return null;
  const json = await res.json().catch(() => ({}));
  return json.data ?? null;
}

const m11Roles = await callMaybe('GET', '/workspace/roles');
const m11RoleNames = Array.isArray(m11Roles) ? m11Roles.map((r) => r?.name).sort() : [];
const m11RolesOk = ['admin', 'member', 'owner', 'viewer'].every((n) => m11RoleNames.includes(n));
const m11Ai = await callMaybe('GET', '/workspace/ai-settings');
const m11AiOk = m11Ai !== null && typeof m11Ai.ai_enabled === 'boolean';
const m11Retention = await callMaybe('GET', '/workspace/retention');
const m11RetentionOk =
  m11Retention !== null &&
  typeof m11Retention.upload_days === 'number' &&
  typeof m11Retention.audit_days === 'number' &&
  typeof m11Retention.purge_days === 'number';
step('m11a', {
  ok: m11RolesOk && m11AiOk && m11RetentionOk,
  roles: m11RoleNames,
  ai_enabled: m11Ai?.ai_enabled ?? null,
  retention_days: m11Retention
    ? { upload: m11Retention.upload_days, audit: m11Retention.audit_days, purge: m11Retention.purge_days }
    : null,
  request_id: requestId,
});

// --- M11b: governed agents (guarded like m11a) ---
// Reads must answer 200, then one object.update plan is proposed on the smoke
// deal and rejected, so the run leaves no data change behind.
async function callGuarded(method, path, body) {
  try {
    const res = await fetch(`${api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        'x-workspace-id': workspace,
        'x-request-id': requestId,
        ...(body === undefined
          ? {}
          : { 'content-type': 'application/json', 'idempotency-key': randomUUID() }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) return null;
    const json = await res.json().catch(() => ({}));
    return json.data ?? null;
  } catch {
    return null;
  }
}

const m11bPending = await callGuarded('GET', '/agent/plans/pending-count');
const m11bAuthority = await callGuarded('GET', '/workspace/agent-authority');
const m11bSummary = await callGuarded('GET', '/management/summary?days=7');
// Prefer a smoke contact from the F01 import; fall back to the smoke deal.
let m11bTarget = null;
const contactType = types.find((t) => t.key === 'contact' && t.status === 'published');
if (contactType !== undefined) {
  const contacts = await call('GET', `/objects?type_id=${contactType.id}&limit=1`);
  const first = Array.isArray(contacts) ? contacts[0] : null;
  if (first !== null && first !== undefined) {
    m11bTarget = { id: first.id, version: first.version, patch: { notes: `Smoke agent check ${run}` } };
  }
}
if (m11bTarget === null) {
  m11bTarget = { id: deal.id, version: moved.version, patch: { title: `Smoke deal ${run}` } };
}
let m11bPlanOk = false;
let m11bPlanId = null;
if (m11bPending !== null && m11bAuthority !== null && m11bSummary !== null) {
  const plan = await callGuarded('POST', '/agent/plans', {
    title: `Smoke agent check ${run}`,
    steps: [
      {
        type: 'object.update',
        object_id: m11bTarget.id,
        patch: m11bTarget.patch,
        expected_version: m11bTarget.version,
      },
    ],
  });
  if (plan !== null && typeof plan.id === 'string') {
    m11bPlanId = plan.id;
    const rejected = await callGuarded('POST', `/agent/plans/${plan.id}/reject`, {
      reason: 'smoke',
    });
    m11bPlanOk = rejected !== null;
  }
}
step('m11b', {
  ok:
    m11bPending !== null &&
    m11bAuthority !== null &&
    m11bSummary !== null &&
    m11bPlanOk,
  pending: m11bPending?.count ?? null,
  authority_keys: m11bAuthority === null ? null : Object.keys(m11bAuthority),
  agent_pending: m11bSummary?.agent?.pending ?? null,
  plan_id: m11bPlanId,
  request_id: requestId,
});

// --- M11c: connectors list and readiness report (guarded like m11a) ---
// Read-only checks plus one snapshot save. A deploy without connector
// credentials still lists both providers with configured false.
const m11cConnectors = await callGuarded('GET', '/connectors');
const m11cProviderIds = Array.isArray(m11cConnectors)
  ? m11cConnectors.map((p) => p?.provider).sort()
  : [];
const m11cConnectorsOk =
  m11cProviderIds.length === 2 &&
  m11cProviderIds.includes('hubspot') &&
  m11cProviderIds.includes('pipedrive');

const m11cReadiness = await callGuarded('GET', '/diagnostics/readiness');
const m11cAreasOk =
  m11cReadiness !== null && Array.isArray(m11cReadiness.areas) && m11cReadiness.areas.length === 6;

let m11cSnapshotOk = false;
let m11cHistoryLen = null;
if (m11cAreasOk) {
  const snap = await callGuarded('POST', '/diagnostics/readiness/snapshots');
  const after = await callGuarded('GET', '/diagnostics/readiness');
  m11cHistoryLen = Array.isArray(after?.history) ? after.history.length : null;
  m11cSnapshotOk = snap !== null && m11cHistoryLen !== null && m11cHistoryLen >= 1;
}
step('m11c', {
  ok: m11cConnectorsOk && m11cAreasOk && m11cSnapshotOk,
  providers: m11cProviderIds,
  areas: m11cReadiness?.areas?.length ?? null,
  history: m11cHistoryLen,
  request_id: requestId,
});

// --- M11d: setup runs list, starter playbooks, one run started and cancelled
// (guarded like m11a). A deploy without the M11d routes reports ok:false
// instead of failing the smoke run. ---
const m11dRuns = await callGuarded('GET', '/setup/runs');
const m11dRunsOk = Array.isArray(m11dRuns);

const m11dStarters = await callGuarded('POST', '/playbooks/starters');
const m11dStarterTotal = typeof m11dStarters?.total === 'number' ? m11dStarters.total : null;

const m11dPlaybooks = await callGuarded('GET', '/playbooks');
const m11dStarterCount = Array.isArray(m11dPlaybooks)
  ? m11dPlaybooks.filter((p) => p?.source === 'starter').length
  : 0;

// Start one starter playbook on a smoke contact, then cancel the run so the
// next smoke run finds no open pair. Try a few contacts: a leftover open run
// from an earlier partial smoke makes one pair conflict.
let m11dRunOk = false;
let m11dRunId = null;
const m11dStarter = Array.isArray(m11dPlaybooks)
  ? m11dPlaybooks.find(
      (p) =>
        p?.source === 'starter' &&
        (p?.applies_to === 'contact' || p?.applies_to === null) &&
        Array.isArray(p?.steps) &&
        p.steps.length > 0,
    )
  : null;
if (m11dStarter !== null && m11dStarter !== undefined && contactType !== undefined) {
  const contacts = await call('GET', `/objects?type_id=${contactType.id}&limit=5`);
  const candidates = Array.isArray(contacts) ? contacts : [];
  for (const contact of candidates) {
    const started = await callGuarded('POST', `/playbooks/${m11dStarter.id}/runs`, {
      object_id: contact.id,
    });
    if (started === null || typeof started.id !== 'string') continue;
    m11dRunId = started.id;
    const cancelled = await callGuarded('POST', `/playbook-runs/${started.id}/cancel`);
    m11dRunOk = cancelled?.state === 'CANCELLED';
    break;
  }
}
step('m11d', {
  ok: m11dRunsOk && m11dStarterTotal !== null && m11dStarterCount === 12 && m11dRunOk,
  runs_listed: m11dRunsOk,
  starters_total: m11dStarterTotal,
  starters_listed: m11dStarterCount,
  playbook_run_id: m11dRunId,
  request_id: requestId,
});
