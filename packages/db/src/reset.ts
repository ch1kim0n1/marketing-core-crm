import { Client } from 'pg';

import { envOr, isMainModule, loadDotEnv } from './env.ts';
import { runMigrate } from './migrate.ts';

function maintenanceTarget(connectionString: string): { url: string; dbName: string } {
  const url = new URL(connectionString);
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (!/^[A-Za-z0-9_-]+$/.test(dbName)) {
    throw new Error(`Unexpected database name in MIGRATION_DATABASE_URL: ${dbName}`);
  }
  url.pathname = '/postgres';
  return { url: url.toString(), dbName };
}

export async function resetDatabase(): Promise<string> {
  const { url, dbName } = maintenanceTarget(envOr('MIGRATION_DATABASE_URL'));
  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await client.end();
  }
  return dbName;
}

if (isMainModule(import.meta.url)) {
  loadDotEnv();
  (async () => {
    const dbName = await resetDatabase();
    const result = await runMigrate();
    console.log(
      `db:reset recreated=${dbName} migrate_applied=${result.applied.length} ` +
        `migrate_skipped=${result.skipped.length}`,
    );
  })().catch((error: unknown) => {
    console.error(`db:reset failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
