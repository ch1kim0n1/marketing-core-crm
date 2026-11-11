import { createServer } from 'node:http';

import { createDb, createRetentionJobStore, createS3ArtifactStore } from '@bc/db';
import type { ConnectorSyncQueue, UnitOfWork, WebhookDispatchStore } from '@bc/contracts';
import { providerConfigFromEnv, type ImportLimits } from '@bc/migration-core';

import { createConnectorLoop, connectorSyncRunner } from './connectors/loop.ts';
import type { ConnectorSyncDb } from './connectors/sync.ts';
import { startRetention } from './retention.ts';
import { createWebhookDispatcher } from './webhooks.ts';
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
  const store = createS3ArtifactStore({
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

  // Webhook dispatcher needs the secret key to open endpoint signing secrets.
  // Without it there is nothing safe to send, so it stays off.
  const secretKey = process.env.BC_SECRET_KEY;
  let dispatcher: ReturnType<typeof createWebhookDispatcher> | undefined;
  if (secretKey === undefined || secretKey === '') {
    log({ msg: 'webhook dispatcher off: BC_SECRET_KEY not set' });
  } else {
    const dispatchDb = db as unknown as { uow: UnitOfWork; webhookDispatch?: WebhookDispatchStore };
    if (dispatchDb.webhookDispatch === undefined) {
      throw new Error('db.webhookDispatch is not available');
    }
    dispatcher = createWebhookDispatcher({
      store: dispatchDb.webhookDispatch,
      uow: dispatchDb.uow,
      secretKey,
      allowInsecure: process.env.WEBHOOK_ALLOW_INSECURE === '1',
      pollMs: envInt('WEBHOOK_POLL_MS', 2000),
      logger: (event) => {
        log({ ...event });
      },
    });
    dispatcher.start();
  }

  // Connector sync loop (M11c): needs BC_SECRET_KEY to open and refresh the
  // sealed provider tokens. Without it there is nothing safe to pull, so it
  // stays off with one warning, same as the webhook dispatcher.
  let connectorLoop: ReturnType<typeof createConnectorLoop> | undefined;
  if (env('CONNECTOR_ENABLED', '1') !== '0') {
    if (secretKey === undefined || secretKey === '') {
      log({ level: 'warn', msg: 'connector sync off: BC_SECRET_KEY not set' });
    } else {
      const connectorDb = db as unknown as ConnectorSyncDb & {
        connectorQueue?: ConnectorSyncQueue;
      };
      if (connectorDb.connectorQueue === undefined) {
        throw new Error('db.connectorQueue is not available');
      }
      connectorLoop = createConnectorLoop({
        connectorQueue: connectorDb.connectorQueue,
        pollMs: envInt('CONNECTOR_POLL_MS', 3000),
        sync: connectorSyncRunner({
          db: connectorDb,
          store,
          limits,
          secretKey,
          providers: providerConfigFromEnv(process.env).providers,
          logger: (event) => {
            log({ ...event });
          },
        }),
        logger: (event) => {
          log({ ...event });
        },
      });
      connectorLoop.start();
      log({ msg: 'connector sync started' });
    }
  }

  // Retention job (M11a): needs the migrator pool because it works across
  // tenants under FORCE RLS. Without MIGRATION_DATABASE_URL it stays off.
  // createDb only builds the pool here; the repositories are unused.
  let migratorDb: ReturnType<typeof createDb> | undefined;
  let retention: { stop(): void } | undefined;
  if (env('RETENTION_ENABLED', '1') !== '0') {
    const migrationUrl = process.env.MIGRATION_DATABASE_URL;
    if (migrationUrl === undefined || migrationUrl === '') {
      log({ level: 'warn', msg: 'retention job off: MIGRATION_DATABASE_URL not set' });
    } else {
      migratorDb = createDb({ databaseUrl: migrationUrl });
      retention = startRetention({
        jobs: createRetentionJobStore(migratorDb.runtimePool, {
          logger: (event) => {
            log({ ...event });
          },
        }),
        store,
        uploadDays: envInt('RETENTION_UPLOAD_DAYS', 30),
        auditDays: envInt('RETENTION_AUDIT_DAYS', 365),
        intervalMs: envInt('RETENTION_INTERVAL_MS', 3600000),
        logger: (event) => {
          log({ ...event });
        },
      });
      log({ msg: 'retention job started' });
    }
  }

  const controller = new AbortController();
  process.on('SIGINT', () => controller.abort());
  process.on('SIGTERM', () => controller.abort());

  // Health endpoint only when PORT is set (Railway health checks). No data served.
  const port = process.env.PORT;
  const health =
    port === undefined
      ? undefined
      : createServer((_req, res) => {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"status":"ok"}');
        }).listen(Number(port), '0.0.0.0');

  log({ msg: 'import-worker ready', batch_size: batchSize });
  await worker.runLoop(controller.signal, envInt('IMPORT_POLL_MS', 1000));
  retention?.stop();
  await connectorLoop?.stop();
  await dispatcher?.stop();
  health?.close();
  await migratorDb?.close();
  await db.close();
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'import-worker crashed', error: message })}\n`);
  process.exitCode = 1;
});
