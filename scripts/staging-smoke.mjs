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
const audience = process.env.OIDC_AUDIENCE;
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
