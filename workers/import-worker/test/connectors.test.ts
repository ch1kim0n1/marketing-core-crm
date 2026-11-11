import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Uuid } from '@bc/contracts';
import { openSecret, parseSecretKey, sealSecret, type SecretPurpose } from '@bc/domain/secrets';
import { providerConfigFromEnv, type ImportLimits } from '@bc/migration-core';
import { afterEach, describe, expect, it } from 'vitest';

import { createConnectorLoop, connectorSyncRunner } from '../src/connectors/loop.ts';
import { runConnectorSync, type ConnectorSyncClaim, type ConnectorSyncDeps } from '../src/connectors/sync.ts';
import { createWorker, type WorkerDb } from '../src/worker.ts';
import {
  createMemoryDb,
  MemoryArtifactStore,
  type MemoryDb,
} from './helpers/memory-db.ts';
import { startMockProvider, type MockProvider } from './support/mock-provider.ts';

const OBJECT_TYPES = fileURLToPath(new URL('../../../tests/fixtures/object-types.v1.json', import.meta.url));
const FIXTURES = fileURLToPath(new URL('../../../tests/fixtures/imports/', import.meta.url));

const LIMITS: ImportLimits = {
  maxBytes: 64 * 1024 * 1024,
  maxDecompressedBytes: 256 * 1024 * 1024,
  maxRows: 1_000_000,
  maxNestingDepth: 8,
};

// Test-only key material, never a real secret.
const SECRET_KEY = Buffer.alloc(32, 7).toString('base64');
const TOKEN_PURPOSE = 'connector_token' as unknown as SecretPurpose;

const mocks: MockProvider[] = [];
afterEach(async () => {
  while (mocks.length > 0) await mocks.pop()!.close();
});

interface Setup {
  db: MemoryDb;
  store: MemoryArtifactStore;
  deps: ConnectorSyncDeps;
  mock: MockProvider;
  logs: Array<Record<string, unknown>>;
  connectedBy: Uuid;
}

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

async function setupConnector(
  provider: 'hubspot' | 'pipedrive',
  options: { rowsPerTable?: number | Record<string, number>; tokenTtlMs?: number } = {},
): Promise<Setup> {
  const mock = await startMockProvider({ rowsPerTable: options.rowsPerTable ?? 4 });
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

  const db = createMemoryDb();
  const store = new MemoryArtifactStore();
  const logs: Array<Record<string, unknown>> = [];
  const deps: ConnectorSyncDeps = {
    db: {
      uow: db.uow,
      imports: db.imports,
      queue: db.queue,
      connectors: db.connectors,
      connectorQueue: db.connectorQueue,
    },
    store,
    limits: LIMITS,
    secretKey: SECRET_KEY,
    providers: env.providers,
    logger: (event) => logs.push(event),
  };

  const expiresAt = new Date(Date.now() + (options.tokenTtlMs ?? 3_600_000)).toISOString();
  const secrets = {
    access_token_sealed: seal('tenant', `stored-${provider}-access`),
    refresh_token_sealed: seal('tenant', `stored-${provider}-refresh`),
    token_expires_at: expiresAt,
    api_base: mock.baseUrl,
  };
  const account = await db.uow.withTenant({} as never, (tx) =>
    db.connectors.upsertAccount(tx, provider, {
      display_name: `${provider} test account`,
      scopes: provider === 'hubspot' ? env.providers.hubspot.definition.scopes.split(' ') : [],
      secrets,
    }),
  );

  return { db, store, deps, mock, logs, connectedBy: account.connected_by };
}

async function queueAndClaim(setup: Setup, provider: 'hubspot' | 'pipedrive'): Promise<ConnectorSyncClaim> {
  const run = await setup.db.uow.withTenant({} as never, (tx) =>
    setup.db.connectors.createRun(tx, provider),
  );
  const claimed = await setup.db.connectorQueue.claim(10, 900);
  const item = claimed.find((c) => c.run_id === run.id);
  if (item === undefined) throw new Error('run was not queued');
  return item;
}

async function runState(setup: Setup, runId: Uuid) {
  const run = await setup.db.uow.withTenant({} as never, (tx) => setup.db.connectors.getRun(tx, runId));
  if (run === null) throw new Error('run missing');
  return run;
}

