// G2 performance probe. Starts the real API against the local dev Postgres, drives it with
// concurrent HTTP requests and writes measured latencies to .tmp/g2/perf.json.
// Needs: pnpm dev:infra, db:migrate, db:seed:synthetic, db:seed:demo (local, synthetic data only).
// Thresholds come from engineering/deployment-runbook.md: read p95 < 500 ms, write p95 < 800 ms.
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const env = { ...process.env };
for (const line of readFileSync(path.join(ROOT, '.env.example'), 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m && env[m[1]] === undefined) env[m[1]] = m[2];
}
env.PORT = '3199';
const base = 'http://localhost:3199/v1';
const REQUESTS = Number(process.env.G2_REQUESTS ?? 300);
const CONCURRENCY = Number(process.env.G2_CONCURRENCY ?? 8);

const require = createRequire(path.join(ROOT, 'packages/db/package.json'));
const pg = require('pg');
const admin = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
await admin.connect();
const tenant = (await admin.query("SELECT id FROM tenants WHERE slug = 'tenant-a'")).rows[0].id;
// Bulk synthetic contacts (tagged source_ref.g2_perf, removed at the end) so the probe measures a
// realistic table size instead of a demo workspace of a few hundred rows.
const BULK = Number(process.env.G2_BULK ?? 50000);
const bulkType = (await admin.query("SELECT id FROM object_types WHERE tenant_id = $1 AND key = 'contact' AND status = 'published' ORDER BY version DESC LIMIT 1", [tenant])).rows[0].id;
await admin.query("DELETE FROM objects WHERE tenant_id = $1 AND source_ref->>'g2_perf' = 'true'", [tenant]);
await admin.query(
  `INSERT INTO objects (tenant_id, type_id, data, source_ref)
   SELECT $1, $2, jsonb_build_object('name', 'Bulk Contact ' || g, 'email', 'bulk.' || g || '@bulk.example.com',
     'lifecycle_stage', (ARRAY['subscriber','lead','qualified','customer'])[1 + (g % 4)]), '{"g2_perf": "true"}'::jsonb
   FROM generate_series(1, $3) g`,
  [tenant, bulkType, BULK],
);
await admin.end();


const api = spawn('node', ['apps/api/src/main.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
let apiLog = '';
api.stdout.on('data', (d) => (apiLog += d));
api.stderr.on('data', (d) => (apiLog += d));
const stop = () => api.kill('SIGTERM');
process.on('exit', stop);

for (let i = 0; ; i += 1) {
  try {
    if ((await fetch('http://localhost:3199/health')).ok) break;
  } catch {}
  if (i > 60) { console.error('api did not start\n' + apiLog.slice(-800)); stop(); process.exit(1); }
  await new Promise((r) => setTimeout(r, 500));
}

const audience = (env.OIDC_AUDIENCE ?? '').split(',')[0].trim();
const tok = await fetch(`${env.OIDC_ISSUER}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'seed-owner-tenant-a', client_secret: 'local', scope: audience, audience }),
});
const token = (await tok.json()).access_token;
const headers = { authorization: `Bearer ${token}`, 'x-workspace-id': tenant, 'content-type': 'application/json' };
const call = (method, p, body, extra = {}) =>
  fetch(`${base}${p}`, { method, headers: { ...headers, 'x-request-id': crypto.randomUUID(), ...extra }, body: body ? JSON.stringify(body) : undefined });

const types = (await (await call('GET', '/object-types')).json()).data;
const contactType = types.find((t) => t.key === 'contact').id;
const dealType = types.find((t) => t.key === 'deal').id;
const sample = (await (await call('GET', `/objects?type_id=${contactType}&limit=50`)).json()).data;
const sampleIds = sample.map((o) => o.id);

const scenarios = {
  list_contacts: () => call('GET', `/objects?type_id=${contactType}&limit=50`),
  read_contact: () => call('GET', `/objects/${sampleIds[Math.floor(Math.random() * sampleIds.length)]}`),
  filtered_contacts: () => call('GET', `/objects?type_id=${contactType}&limit=50&filter=${encodeURIComponent(JSON.stringify({ op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'qualified' }] }))}`),
  list_deals: () => call('GET', `/objects?type_id=${dealType}&limit=50`),
  create_contact: () =>
    call('POST', '/objects', { type_id: contactType, data: { name: 'Perf Probe', email: `perf.${crypto.randomUUID()}@probe.example.com`, lifecycle_stage: 'lead' } }, { 'idempotency-key': crypto.randomUUID() }),
};

function pct(sorted, p) { return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]; }
const results = {};
let firstError = null;
for (const [name, run] of Object.entries(scenarios)) {
  const times = [];
  let failures = 0;
  let next = 0;
  const worker = async () => {
    while (next < REQUESTS) {
      next += 1;
      const t0 = performance.now();
      try {
        const res = await run();
        const text = await res.text();
        if (res.status >= 400) {
          failures += 1;
          if (firstError === null) firstError = `${name} ${res.status} ${text.slice(0, 300)}`;
        }
      } catch { failures += 1; }
      times.push(performance.now() - t0);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  times.sort((a, b) => a - b);
  results[name] = { requests: times.length, failures, p50_ms: +pct(times, 50).toFixed(1), p95_ms: +pct(times, 95).toFixed(1), p99_ms: +pct(times, 99).toFixed(1), max_ms: +times[times.length - 1].toFixed(1) };
}
stop();
const cleanup = new pg.Client({ connectionString: env.MIGRATION_DATABASE_URL });
await cleanup.connect();
const tableRows = Number((await cleanup.query('SELECT count(*) FROM objects WHERE tenant_id = $1', [tenant])).rows[0].count);
await cleanup.query("DELETE FROM objects WHERE tenant_id = $1 AND (source_ref->>'g2_perf' = 'true' OR data->>'name' = 'Perf Probe')", [tenant]);
await cleanup.end();

const isWrite = (n) => n.startsWith('create_');
const verdicts = Object.entries(results).map(([n, r]) => ({ n, limit: isWrite(n) ? 800 : 500, ok: r.p95_ms < (isWrite(n) ? 800 : 500) && r.failures === 0 }));
mkdirSync(path.join(ROOT, '.tmp/g2'), { recursive: true });
const out = {
  measured_at: new Date().toISOString(),
  machine: `${process.platform} ${process.arch}, node ${process.version}`,
  database: 'local docker postgres, same machine as the API and the load generator',
  tenant_objects_during_run: tableRows,
  concurrency: CONCURRENCY,
  requests_per_scenario: REQUESTS,
  thresholds_ms: { read_p95: 500, write_p95: 800 },
  results,
  first_error: firstError,
  pass: verdicts.every((v) => v.ok),
};
writeFileSync(path.join(ROOT, '.tmp/g2/perf.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
process.exit(out.pass ? 0 : 1);
