// Restore rehearsal (BC-034, local). Dumps the local dev database, restores it into an isolated
// database, compares per-tenant row counts of every table, checks RLS still isolates tenants in
// the restored copy, and records measured dump/restore times. Writes .tmp/g2/restore.json.
// Local drill only: it proves the procedure and the integrity checks, not a production RPO/RTO.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const env = { ...process.env };
for (const line of readFileSync(path.join(ROOT, '.env.example'), 'utf8').split('\n')) {
  const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
  if (m && env[m[1]] === undefined) env[m[1]] = m[2];
}
const admin = new URL(env.MIGRATION_DATABASE_URL);
const RESTORE_DB = 'business_core_restore_drill';
const dumpFile = path.join(ROOT, '.tmp/g2/drill.dump');
mkdirSync(path.dirname(dumpFile), { recursive: true });
const pgEnv = { ...process.env, PGPASSWORD: decodeURIComponent(admin.password) };
const conn = ['-h', admin.hostname, '-p', admin.port, '-U', decodeURIComponent(admin.username)];
const run = (cmd, args) => execFileSync(cmd, args, { env: pgEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const timed = (fn) => { const t = performance.now(); const v = fn(); return [v, +((performance.now() - t) / 1000).toFixed(2)]; };

const require = createRequire(path.join(ROOT, 'packages/db/package.json'));
const pg = require('pg');
const sourceName = admin.pathname.slice(1);
const connect = async (db, user = decodeURIComponent(admin.username), pass = decodeURIComponent(admin.password)) => {
  const c = new pg.Client({ host: admin.hostname, port: Number(admin.port), user, password: pass, database: db });
  await c.connect();
  return c;
};

async function tenantCounts(db) {
  const c = await connect(db);
  const tables = (await c.query(`SELECT table_name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name = 'tenant_id' AND table_name IN
      (SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE')
    ORDER BY table_name`)).rows.map((r) => r.table_name);
  const counts = {};
  for (const t of tables) {
    const rows = (await c.query(`SELECT tenant_id, count(*)::int AS n FROM public."${t}" GROUP BY tenant_id ORDER BY tenant_id`)).rows;
    counts[t] = Object.fromEntries(rows.map((r) => [r.tenant_id, r.n]));
  }
  const migrations = await c.query(`SELECT to_regclass('public.schema_migrations') AS t`).then(async (r) =>
    r.rows[0].t ? (await c.query('SELECT count(*)::int AS n FROM public.schema_migrations')).rows[0].n : null).catch(() => null);
  await c.end();
  return { counts, migrations };
}

const started = new Date();
const before = await tenantCounts(sourceName);
const [, dumpSeconds] = timed(() => run('pg_dump', [...conn, '-Fc', '-f', dumpFile, sourceName]));
const dumpBytes = statSync(dumpFile).size;

const adminDb = await connect('postgres');
await adminDb.query(`DROP DATABASE IF EXISTS ${RESTORE_DB}`);
await adminDb.query(`CREATE DATABASE ${RESTORE_DB}`);
await adminDb.end();
// A newer pg_dump client than the server emits `SET transaction_timeout`, which an older server
// rejects. That is the only error tolerated; anything else fails the drill.
let restoreWarning = null;
const [, restoreSeconds] = timed(() => {
  try {
    run('pg_restore', [...conn, '-d', RESTORE_DB, '--no-owner', '--role=' + decodeURIComponent(admin.username), dumpFile]);
  } catch (error) {
    const stderr = String(error.stderr ?? '');
    const errors = stderr.split('\n').filter((l) => l.startsWith('pg_restore: error:'));
    if (errors.length === 1 && stderr.includes('transaction_timeout')) restoreWarning = 'ignored: SET transaction_timeout (client newer than server)';
    else throw error;
  }
});
const after = await tenantCounts(RESTORE_DB);

const mismatches = [];
for (const [table, perTenant] of Object.entries(before.counts)) {
  for (const [tenant, n] of Object.entries(perTenant)) {
    const got = after.counts[table]?.[tenant] ?? 0;
    if (got !== n) mismatches.push({ table, tenant, expected: n, restored: got });
  }
}

// RLS still enforced in the restored copy: the runtime role without tenant context sees no rows,
// with tenant A's context sees only tenant A.
const runtimeUrl = new URL(env.DATABASE_URL);
const rt = await connect(RESTORE_DB, decodeURIComponent(runtimeUrl.username), decodeURIComponent(runtimeUrl.password));
const noContext = (await rt.query('SELECT count(*)::int AS n FROM objects')).rows[0].n;
const tenantA = Object.keys(before.counts.objects)[0];
await rt.query('BEGIN');
await rt.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA]);
const own = (await rt.query('SELECT count(*)::int AS n, count(DISTINCT tenant_id)::int AS tenants FROM objects')).rows[0];
await rt.query('ROLLBACK');
await rt.end();
const rls = { rows_visible_without_tenant_context: noContext, rows_visible_with_tenant_context: own.n, tenants_visible_with_tenant_context: own.tenants };
const rlsOk = noContext === 0 && own.tenants === 1 && own.n === before.counts.objects[tenantA];

const cleanup = await connect('postgres');
await cleanup.query(`DROP DATABASE ${RESTORE_DB}`);
await cleanup.end();
rmSync(dumpFile);

const out = {
  rehearsed_at: started.toISOString(),
  scope: 'local drill: Docker Postgres, pg_dump custom format into an isolated database; not a production restore',
  dump_seconds: dumpSeconds,
  restore_seconds: restoreSeconds,
  measured_local_rto_seconds: +(dumpSeconds + restoreSeconds).toFixed(2),
  dump_bytes: dumpBytes,
  restore_warning: restoreWarning,
  tables_compared: Object.keys(before.counts).length,
  row_groups_compared: Object.values(before.counts).reduce((s, t) => s + Object.keys(t).length, 0),
  mismatches,
  migrations_applied_source_and_restored: [before.migrations, after.migrations],
  rls_in_restored_copy: { ...rls, ok: rlsOk },
  pass: mismatches.length === 0 && rlsOk,
  not_proven: ['production PITR', 'managed Postgres failover', 'RPO (a local dump has no continuous WAL archive)', 'Railway backup restore'],
};
writeFileSync(path.join(ROOT, '.tmp/g2/restore.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify(out, null, 2));
process.exit(out.pass ? 0 : 1);