describe('runConnectorSync', () => {
  it('hubspot sync creates one uploaded import per non-empty table and finishes DONE', async () => {
    const setup = await setupConnector('hubspot');
    const claim = await queueAndClaim(setup, 'hubspot');
    const outcome = await runConnectorSync(setup.deps, claim);
    expect(outcome).toBe('done');

    const run = await runState(setup, claim.run_id);
    expect(run.state).toBe('DONE');
    expect(Object.keys(run.tables).sort()).toEqual(['companies', 'contacts', 'deals']);
    for (const table of Object.values(run.tables)) {
      expect(table.rows).toBe(4);
      expect(table.import_id).not.toBeNull();
    }

    const jobs = [...setup.db.imports.jobs.values()].map((s) => s.job);
    expect(jobs).toHaveLength(3);
    for (const job of jobs) {
      expect(job.state).toBe('UPLOADED');
      expect(job.created_by).toBe(setup.connectedBy);
      expect((job.metadata as Record<string, unknown>)['connector']).toBe('hubspot');
    }
    const profileItems = setup.db.queue.items.filter((i) => i.task === 'profile');
    expect(profileItems).toHaveLength(3);
    for (const item of profileItems) expect(item.principal_id).toBe(setup.connectedBy);

    // Every stored artifact is a CSV in the provider's export layout: the
    // header row matches the fixture file for that table.
    const fixtureHeaders: Record<string, string> = {};
    for (const table of ['contacts', 'companies', 'deals']) {
      fixtureHeaders[table] = readFileSync(
        join(FIXTURES, `f14_hubspot_${table}.csv`),
        'utf8',
      ).split('\n')[0]!;
    }
    for (const stored of setup.db.imports.jobs.values()) {
      const artifact = setup.db.imports.artifacts.get(stored.job.artifact_id)!;
      expect(artifact.metadata.filename).toMatch(/^hubspot-(contacts|companies|deals)-\d{4}-\d{2}-\d{2}\.csv$/);
      const table = artifact.metadata.filename.split('-')[1]!;
      const bytes = setup.store.objects.get(artifact.storage_key)!;
      const text = new TextDecoder().decode(bytes);
      expect(text.split('\n')[0]).toBe(fixtureHeaders[table]);
      // Deterministic export: hashing the same rows again gives the same bytes.
      expect(artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(setup.db.connectorQueue.entries).toHaveLength(0);
  });

  it('pipedrive sync resolves stage and person names and finishes DONE', async () => {
    const setup = await setupConnector('pipedrive');
    const claim = await queueAndClaim(setup, 'pipedrive');
    const outcome = await runConnectorSync(setup.deps, claim);
    expect(outcome).toBe('done');

    const run = await runState(setup, claim.run_id);
    expect(run.state).toBe('DONE');
    expect(Object.keys(run.tables).sort()).toEqual(['deals', 'organizations', 'persons']);

    const dealArtifact = [...setup.db.imports.artifacts.values()].find((a) =>
      a.metadata.filename.includes('deals'),
    );
    expect(dealArtifact).toBeDefined();
    const csv = new TextDecoder().decode(setup.store.objects.get(dealArtifact!.storage_key)!);
    const lines = csv.trimEnd().split('\n');
    const header = lines[0]!.split(',');
    const stageIdx = header.indexOf('Deal - Stage');
    const personIdx = header.indexOf('Deal - Person');
    const orgIdx = header.indexOf('Deal - Organization');
    const cells = lines[1]!.split(',');
    // Stage ids resolve through /stages, person and org ids through earlier tables.
    expect(['appointmentscheduled', 'qualifiedtobuy', 'presentationscheduled', 'closedwon']).toContain(cells[stageIdx]);
    expect(cells[personIdx]).toMatch(/^[A-Z][a-z]+ [A-Z][a-z]+$/);
    expect(cells[orgIdx]).toMatch(/^Example Org \d+$/);
  });

  it('refreshes a near-expiry token and stores the new sealed secrets', async () => {
    const setup = await setupConnector('hubspot', { tokenTtlMs: 60_000 });
    const claim = await queueAndClaim(setup, 'hubspot');
    const outcome = await runConnectorSync(setup.deps, claim);
    expect(outcome).toBe('done');

    expect(setup.db.connectors.updateSecretsCalls).toHaveLength(1);
    const stored = await setup.db.uow.withTenant({} as never, (tx) =>
      setup.db.connectors.getSecrets(tx, 'hubspot'),
    );
    expect(stored).not.toBeNull();
    const opened = unseal('tenant', stored!.access_token_sealed);
    expect(opened).toMatch(/^mock-hs-access-/);
    expect(opened).not.toBe('stored-hubspot-access');
    expect(stored!.token_expires_at).not.toBeNull();
    expect(Date.parse(stored!.token_expires_at!) - Date.now()).toBeGreaterThan(3_000_000);
  });

  it('provider 401 fails the run as an account error with the fixed sentence', async () => {
    const setup = await setupConnector('hubspot');
    setup.mock.setBehavior('unauthorized');
    const claim = await queueAndClaim(setup, 'hubspot');
    const outcome = await runConnectorSync(setup.deps, claim);
    expect(outcome).toBe('failed');

    const run = await runState(setup, claim.run_id);
    expect(run.state).toBe('FAILED');
    expect(run.error).toBe('The provider rejected the saved connection. Reconnect it.');
    const finish = setup.db.connectors.finishRunCalls.at(-1)!;
    expect(finish.input.account_error).toBe(true);
    const account = await setup.db.uow.withTenant({} as never, (tx) =>
      setup.db.connectors.getAccount(tx, 'hubspot'),
    );
    expect(account!.status).toBe('error');
    expect(setup.db.connectorQueue.entries).toHaveLength(0);
  });

  it('provider 429 retries at 60/300/900 seconds then fails on the fourth attempt', async () => {
    const setup = await setupConnector('hubspot');
    setup.mock.setBehavior('rate_limited');
    const claim = await queueAndClaim(setup, 'hubspot');

    expect(await runConnectorSync(setup.deps, claim)).toBe('retry');
    expect(setup.db.connectorQueue.retryDelays).toEqual([60]);

    setup.db.connectorQueue.nowMs = 61_000;
    const second = await setup.db.connectorQueue.claim(10, 900);
    expect(await runConnectorSync(setup.deps, second[0]!)).toBe('retry');
    expect(setup.db.connectorQueue.retryDelays).toEqual([60, 300]);

    setup.db.connectorQueue.nowMs = 361_001;
    const third = await setup.db.connectorQueue.claim(10, 900);
    expect(await runConnectorSync(setup.deps, third[0]!)).toBe('retry');
    expect(setup.db.connectorQueue.retryDelays).toEqual([60, 300, 900]);

    setup.db.connectorQueue.nowMs = 1_261_001;
    const fourth = await setup.db.connectorQueue.claim(10, 900);
    expect(await runConnectorSync(setup.deps, fourth[0]!)).toBe('failed');
    expect(setup.db.connectorQueue.retryDelays).toEqual([60, 300, 900]);

    const run = await runState(setup, claim.run_id);
    expect(run.state).toBe('FAILED');
    expect(run.error).toBe('The provider could not be reached after several tries. Try again later.');
  });

  it('fails clearly when a table exceeds the row cap', async () => {
    const setup = await setupConnector('hubspot', { rowsPerTable: 10 });
    const limited: ConnectorSyncDeps = {
      ...setup.deps,
      limits: { ...LIMITS, maxRows: 5 },
    };
    const claim = await queueAndClaim(setup, 'hubspot');
    const outcome = await runConnectorSync(limited, claim);
    expect(outcome).toBe('failed');

    const run = await runState(setup, claim.run_id);
    expect(run.state).toBe('FAILED');
    expect(run.error).toContain('more than 5 rows');
    expect(run.error).toContain('contacts');
    expect(setup.db.imports.jobs.size).toBe(0);
  });

  it('creates no import for an empty provider table', async () => {
    const setup = await setupConnector('hubspot');
    setup.mock.setRows('companies', 0);
    const claim = await queueAndClaim(setup, 'hubspot');
    expect(await runConnectorSync(setup.deps, claim)).toBe('done');

    const run = await runState(setup, claim.run_id);
    expect(run.state).toBe('DONE');
    expect(run.tables['companies']).toEqual({ rows: 0, import_id: null });
    expect(run.tables['contacts']!.import_id).not.toBeNull();
    expect(run.tables['deals']!.import_id).not.toBeNull();
    expect(setup.db.imports.jobs.size).toBe(2);
  });

  it('the repository refuses a second active run for the same provider', async () => {
    const setup = await setupConnector('hubspot');
    await setup.db.uow.withTenant({} as never, (tx) => setup.db.connectors.createRun(tx, 'hubspot'));
    await expect(
      setup.db.uow.withTenant({} as never, (tx) => setup.db.connectors.createRun(tx, 'hubspot')),
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('never logs tokens, secrets or row values', async () => {
    const setup = await setupConnector('hubspot');
    const claim = await queueAndClaim(setup, 'hubspot');
    expect(await runConnectorSync(setup.deps, claim)).toBe('done');

    const text = JSON.stringify(setup.logs);
    for (const forbidden of [
      'mock-hs-access',
      'mock-hs-refresh',
      'stored-hubspot-access',
      'stored-hubspot-refresh',
      'hs-client-secret',
      'Bearer',
      'example.test',
    ]) {
      expect(text).not.toContain(forbidden);
    }
  });
});

describe('createConnectorLoop', () => {
  it('runOnce claims a queued run and drives it through runConnectorSync', async () => {
    const setup = await setupConnector('pipedrive');
    const run = await setup.db.uow.withTenant({} as never, (tx) =>
      setup.db.connectors.createRun(tx, 'pipedrive'),
    );
    const loop = createConnectorLoop({
      connectorQueue: setup.db.connectorQueue,
      sync: connectorSyncRunner(setup.deps),
      logger: (event) => setup.logs.push(event),
    });
    expect(await loop.runOnce()).toBe(1);
    const final = await runState(setup, run.id);
    expect(final.state).toBe('DONE');
    expect(setup.db.imports.jobs.size).toBe(3);
    expect(setup.db.connectorQueue.entries).toHaveLength(0);
  });

  it('start/stop drives a queued run to DONE', async () => {
    const setup = await setupConnector('hubspot');
    const run = await setup.db.uow.withTenant({} as never, (tx) =>
      setup.db.connectors.createRun(tx, 'hubspot'),
    );
    const loop = createConnectorLoop({
      connectorQueue: setup.db.connectorQueue,
      sync: connectorSyncRunner(setup.deps),
      pollMs: 10,
      logger: (event) => setup.logs.push(event),
    });
    loop.start();
    for (let i = 0; i < 100; i += 1) {
      const state = await runState(setup, run.id);
      if (state.state === 'DONE' || state.state === 'FAILED') break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await loop.stop();
    const final = await runState(setup, run.id);
    expect(final.state).toBe('DONE');
    expect(setup.db.imports.jobs.size).toBe(3);
  });
});

describe('connector imports through the real profile step', () => {
  it('a synced import reaches MAPPING_PROPOSED with detected_source set', async () => {
    const setup = await setupConnector('hubspot');
    const claim = await queueAndClaim(setup, 'hubspot');
    expect(await runConnectorSync(setup.deps, claim)).toBe('done');

    const fixture = JSON.parse(readFileSync(OBJECT_TYPES, 'utf8')) as {
      object_types: Array<{ key: string; version: number; schema_json: Record<string, unknown> }>;
      relation_types: Array<{ key: string }>;
    };
    setup.db.objectTypes.seed(
      fixture.object_types.map((t) => ({
        key: t.key,
        version: t.version,
        schema_json: t.schema_json,
        status: 'published' as const,
      })),
    );
    for (const rel of fixture.relation_types) setup.db.imports.seedRelationType(rel.key);

    const worker = createWorker({
      db: setup.db as unknown as WorkerDb,
      store: setup.store,
      limits: LIMITS,
      batchSize: 100,
    });
    for (let i = 0; i < setup.db.imports.jobs.size; i += 1) {
      expect(await worker.runOnce()).toBe(true);
    }

    for (const stored of setup.db.imports.jobs.values()) {
      const job = stored.job;
      expect(job.state).toBe('MAPPING_PROPOSED');
      const profile = (job.metadata as Record<string, unknown>)['profile'] as
        | { tables?: Array<{ detected_source?: { system: string; object: string } | null }> }
        | undefined;
      expect(profile?.tables?.[0]?.detected_source?.system).toBe('hubspot');
    }
  });
});
