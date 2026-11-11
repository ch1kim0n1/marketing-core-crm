import { createHash, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { WORKSPACE_HEADER } from '../../apps/api/src/tenancy.ts';
import { identityKey } from '../../packages/domain/src/index.ts';
import {
  providerConfigFromEnv,
  type ConnectorEnvConfig,
  type ConnectorProvider,
  type ProviderRuntime,
} from '../../packages/migration-core/src/index.ts';
import { runConnectorSync } from '../../workers/import-worker/src/connectors/sync.ts';
import { startMockProvider } from '../../workers/import-worker/test/support/mock-provider.ts';
import {
  createImportHarness,
  IMPORT_ISSUER,
  type ImportHarness,
  type ImportSession,
} from './harness/imports.ts';

// M11c connectors and readiness end to end on real Postgres (contract v15):
// the OAuth dance against the conn13 mock provider, the worker sync that
// turns provider tables into normal staged imports, failure and retry
// behaviour, tenant isolation and the deterministic readiness report.
//
// The API side gets a ConnectorProvidersPort built from the real
// providerConfigFromEnv pointed at the mock through the test-only URL
// overrides (CONNECTOR_ALLOW_INSECURE=1). The worker side gets the same
// ProviderRuntime map plus runConnectorSync driven by hand through
// connectorQueue.claim, exactly like the worker loop does.

const SECRET_KEY = Buffer.alloc(32, 7).toString('base64');
const REDIRECT_URL = 'https://app.m11c.test/connect/callback';
const MOCK_CODE = 'qa-mock-auth-code';

let h: ImportHarness;
let owner: ImportSession;
let member: ImportSession;
let viewer: ImportSession;
let other: ImportSession;
let empty: ImportSession;

let mock: Awaited<ReturnType<typeof startMockProvider>>;
let envConfig: ConnectorEnvConfig;
let logChunks: string[];

// The provider port api13 injects (apps/api/src/connectors/ports.ts). Built
// here from the real provider definitions so the test exercises the same
// authorize/exchange/revoke code production uses.
interface TokenSet {
  readonly access_token: string;
  readonly refresh_token: string | null;
  readonly expires_in: number | null;
  readonly api_base: string | null;
  readonly display_name: string | null;
  readonly scopes: readonly string[];
}

interface ProviderPort {
  readonly id: ConnectorProvider;
  readonly name: string;
  readonly configured: boolean;
  authorizeUrl(input: { state: string; redirectUrl: string }): string;
  exchangeCode(input: { code: string; redirectUrl: string }): Promise<TokenSet>;
  revokeToken(input: {
    accessToken: string | null;
    refreshToken: string | null;
  }): Promise<void>;
}

interface ProvidersPort {
  get(provider: ConnectorProvider): ProviderPort | null;
  list(): readonly ProviderPort[];
}

function toPort(runtime: ProviderRuntime): ProviderPort {
  return {
    id: runtime.provider,
    name: runtime.definition.name,
    configured: runtime.configured && runtime.clientId !== null,
    authorizeUrl: ({ state, redirectUrl }) =>
      runtime.definition.authorizeUrl({
        state,
        redirectUri: redirectUrl,
        clientId: runtime.clientId ?? '',
      }),
    exchangeCode: async ({ code, redirectUrl }) => {
      const tokens = await runtime.definition.exchangeCode(fetch, {
        code,
        redirectUri: redirectUrl,
        clientId: runtime.clientId ?? '',
        clientSecret: runtime.clientSecret ?? '',
      });
      return {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_in: tokens.expires_in,
        api_base: tokens.api_base,
        display_name: tokens.display_name,
        scopes: tokens.scopes,
      };
    },
    revokeToken: async ({ accessToken, refreshToken }) => {
      await runtime.definition.revoke(fetch, {
        accessToken,
        refreshToken,
        clientId: runtime.clientId ?? '',
        clientSecret: runtime.clientSecret ?? '',
        apiBase: null,
      });
    },
  };
}

function providersPort(config: ConnectorEnvConfig): ProvidersPort {
  const ports = (Object.keys(config.providers) as ConnectorProvider[]).map((id) =>
    toPort(config.providers[id]),
  );
  return {
    get: (provider) => ports.find((port) => port.id === provider) ?? null,
    list: () => ports,
  };
}

function syncDeps() {
  return {
    db: {
      uow: h.handle.uow,
      imports: h.handle.imports,
      queue: h.handle.queue,
      connectors: h.handle.connectors,
      connectorQueue: h.handle.connectorQueue,
    },
    store: h.store,
    limits: {
      maxBytes: 50 * 1024 * 1024,
      maxDecompressedBytes: 250 * 1024 * 1024,
      maxRows: 100_000,
      maxNestingDepth: 8,
    },
    secretKey: SECRET_KEY,
    providers: envConfig.providers,
  };
}

async function drainWorker(worker: { runOnce(): Promise<boolean> }): Promise<void> {
  for (let i = 0; i < 100 && (await worker.runOnce()); i += 1) {
    /* run until the import queue is empty */
  }
}

async function claimAndRun(): Promise<string[]> {
  const claims = await h.handle.connectorQueue.claim(10, 60);
  const outcomes: string[] = [];
  for (const claim of claims) {
    outcomes.push(await runConnectorSync(syncDeps(), claim));
  }
  return outcomes;
}

function dataOf<T>(res: { json(): unknown }): T {
  return (res.json() as { data: T }).data;
}

function errorParts(res: { json(): unknown }): { code: string; message: string } {
  const error = (res.json() as { error: { code: string; message: string } }).error;
  return { code: error.code, message: error.message };
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

function callKey(
  token: string,
  method: HttpMethod,
  path: string,
  options: { workspaceId?: string; body?: unknown } = {},
) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (options.workspaceId !== undefined) headers[WORKSPACE_HEADER] = options.workspaceId;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  return h.app.inject({
    method,
    url: path,
    headers,
    ...(options.body !== undefined ? { payload: JSON.stringify(options.body) } : {}),
  });
}

// Adds a principal and membership directly, mirroring the m11b helper: the
// rows the invitation accept flow writes, resolved by the directory resolver.
async function addMember(
  s: ImportSession,
  input: { token: string; subject: string; role: string; email?: string },
): Promise<ImportSession> {
  const storedSubject = identityKey(IMPORT_ISSUER, input.subject);
  await h.db.asTenant(s.tenant.tenantId, async (client) => {
    const { rows: roleRows } = await client.query<{ id: string }>(
      'SELECT id FROM public.roles WHERE tenant_id = $1 AND name = $2',
      [s.tenant.tenantId, input.role],
    );
    const roleId = roleRows[0]?.id;
    if (roleId === undefined) throw new Error(`role ${input.role} missing`);
    await client.query(
      `INSERT INTO public.principals (tenant_id, subject, kind)
       VALUES ($1, $2, 'user') ON CONFLICT (tenant_id, subject) DO NOTHING`,
      [s.tenant.tenantId, storedSubject],
    );
    const { rows: principalRows } = await client.query<{ id: string }>(
      'SELECT id FROM public.principals WHERE tenant_id = $1 AND subject = $2',
      [s.tenant.tenantId, storedSubject],
    );
    const id = principalRows[0]?.id;
    if (id === undefined) throw new Error(`principal ${input.subject} missing after insert`);
    await client.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
      [s.tenant.tenantId, id, roleId],
    );
  });
  h.addIdentity(input.token, {
    subject: input.subject,
    ...(input.email !== undefined ? { email: input.email } : {}),
  });
  return { slug: s.slug, tenant: s.tenant, token: input.token };
}

