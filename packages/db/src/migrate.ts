import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { Client } from 'pg';

import { envOr, isMainModule, loadDotEnv, REPO_ROOT } from './env.ts';
import { listMigrationFiles } from './migrations/files.ts';
import { planMigrations, stripTransactionControl } from './migrations/plan.ts';

export const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'db', 'migrations');

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  filename text PRIMARY KEY,
  sha256 text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now()
)`;

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

export async function runMigrate(
  options: { connectionString?: string; migrationsDir?: string } = {},
): Promise<MigrateResult> {
  const connectionString = options.connectionString ?? envOr('MIGRATION_DATABASE_URL');
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;
  const client = new Client({ connectionString });
  await client.connect();
  try {
    await client.query(SCHEMA_MIGRATIONS_DDL);
    const { rows } = await client.query<{ filename: string; sha256: string }>(
      'SELECT filename, sha256 FROM public.schema_migrations',
    );
    const files = await listMigrationFiles(migrationsDir);
    const plan = planMigrations(files, rows);
    if (plan.drifted.length > 0) {
      const detail = plan.drifted
        .map((d) => `${d.filename} (applied ${d.appliedSha256}, current ${d.currentSha256})`)
        .join('; ');
      throw new Error(`Migration sha256 drift detected; refusing to continue: ${detail}`);
    }
    for (const file of plan.pending) {
      const body = stripTransactionControl(await readFile(file.path, 'utf8'));
      await client.query('BEGIN');
      try {
        await client.query(body);
        await client.query(
          'INSERT INTO public.schema_migrations (filename, sha256) VALUES ($1, $2)',
          [file.filename, file.sha256],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
    return { applied: plan.pending.map((f) => f.filename), skipped: plan.upToDate };
  } finally {
    await client.end();
  }
}

if (isMainModule(import.meta.url)) {
  loadDotEnv();
  runMigrate()
    .then((result) => {
      console.log(
        `db:migrate applied=${result.applied.length} skipped=${result.skipped.length}` +
          (result.applied.length > 0 ? ` applied_files=${result.applied.join(',')}` : ''),
      );
    })
    .catch((error: unknown) => {
      console.error(`db:migrate failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    });
}
