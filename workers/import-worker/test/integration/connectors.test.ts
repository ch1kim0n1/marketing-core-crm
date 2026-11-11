import { openSecret, parseSecretKey, sealSecret, type SecretPurpose } from '@bc/domain/secrets';
import { providerConfigFromEnv, type ImportLimits } from '@bc/migration-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ArtifactStore } from '@bc/contracts';
import {
  ctxFor,
  setupTestDb,
  type TestDb,
} from '../../../../packages/db/test/integration/helpers.ts';

import { createConnectorLoop, connectorSyncRunner } from '../../src/connectors/loop.ts';
import { runConnectorSync, type ConnectorSyncDeps } from '../../src/connectors/sync.ts';
import { createWorker, type WorkerDb } from '../../src/worker.ts';
import { startMockProvider, type MockProvider } from '../support/mock-provider.ts';

// M11c connector sync against real Postgres (database prefix c13_). Requires
// db13's ConnectorRepository implementation; until it lands these tests
// cannot pass in this worktree.

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

const SECRET_KEY = Buffer.alloc(32, 11).toString('base64');
const TOKEN_PURPOSE = 'connector_token' as unknown as SecretPurpose;

let t: TestDb;
const mocks: MockProvider[] = [];

beforeAll(async () => {
  t = await setupTestDb('c13_');
}, 120_000);

afterAll(async () => {
  while (mocks.length > 0) await mocks.pop()!.close();
  await t?.close();
});

function seal(tenantId: string, plaintext: string): string {
  const key = parseSecretKey(SECRET_KEY);
  if (key === null) throw new Error('bad test key');
  return sealSecret(key, tenantId, TOKEN_PURPOSE, plaintext);
}

function unseal(tenantId: string, sealed: string): string {
  const key = parseSecretKey(SECRET_KEY);
  if (key === null) throw new Error('bad test key');
  return openSecret(key, tenantId, TOKEN_PURPOSE, sealed);
}

class IntegrationArtifactStore implements ArtifactStore {
  readonly objects = new Map<string, Uint8Array>();
  async createUploadUrl(key: string, expiresSec: number) {
    void expiresSec;
    return { url: `memory://put/${key}`, expires_at: new Date().toISOString() };
  }
  async createDownloadUrl(key: string, expiresSec: number) {
    return { url: `memory://get/${key}`, expires_at: new Date(Date.now() + expiresSec * 1000).toISOString() };
  }
  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes === undefined ? null : { size: bytes.byteLength };
  }
  async *read(key: string): AsyncIterable<Uint8Array> {
    const bytes = this.objects.get(key);
    if (bytes === undefined) throw new Error(`no artifact at ${key}`);
    yield bytes;
  }
  async put(key: string, bytes: Uint8Array) {
    this.objects.set(key, bytes);
  }
}

const artifactStore = new IntegrationArtifactStore();

interface ConnectorSetup {
  mock: MockProvider;
  deps: ConnectorSyncDeps;
  logs: Array<Record<string, unknown>>;
}

async function setupConnector(
  provider: 'hubspot' | 'pipedrive',
  options: { rowsPerTable?: number | Record<string, number>; tokenTtlMs?: number } = {},
): Promise<ConnectorSetup> {
  const mock = await startMockProvider({ rowsPerTable: options.rowsPerTable ?? 3 });
  mocks.push(mock);
  const env = providerConfigFromEnv({
    CONNECTOR_ALLOW_INSECURE: '1',
    WEB_PUBLIC_URL: 'https://app.example.test',
    HUBSPOT_CLIENT_ID: 'hs-client-id',
    HUBSPOT_CLIENT_SECRET: 'hs-client-secret',
    PIPEDRIVE_CLIENT_ID: 'pd-client-id',
    PIPEDRIVE_CLIENT_SECRET: 'pd-client-secret',
    HUBSPOT_AUTH_URL: `${mock.baseUrl}/oauth/authorize`,
    HUBSPOT_TOKEN_URL: `${mock.baseUrl}/oauth/v1/token`,
    HUBSPOT_API_BASE: mock.baseUrl,
    PIPEDRIVE_AUTH_URL: `${mock.baseUrl}/oauth/authorize`,
    PIPEDRIVE_TOKEN_URL: `${mock.baseUrl}/oauth/token`,
  });
  const logs: Array<Record<string, unknown>> = [];
  const deps: ConnectorSyncDeps = {
    db: {
      uow: t.db.uow,
      imports: t.db.imports,
      queue: t.db.queue,
      connectors: t.db.connectors,
      connectorQueue: t.db.connectorQueue,
    },
    store: artifactStore,
    limits: LIMITS,
    secretKey: SECRET_KEY,
    providers: env.providers,
    logger: (event) => logs.push(event),
  };

  const ctx = ctxFor(t.tenantA);
  const expiresAt = new Date(Date.now() + (options.tokenTtlMs ?? 3_600_000)).toISOString();
  await t.db.uow.withTenant(ctx, (tx) =>
    t.db.connectors.upsertAccount(tx, provider, {
      display_name: `${provider} integration account`,
      scopes: provider === 'hubspot' ? env.providers.hubspot.definition.scopes.split(' ') : [],
      secrets: {
        access_token_sealed: seal(t.tenantA.tenantId, `stored-${provider}-access`),
        refresh_token_sealed: seal(t.tenantA.tenantId, `stored-${provider}-refresh`),
        token_expires_at: expiresAt,
        api_base: mock.baseUrl,
      },
    }),
  );
  return { mock, deps, logs };
}