interface ConnectorAccountData {
  readonly provider: string;
  readonly status: string;
  readonly display_name: string | null;
  readonly last_error: string | null;
}

interface ConnectorListEntry {
  readonly provider: string;
  readonly name: string;
  readonly configured: boolean;
  readonly account: ConnectorAccountData | null;
}

interface SyncRunData {
  readonly id: string;
  readonly provider: string;
  readonly state: string;
  readonly error: string | null;
  readonly tables: Record<string, { rows: number; import_id: string | null }>;
}

async function listConnectors(s: ImportSession): Promise<ConnectorListEntry[]> {
  const res = await h.call(s, 'GET', '/v1/connectors');
  expect(res.statusCode).toBe(200);
  return dataOf<ConnectorListEntry[]>(res);
}

async function accountOf(s: ImportSession, provider: string): Promise<ConnectorAccountData | null> {
  const entries = await listConnectors(s);
  return entries.find((entry) => entry.provider === provider)?.account ?? null;
}

async function authorize(s: ImportSession, provider: string) {
  return h.call(s, 'POST', `/v1/connectors/${provider}/authorize`);
}

async function callback(s: ImportSession, state: string, code = MOCK_CODE) {
  return h.call(s, 'POST', '/v1/connectors/callback', {
    body: { state, code },
  });
}

