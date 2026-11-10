import { createDb } from '@bc/db';
import type { ImportLimits } from '@bc/migration-core';

import { createWorker, type WorkerDb } from './worker.ts';

function env(name: string, fallback?: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing required environment variable ${name}`);
  }
  return value;
}

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`Environment variable ${name} must be a positive integer`);
  }
  return value;
}

function log(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify({ level: 'info', ts: new Date().toISOString(), ...entry })}\n`);
}

async function main(): Promise<void> {
  const databaseUrl = env('DATABASE_URL');
  const db = createDb({ databaseUrl });
  // createS3ArtifactStore lands with the db merge; resolve it dynamically so
  // this entry point typechecks against the pre-merge DbHandle.
  const dbModule = (await import('@bc/db')) as typeof import('@bc/db') & {
    createS3ArtifactStore?: (cfg: {
      endpoint: string;
      bucket: string;
      region: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle: boolean;
    }) => import('@bc/contracts').ArtifactStore;
  };
  if (dbModule.createS3ArtifactStore === undefined) {
    throw new Error('@bc/db does not export createS3ArtifactStore yet');
  }
  const store = dbModule.createS3ArtifactStore({
    endpoint: env('S3_ENDPOINT'),
    bucket: env('S3_BUCKET'),
    region: env('S3_REGION', 'us-east-1'),
    accessKeyId: env('S3_ACCESS_KEY_ID'),
    secretAccessKey: env('S3_SECRET_ACCESS_KEY'),
    forcePathStyle: env('S3_FORCE_PATH_STYLE', 'true') === 'true',
  });

  const limits: ImportLimits = {
    maxBytes: envInt('IMPORT_MAX_BYTES', 50 * 1024 * 1024),
    maxDecompressedBytes: envInt('IMPORT_MAX_DECOMPRESSED_BYTES', 250 * 1024 * 1024),
    maxRows: envInt('IMPORT_MAX_ROWS', 100_000),
    maxNestingDepth: 8,
  };
  const batchSize = envInt('IMPORT_BATCH_SIZE', 500);

  const worker = createWorker({
    db: db as unknown as WorkerDb,
    store,
    limits,
    batchSize,
    onEvent: (event) => {
      log({ ...event });
    },
  });

  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());

  log({ msg: 'import-worker ready', batch_size: batchSize });
  await worker.runLoop(controller.signal, envInt('IMPORT_POLL_MS', 1000));
  await db.close();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'import-worker crashed', error: message })}\n`);
  process.exitCode = 1;
});