async function queueClaim(provider: 'hubspot' | 'pipedrive') {
  const ctx = ctxFor(t.tenantA);
  const run = await t.db.uow.withTenant(ctx, (tx) => t.db.connectors.createRun(tx, provider));
  // connector_queue rows are claimed cross-tenant; poll until ours appears.
  for (let i = 0; i < 50; i += 1) {
    const claimed = await t.db.connectorQueue.claim(50, 900);
    const item = claimed.find((c) => c.run_id === run.id);
    if (item !== undefined) return { run, claim: item };
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('connector run was not queued');
}

async function runById(runId: string) {
  const ctx = ctxFor(t.tenantA);
  const run = await t.db.uow.withTenant(ctx, (tx) => t.db.connectors.getRun(tx, runId as never));
  if (run === null) throw new Error('run missing');
  return run;
}

describe('connector sync against Postgres', () => {
  it('hubspot sync creates three uploaded imports, seals and refreshes tokens', async () => {
    const setup = await setupConnector('hubspot', { tokenTtlMs: 60_000 });
    const { run, claim } = await queueClaim('hubspot');
    expect(await runConnectorSync(setup.deps, claim)).toBe('done');

    const finished = await runById(run.id);
    expect(finished.state).toBe('DONE');
    expect(Object.keys(finished.tables).sort()).toEqual(['companies', 'contacts', 'deals']);

    const ctx = ctxFor(t.tenantA);
    const importIds = Object.values(finished.tables)
      .map((table) => table.import_id)
      .filter((id): id is NonNullable<typeof id> => id !== null);
    expect(importIds).toHaveLength(3);
    const jobs = await t.db.uow.withTenant(ctx, async (tx) => {
      const out = [];
      for (const id of importIds) {
        const job = await t.db.imports.getJob(tx, id);
        if (job === null) throw new Error('import missing');
        out.push(job);
      }
      return out;
    });
    for (const job of jobs) {
      expect(job.state).toBe('UPLOADED');
      expect(job.created_by).toBe(t.tenantA.principalId);
    }

    // Sealed tokens open inside the tenant context; the near-expiry token was
    // refreshed and updateSecrets persisted the new sealed values.
    const secrets = await t.db.uow.withTenant(ctx, (tx) => t.db.connectors.getSecrets(tx, 'hubspot'));
    expect(secrets).not.toBeNull();
    const opened = unseal(t.tenantA.tenantId, secrets!.access_token_sealed);
    expect(opened).toMatch(/^mock-hs-access-/);
    expect(opened).not.toBe('stored-hubspot-access');
    expect(Date.parse(secrets!.token_expires_at!) - Date.now()).toBeGreaterThan(3_000_000);

    // Artifact rows name the connector through the job metadata, carry the
    // filename, sha256 and size, and the bytes sit at the storage key.
    for (const job of jobs) {
      const artifact = await t.db.uow.withTenant(ctx, (tx) => t.db.imports.getArtifact(tx, job.artifact_id));
      expect(artifact).not.toBeNull();
      expect(artifact!.metadata.filename).toMatch(/^hubspot-\w+-\d{4}-\d{2}-\d{2}\.csv$/);
      expect(artifact!.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(artifact!.metadata.size_bytes).toBeGreaterThan(0);
      const bytes = artifactStore.objects.get(artifact!.storage_key);
      expect(bytes).toBeDefined();
      expect(bytes!.byteLength).toBe(artifact!.metadata.size_bytes);
    }
  });

  it('pipedrive sync creates three uploaded imports', async () => {
    const setup = await setupConnector('pipedrive');
    const { run, claim } = await queueClaim('pipedrive');
    expect(await runConnectorSync(setup.deps, claim)).toBe('done');

    const finished = await runById(run.id);
    expect(finished.state).toBe('DONE');
    expect(Object.keys(finished.tables).sort()).toEqual(['deals', 'organizations', 'persons']);

    const secrets = await t.db.uow.withTenant(ctxFor(t.tenantA), (tx) =>
      t.db.connectors.getSecrets(tx, 'pipedrive'),
    );
    expect(unseal(t.tenantA.tenantId, secrets!.access_token_sealed)).toBe('stored-pipedrive-access');
    expect(secrets!.api_base).toBe(setup.mock.baseUrl);
  });

  it('provider 401 fails the run as an account error', async () => {
    const setup = await setupConnector('hubspot');
    setup.mock.setBehavior('unauthorized');
    const { run, claim } = await queueClaim('hubspot');
    expect(await runConnectorSync(setup.deps, claim)).toBe('failed');

    const finished = await runById(run.id);
    expect(finished.state).toBe('FAILED');
    expect(finished.error).toBe('The provider rejected the saved connection. Reconnect it.');
    const account = await t.db.uow.withTenant(ctxFor(t.tenantA), (tx) =>
      t.db.connectors.getAccount(tx, 'hubspot'),
    );
    expect(account!.status).toBe('error');
  });

  it('provider 429 retries at 60/300/900 seconds then fails on the fourth attempt', async () => {
    const setup = await setupConnector('hubspot');
    setup.mock.setBehavior('rate_limited');
    const { run, claim } = await queueClaim('hubspot');

    // Queue retry delays are real seconds; clear the backoff directly, the
    // same way the F08 resume test does for import_queue.
    expect(await runConnectorSync(setup.deps, claim)).toBe('retry');
    for (let attempt = 2; attempt <= 4; attempt += 1) {
      await t.admin.query(
        `UPDATE worker_private.connector_queue
         SET available_at = now(), locked_until = NULL
         WHERE run_id = $1`,
        [run.id],
      );
      const claimed = await t.db.connectorQueue.claim(50, 900);
      const item = claimed.find((c) => c.run_id === run.id);
      if (item === undefined) throw new Error(`run not claimable on attempt ${attempt}`);
      const outcome = await runConnectorSync(setup.deps, item);
      if (attempt < 4) {
        expect(outcome).toBe('retry');
      } else {
        expect(outcome).toBe('failed');
      }
    }

    const finished = await runById(run.id);
    expect(finished.state).toBe('FAILED');
    expect(finished.error).toBe('The provider could not be reached after several tries. Try again later.');
  });

  it('a synced import reaches MAPPING_PROPOSED with detected_source set', async () => {
    const setup = await setupConnector('hubspot');
    const { run, claim } = await queueClaim('hubspot');
    expect(await runConnectorSync(setup.deps, claim)).toBe('done');

    const finished = await runById(run.id);
    const contactsImport = finished.tables['contacts']!.import_id!;

    // The sync enqueued one 'profile' task per table.
    const worker = createWorker({
      db: t.db as unknown as WorkerDb,
      store: artifactStore,
      limits: LIMITS,
      batchSize: 100,
    });
    // Earlier tests in this file leave their own profile tasks queued, so keep going until the queue is empty.
    for (let i = 0; i < 60 && (await worker.runOnce()); i += 1) {
      /* drain */
    }

    const job = await t.db.uow.withTenant(ctxFor(t.tenantA), (tx) =>
      t.db.imports.getJob(tx, contactsImport),
    );
    expect(job!.state).toBe('MAPPING_PROPOSED');
    const profile = job!.metadata.profile as
      | { tables?: Array<{ detected_source?: { system: string; object: string } | null }> }
      | undefined;
    expect(profile?.tables?.[0]?.detected_source).toMatchObject({
      system: 'hubspot',
      object: 'contacts',
    });
    void run;
  });

  it('the connector loop claims and finishes a queued run', async () => {
    const setup = await setupConnector('pipedrive');
    const ctx = ctxFor(t.tenantA);
    const run = await t.db.uow.withTenant(ctx, (tx) => t.db.connectors.createRun(tx, 'pipedrive'));

    const loop = createConnectorLoop({
      connectorQueue: t.db.connectorQueue,
      sync: connectorSyncRunner(setup.deps),
      pollMs: 20,
      logger: (event) => setup.logs.push(event),
    });
    loop.start();
    try {
      for (let i = 0; i < 200; i += 1) {
        const state = await runById(run.id);
        if (state.state === 'DONE' || state.state === 'FAILED') break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      await loop.stop();
    }
    const finished = await runById(run.id);
    expect(finished.state).toBe('DONE');
    expect(Object.keys(finished.tables)).toHaveLength(3);
  });
});