// Runs the full connect dance: authorize, pull the state out of the consent
// URL the mock produced, then post the callback like the browser redirect
// would. Returns the connected account.
async function connectAccount(
  s: ImportSession,
  provider: ConnectorProvider,
): Promise<ConnectorAccountData> {
  const auth = await authorize(s, provider);
  expect(auth.statusCode).toBe(200);
  const authorizeUrl = dataOf<{ authorize_url: string }>(auth).authorize_url;
  const state = new URL(authorizeUrl).searchParams.get('state');
  expect(state, 'authorize url carries state').toBeTruthy();
  const cb = await callback(s, state as string);
  expect(cb.statusCode).toBe(200);
  return dataOf<ConnectorAccountData>(cb);
}

async function latestRun(s: ImportSession, provider: string): Promise<SyncRunData> {
  const res = await h.call(s, 'GET', `/v1/connectors/${provider}/runs?limit=1`);
  expect(res.statusCode).toBe(200);
  const runs = dataOf<SyncRunData[]>(res);
  const run = runs[0];
  if (run === undefined) throw new Error(`no ${provider} sync runs`);
  return run;
}

async function typeIdOf(s: ImportSession, key: string): Promise<string> {
  const res = await h.call(s, 'GET', '/v1/object-types?status=published');
  expect(res.statusCode).toBe(200);
  const types = dataOf<Array<{ id: string; key: string; version: number }>>(res);
  const type = types
    .filter((entry) => entry.key === key)
    .sort((left, right) => right.version - left.version)[0];
  if (type === undefined) throw new Error(`published type ${key} missing`);
  return type.id;
}

async function createObject(
  s: ImportSession,
  typeKey: string,
  data: Record<string, unknown>,
): Promise<{ id: string; version: number }> {
  const res = await h.call(s, 'POST', '/v1/objects', {
    body: { type_id: await typeIdOf(s, typeKey), data },
    idemKey: `obj-${randomUUID()}`,
  });
  expect(res.statusCode).toBe(200);
  return dataOf<{ id: string; version: number }>(res);
}

beforeAll(async () => {
  mock = await startMockProvider();
  const base = mock.baseUrl;
  envConfig = providerConfigFromEnv({
    CONNECTOR_ALLOW_INSECURE: '1',
    WEB_PUBLIC_URL: 'https://app.m11c.test',
    CONNECTOR_REDIRECT_URL: REDIRECT_URL,
    HUBSPOT_CLIENT_ID: 'qa-hubspot-client',
    HUBSPOT_CLIENT_SECRET: 'qa-hubspot-secret',
    PIPEDRIVE_CLIENT_ID: 'qa-pipedrive-client',
    PIPEDRIVE_CLIENT_SECRET: 'qa-pipedrive-secret',
    // The mock serves the real provider paths: HubSpot token at
    // /oauth/v1/token and CRM objects at /crm/v3/objects/*, Pipedrive token
    // at /oauth/token and data at /api/v1/*.
    HUBSPOT_TOKEN_URL: `${base}/oauth/v1/token`,
    HUBSPOT_API_BASE: base,
    PIPEDRIVE_TOKEN_URL: `${base}/oauth/token`,
  });

  logChunks = [];
  const logStream = new Writable({
    write(chunk, _encoding, done) {
      logChunks.push(String(chunk));
      done();
    },
  });

  h = await createImportHarness({
    slugs: ['m11c-main', 'm11c-b', 'm11c-empty'],
    directoryResolver: true,
    crmTypes: true,
    secretKey: SECRET_KEY,
    connectorProviders: providersPort(envConfig),
    connectorConfig: { redirectUrl: REDIRECT_URL },
    logStream,
  });
  owner = h.session('m11c-main');
  other = h.session('m11c-b');
  empty = h.session('m11c-empty');
  member = await addMember(owner, {
    token: 'qat-m11c-member',
    subject: 'm11c-member',
    role: 'member',
  });
  viewer = await addMember(owner, {
    token: 'qat-m11c-viewer',
    subject: 'm11c-viewer',
    role: 'viewer',
  });
});

afterAll(async () => {
  await h.close();
  await mock.close();
});

// ---------------------------------------------------------------- connectors

describe('m11c connector oauth and sync', () => {
  it('connects HubSpot, syncs to staged imports and disconnects cleanly', async () => {
    const entries = await listConnectors(owner);
    expect(entries.map((entry) => entry.provider).sort()).toEqual(['hubspot', 'pipedrive']);
    expect(entries.every((entry) => entry.configured)).toBe(true);
    expect(entries.every((entry) => entry.account === null)).toBe(true);

    const account = await connectAccount(owner, 'hubspot');
    expect(account.provider).toBe('hubspot');
    expect(account.status).toBe('connected');
    expect(JSON.stringify(account)).not.toContain('token');

    // The stored row holds sealed values only; plaintext never appears.
    const { rows } = await h.db.admin.query<{
      access_token_sealed: string;
      refresh_token_sealed: string | null;
    }>(
      `SELECT access_token_sealed, refresh_token_sealed
       FROM public.connector_accounts WHERE tenant_id = $1 AND provider = 'hubspot'`,
      [owner.tenant.tenantId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.access_token_sealed).toBeTruthy();
    expect(JSON.stringify(rows[0])).not.toMatch(/mock-(hs|pd)-(access|refresh)/);

    const sync = await h.call(owner, 'POST', '/v1/connectors/hubspot/sync', { idemKey: `k-${randomUUID()}` });
    expect(sync.statusCode).toBe(202);
    const queued = dataOf<SyncRunData>(sync);
    expect(queued.state).toBe('QUEUED');

    const second = await h.call(owner, 'POST', '/v1/connectors/hubspot/sync', { idemKey: `k-${randomUUID()}` });
    expect(second.statusCode).toBe(409);
    expect(errorParts(second).code).toBe('CONFLICT');

    const outcomes = await claimAndRun();
    expect(outcomes).toContain('done');

    const run = await latestRun(owner, 'hubspot');
    expect(run.state).toBe('DONE');
    expect(Object.keys(run.tables).sort()).toEqual(['companies', 'contacts', 'deals']);
    for (const table of Object.values(run.tables)) {
      expect(table.rows).toBeGreaterThan(0);
      expect(table.import_id).toBeTruthy();
    }

    // The imports are normal staged imports the regular worker profiles.
    await drainWorker(h.worker);
    const firstImport = run.tables.contacts?.import_id;
    expect(firstImport).toBeTruthy();
    const profile = await h.call(owner, 'GET', `/v1/imports/${firstImport}/profile`);
    expect(profile.statusCode).toBe(200);
    const profileData = dataOf<{ tables: Array<{ detected_source?: { system: string; object: string } | null }> }>(profile);
    expect(profileData.tables[0]?.detected_source?.system).toBe('hubspot');
    expect(profileData.tables[0]?.detected_source?.object).toBe('contacts');

    const disconnect = await h.call(owner, 'DELETE', '/v1/connectors/hubspot');
    expect(disconnect.statusCode).toBe(200);
    const disc = dataOf<{ disconnected: boolean; revoked_at_provider: boolean }>(disconnect);
    expect(disc.disconnected).toBe(true);
    expect(disc.revoked_at_provider).toBe(true);
    const gone = await accountOf(owner, 'hubspot');
    expect(gone === null || gone.status === 'disconnected').toBe(true);

    const after = await h.call(owner, 'POST', '/v1/connectors/hubspot/sync', { idemKey: `k-${randomUUID()}` });
    expect(after.statusCode).toBe(404);
    expect(errorParts(after).code).toBe('NOT_FOUND');
  });

  it('connects Pipedrive and produces pipedrive-detected imports', async () => {
    const account = await connectAccount(owner, 'pipedrive');
    expect(account.provider).toBe('pipedrive');
    expect(account.status).toBe('connected');

    const sync = await h.call(owner, 'POST', '/v1/connectors/pipedrive/sync', { idemKey: `k-${randomUUID()}` });
    expect(sync.statusCode).toBe(202);
    const outcomes = await claimAndRun();
    expect(outcomes).toContain('done');

    const run = await latestRun(owner, 'pipedrive');
    expect(run.state).toBe('DONE');
    expect(Object.keys(run.tables).sort()).toEqual(['deals', 'organizations', 'persons']);

    await drainWorker(h.worker);
    const importId = run.tables.persons?.import_id;
    expect(importId).toBeTruthy();
    const profile = await h.call(owner, 'GET', `/v1/imports/${importId}/profile`);
    expect(profile.statusCode).toBe(200);
    const profileData = dataOf<{ tables: Array<{ detected_source?: { system: string; object: string } | null }> }>(profile);
    expect(profileData.tables[0]?.detected_source?.system).toBe('pipedrive');
    expect(profileData.tables[0]?.detected_source?.object).toBe('persons');
  });

  it('refuses members on connect routes and keys on managed routes', async () => {
    const memberAuth = await authorize(member, 'hubspot');
    expect(memberAuth.statusCode).toBe(403);
    expect(errorParts(memberAuth).code).toBe('FORBIDDEN');

    const memberCb = await callback(member, 'whatever-state-0123456789');
    expect(memberCb.statusCode).toBe(403);

    const keyRes = await h.call(owner, 'POST', '/v1/api-keys', {
      body: { name: 'm11c key', scope: 'write' },
    });
    expect(keyRes.statusCode).toBe(201);
    const key = dataOf<{ secret: string }>(keyRes).secret;

    const keyAuth = await callKey(key, 'POST', '/v1/connectors/hubspot/authorize', {
      workspaceId: owner.tenant.tenantId,
    });
    expect(keyAuth.statusCode).toBe(403);
    expect(errorParts(keyAuth).message).toContain('API keys');

    const keyCb = await callKey(key, 'POST', '/v1/connectors/callback', {
      workspaceId: owner.tenant.tenantId,
      body: { state: 'x', code: 'y' },
    });
    expect(keyCb.statusCode).toBe(403);

    const keyDisc = await callKey(key, 'DELETE', '/v1/connectors/hubspot', {
      workspaceId: owner.tenant.tenantId,
    });
    expect(keyDisc.statusCode).toBe(403);
  });

  it('rejects reused, foreign and expired oauth states with the same 400', async () => {
    const auth = await authorize(owner, 'pipedrive');
    expect(auth.statusCode).toBe(200);
    const state = new URL(dataOf<{ authorize_url: string }>(auth).authorize_url)
      .searchParams.get('state') as string;

    // First use succeeds only if the account was disconnected; pipedrive is
    // still connected from the earlier test so callback upserts again, which
    // is allowed. Consume once, then reuse must fail.
    const first = await callback(owner, state);
    expect(first.statusCode).toBe(200);
    const reuse = await callback(owner, state);
    expect(reuse.statusCode).toBe(400);
    expect(errorParts(reuse).message).toBe('This connection link is not valid or has expired.');

    // A state minted for the member cannot be consumed by the owner flow
    // rules: member lacks workspace:admin so authorize fails; instead check a
    // state hash that belongs to another tenant is invisible (foreign).
    const foreign = await callback(other, state);
    expect(foreign.statusCode).toBe(400);
    expect(errorParts(foreign).message).toBe('This connection link is not valid or has expired.');

    // Expired state: age the row through the migrator connection.
    const auth2 = await authorize(owner, 'pipedrive');
    const state2 = new URL(dataOf<{ authorize_url: string }>(auth2).authorize_url)
      .searchParams.get('state') as string;
    const hash = createHash('sha256').update(state2, 'utf8').digest('hex');
    await h.db.admin.query(
      `UPDATE public.connector_oauth_states SET expires_at = now() - interval '1 minute'
       WHERE state_sha256 = $1`,
      [hash],
    );
    const expired = await callback(owner, state2);
    expect(expired.statusCode).toBe(400);
    expect(errorParts(expired).message).toBe('This connection link is not valid or has expired.');
  });

  it('fails a run on provider 401, marks the account error and recovers on reconnect', async () => {
    // Reconnect hubspot first (it was disconnected above).
    await connectAccount(owner, 'hubspot');
    mock.setBehavior('unauthorized');
    try {
      const sync = await h.call(owner, 'POST', '/v1/connectors/hubspot/sync', { idemKey: `k-${randomUUID()}` });
      expect(sync.statusCode).toBe(202);
      const outcomes = await claimAndRun();
      expect(outcomes).toContain('failed');
    } finally {
      mock.setBehavior('ok');
    }

    const run = await latestRun(owner, 'hubspot');
    expect(run.state).toBe('FAILED');
    expect(run.error).toBe('The provider rejected the saved connection. Reconnect it.');
    const account = await accountOf(owner, 'hubspot');
    expect(account?.status).toBe('error');
    expect(account?.last_error).toBe('The provider rejected the saved connection. Reconnect it.');

    // Reconnect clears the error state.
    await connectAccount(owner, 'hubspot');
    const healed = await accountOf(owner, 'hubspot');
    expect(healed?.status).toBe('connected');
    expect(healed?.last_error).toBeNull();
  });

  it('retries a 429 instead of failing the run', async () => {
    mock.setBehavior('rate_limited');
    let outcome: string;
    try {
      const sync = await h.call(owner, 'POST', '/v1/connectors/pipedrive/sync', { idemKey: `k-${randomUUID()}` });
      expect(sync.statusCode).toBe(202);
      outcome = (await claimAndRun())[0] ?? 'missing';
    } finally {
      mock.setBehavior('ok');
    }
    expect(outcome).toBe('retry');
    const run = await latestRun(owner, 'pipedrive');
    expect(['QUEUED', 'RUNNING']).toContain(run.state);
  });

  it('keeps tenant B blind to tenant A connector state', async () => {
    const entries = await listConnectors(other);
    expect(entries.every((entry) => entry.account === null)).toBe(true);
    const runs = await h.call(other, 'GET', '/v1/connectors/hubspot/runs');
    expect(runs.statusCode).toBe(200);
    expect(dataOf<SyncRunData[]>(runs)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- readiness

interface ReadinessMetric {
  readonly key: string;
  readonly label: string;
  readonly value: number | null;
  readonly level: number | null;
}

interface ReadinessArea {
  readonly key: string;
  readonly level: number | null;
  readonly recommendation: string;
  readonly summary: string;
  readonly metrics: readonly ReadinessMetric[];
}

interface ReadinessReport {
  readonly generated_at: string;
  readonly overall_level: number | null;
  readonly overall_label: string;
  readonly areas: readonly ReadinessArea[];
  readonly history: ReadonlyArray<{ id: string; overall_level: number | null }>;
}

const AREA_KEYS = [
  'data_quality',
  'pipeline_hygiene',
  'relationships',
  'freshness',
  'access',
  'ai_readiness',
] as const;

async function readiness(s: ImportSession): Promise<ReadinessReport> {
  const res = await h.call(s, 'GET', '/v1/diagnostics/readiness');
  expect(res.statusCode).toBe(200);
  return dataOf<ReadinessReport>(res);
}

function areaOf(report: ReadinessReport, key: string): ReadinessArea {
  const area = report.areas.find((entry) => entry.key === key);
  if (area === undefined) throw new Error(`readiness area ${key} missing`);
  return area;
}

function metricOf(area: ReadinessArea, key: string): ReadinessMetric {
  const metric = area.metrics.find((entry) => entry.key === key);
  if (metric === undefined) throw new Error(`metric ${key} missing in ${area.key}`);
  return metric;
}

let readinessKey = '';

async function seedReadinessTenant(): Promise<void> {
  // Ten contacts: 8 named, 7 with email, 1 invalid email, 1 duplicate pair
  // differing only by case. One company linked to two contacts; three open
  // deals (one stale), two final-stage deals.
  const pipeline = await h.call(owner, 'POST', '/v1/crm/pipelines', {
    body: {
      name: 'Readiness Pipeline',
      stages: [
        { key: 'new', name: 'New', position: 0 },
        { key: 'qualified', name: 'Qualified', position: 1 },
        { key: 'won', name: 'Won', position: 2 },
        { key: 'lost', name: 'Lost', position: 3 },
      ],
    },
    idemKey: `pipe-${randomUUID()}`,
  });
  expect(pipeline.statusCode).toBe(200);

  const company = await createObject(owner, 'company', { name: 'Readiness Co' });
  const contacts: string[] = [];
  for (let index = 0; index < 10; index += 1) {
    // The contact type requires a name, so "no name" is a blank one (whitespace only), which the
    // readiness rules count as missing.
    const data: Record<string, unknown> = { name: index < 8 ? `Readiness Person ${index}` : '   ' };
    if (index < 7) data.email = `person${index}@example.test`;
    if (index === 6) data.email = 'not-an-email';
    if (index === 8 || index === 9) data.email = `DUP@Example.test`;
    const contact = await createObject(owner, 'contact', data);
    contacts.push(contact.id);
  }

  // contact_company runs contact -> company (same direction seed-demo uses).
  const { rows: relRows } = await h.db.admin.query<{ id: string }>(
    `SELECT id FROM public.relation_types
     WHERE tenant_id = $1 AND key = 'contact_company'`,
    [owner.tenant.tenantId],
  );
  const contactCompany = relRows[0];
  if (contactCompany !== undefined) {
    for (const contactId of contacts.slice(0, 2)) {
      const rel = await h.call(owner, 'POST', '/v1/relations', {
        idemKey: `rel-${randomUUID()}`,
        body: {
          relation_type_id: contactCompany.id,
          source_id: contactId,
          target_id: company.id,
        },
      });
      expect(rel.statusCode).toBe(200);
    }
  } else {
    throw new Error('contact_company relation type missing');
  }

  // Deals: two open fresh, one open stale, one won, one lost.
  const deals = [
    { title: 'Open Fresh', stage: 'new', amount_minor: 10_000, expected_close: '2030-01-01' },
    { title: 'Open No Amount', stage: 'qualified', expected_close: '2030-02-01' },
    { title: 'Open Stale', stage: 'new' },
    { title: 'Won Deal', stage: 'won', amount_minor: 20_000 },
    { title: 'Lost Deal', stage: 'lost' },
  ];
  const dealIds: string[] = [];
  for (const deal of deals) {
    const created = await createObject(owner, 'deal', {
      ...deal,
      currency: 'USD',
    });
    dealIds.push(created.id);
  }
  // Age the third deal past the 30 day staleness window through the admin
  // connection, like the contract describes for fixtures.
  await h.db.admin.query(
    `UPDATE public.objects SET updated_at = now() - interval '40 days' WHERE id = $1`,
    [dealIds[2]],
  );

  // One idle API key for the access metrics; it is used later in this file
  // for the read-key check, after the metric assertions.
  const keyRes = await h.call(owner, 'POST', '/v1/api-keys', {
    body: { name: 'readiness read key', scope: 'read' },
  });
  expect(keyRes.statusCode).toBe(201);
  readinessKey = dataOf<{ secret: string }>(keyRes).secret;
}

describe('m11c readiness report', () => {
  it('scores a seeded tenant with exact contract values', async () => {
    await seedReadinessTenant();
    const report = await readiness(owner);

    expect(report.areas.map((area) => area.key)).toEqual([...AREA_KEYS]);

    const dataQuality = areaOf(report, 'data_quality');
    // contacts: total 10, with_email 9 (indexes 0-6 plus the dup pair),
    // valid 8 (index 6 is 'not-an-email'), with_name 8, duplicate groups 1.
    expect(metricOf(dataQuality, 'contacts_with_email').value).toBe(90);
    expect(metricOf(dataQuality, 'emails_valid').value).toBeCloseTo(88.9, 1);
    expect(metricOf(dataQuality, 'contacts_with_name').value).toBe(80);
    expect(metricOf(dataQuality, 'duplicate_emails').value).toBe(20);
    expect(dataQuality.level).toBe(3);
    expect(dataQuality.recommendation).toBe('next');

    const pipeline = areaOf(report, 'pipeline_hygiene');
    // Open deals = 3 (new, qualified, stale-new). Amount on 1, close date on
    // 2, stale on 1.
    expect(metricOf(pipeline, 'deals_have_amount').value).toBeCloseTo(33.3, 1);
    expect(metricOf(pipeline, 'deals_have_close_date').value).toBeCloseTo(66.7, 1);
    expect(metricOf(pipeline, 'stale_open_deals').value).toBeCloseTo(33.3, 1);
    expect(pipeline.level).toBe(1);
    expect(pipeline.recommendation).toBe('fix_now');

    const relationships = areaOf(report, 'relationships');
    // 2 of 10 contacts linked; deals have no contact links.
    expect(metricOf(relationships, 'contacts_with_company').value).toBe(20);
    expect(metricOf(relationships, 'deals_with_contact').value).toBe(0);
    expect(relationships.level).toBe(1);

    const freshness = areaOf(report, 'freshness');
    // Every record was touched inside 90 days (the stale deal is 40 days).
    expect(metricOf(freshness, 'records_touched_90d').value).toBe(100);
    expect(freshness.level).toBe(5);

    const access = areaOf(report, 'access');
    // Members: owner (manager), member, viewer -> 3 members, 1 manager.
    expect(metricOf(access, 'managers').value).toBe(1);
    expect(metricOf(access, 'expired_invitations').value).toBe(0);
    expect(metricOf(access, 'idle_api_keys').value).toBe(1);
    expect(access.level).toBe(3);

    const ai = areaOf(report, 'ai_readiness');
    // contacts ready = name and email (7); deals ready = title and amount
    // (2 of 5) -> 9 of 15 records = 60 percent.
    expect(metricOf(ai, 'records_ready_for_questions').value).toBe(60);
    expect(metricOf(ai, 'plans_waiting').value).toBe(0);
    expect(ai.level).toBe(3);

    // Floor of the mean of the six area levels: (3+1+1+5+3+3)/6 = 2.67.
    expect(report.overall_level).toBe(2);
    expect(report.overall_label).toBe('Fragile');
    for (const area of report.areas) {
      expect(area.recommendation).toMatch(/fix_now|next|leave|no_data/);
    }
  });

  it('reports no_data for the record areas of an empty tenant', async () => {
    const report = await readiness(empty);
    // No contacts, deals or records: the four data areas have nothing to score.
    for (const key of ['data_quality', 'pipeline_hygiene', 'relationships', 'freshness']) {
      const area = areaOf(report, key);
      expect(area.level).toBeNull();
      expect(area.recommendation).toBe('no_data');
      for (const metric of area.metrics) {
        expect(metric.value).toBeNull();
        expect(metric.level).toBeNull();
      }
    }
    // Access and plan counts always have values: one owner (level 2), nothing expired or idle (5, 5) gives 4;
    // no waiting plans gives AI readiness 5; overall is floor((4 + 5) / 2) = 4.
    expect(areaOf(report, 'access').level).toBe(4);
    expect(areaOf(report, 'ai_readiness').level).toBe(5);
    expect(report.overall_level).toBe(4);
    expect(report.overall_label).toBe('Solid');
  });

  it('saves snapshots newest first and enforces roles', async () => {
    const first = await h.call(owner, 'POST', '/v1/diagnostics/readiness/snapshots');
    expect(first.statusCode).toBe(200);
    const firstSnap = dataOf<{ id: string; overall_level: number | null }>(first);
    expect(firstSnap.overall_level).not.toBeNull();

    const second = await h.call(owner, 'POST', '/v1/diagnostics/readiness/snapshots');
    expect(second.statusCode).toBe(200);
    const secondSnap = dataOf<{ id: string }>(second);

    const report = await readiness(owner);
    expect(report.history.length).toBeGreaterThanOrEqual(2);
    // Newest first; created_at ties break on id, so compare the pair as a set.
    const topTwo = report.history.slice(0, 2).map((entry) => entry.id).sort();
    expect(topTwo).toEqual([firstSnap.id, secondSnap.id].sort());

    // A viewer can read but cannot save (audit:read required).
    const viewerRead = await h.call(viewer, 'GET', '/v1/diagnostics/readiness');
    expect(viewerRead.statusCode).toBe(200);
    const viewerSave = await h.call(viewer, 'POST', '/v1/diagnostics/readiness/snapshots');
    expect(viewerSave.statusCode).toBe(403);

    // A read-scope API key can read readiness.
    const keyRead = await callKey(readinessKey, 'GET', '/v1/diagnostics/readiness', {
      workspaceId: owner.tenant.tenantId,
    });
    expect(keyRead.statusCode).toBe(200);
    expect(dataOf<ReadinessReport>(keyRead).areas).toHaveLength(6);
  });
});

// The log stream must never carry tokens, codes or state values.
describe('m11c log hygiene', () => {
  it('keeps secrets out of captured API logs', () => {
    const all = logChunks.join('');
    expect(all).not.toContain(MOCK_CODE);
    expect(all).not.toMatch(/mock-(hs|pd)-(access|refresh)/);
    expect(all).not.toContain('qa-hubspot-secret');
    expect(all).not.toContain('qa-pipedrive-secret');
    expect(all).not.toContain('access_token');
  });
});
