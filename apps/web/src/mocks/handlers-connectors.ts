import { http, HttpResponse, type RequestHandler } from 'msw';

import type { components } from '@bc/contracts';

import { MOCK_CURRENT_PRINCIPAL_ID } from '../lib/record/types.ts';
import { mockCreateConnectorImport } from './handlers.ts';

// Mock handlers for the M11c connector surface (contract v15). State is kept
// per workspace in sessionStorage like the other mock stores.
//
// The authorize endpoint returns a link straight back to
// /connect/callback?code=mock-code&state=<state>, so the whole connect flow
// runs against the mock without a real provider. A sync run moves
// QUEUED -> RUNNING -> DONE over a few GET /runs polls and creates one
// COMPLETE import per table, like the worker does.

type Schema = components['schemas'];
type ConnectorProvider = 'hubspot' | 'pipedrive';
type ConnectorAccount = Schema['ConnectorAccount'];
type ConnectorSyncRun = Schema['ConnectorSyncRun'];

const STORE_KEY = 'bc-mock-connectors-v1';
const STATE_TTL_MS = 10 * 60 * 1000;
const FORBIDDEN_WORKSPACE_ID = '00000000-0000-4000-8000-0000000000ff';

const PROVIDERS: readonly ConnectorProvider[] = ['hubspot', 'pipedrive'];

const PROVIDER_NAMES: Record<ConnectorProvider, string> = {
  hubspot: 'HubSpot',
  pipedrive: 'Pipedrive',
};

const PROVIDER_SCOPES: Record<ConnectorProvider, string[]> = {
  hubspot: ['crm.objects.contacts.read', 'crm.objects.companies.read', 'crm.objects.deals.read'],
  pipedrive: ['contacts:read', 'organizations:read', 'deals:read'],
};

// Table -> the fixture the finished import points at, like the worker writing
// the provider's own export layout.
const TABLE_FIXTURES: Record<string, { fixtureKey: string; rows: number }> = {
  contacts: { fixtureKey: 'f01_contacts.csv', rows: 2 },
  companies: { fixtureKey: 'f02_companies.csv', rows: 2 },
  deals: { fixtureKey: 'generic-csv', rows: 3 },
};

type StoredState = {
  state: string;
  provider: ConnectorProvider;
  workspace: string;
  expires_at: string;
  used_at: string | null;
};

type StoredRun = ConnectorSyncRun & { workspace?: string };

type ConnectorStore = {
  accounts: Record<string, Partial<Record<ConnectorProvider, ConnectorAccount>>>;
  states: StoredState[];
  runs: StoredRun[];
};

function emptyStore(): ConnectorStore {
  return { accounts: {}, states: [], runs: [] };
}

const memoryStores = new Map<string, unknown>();

function loadStore<T>(key: string, fallback: T): T {
  if (typeof sessionStorage !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(key);
      if (raw !== null) return JSON.parse(raw) as T;
    } catch {
      // Corrupt or blocked storage: use the in-memory copy.
    }
  }
  return (memoryStores.get(key) as T | undefined) ?? fallback;
}

function saveStore<T>(key: string, value: T): void {
  memoryStores.set(key, value);
  if (typeof sessionStorage !== 'undefined') {
    try {
      sessionStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Storage blocked; the in-memory copy is enough for this session.
    }
  }
}

function store(): ConnectorStore {
  const loaded = loadStore<ConnectorStore>(STORE_KEY, emptyStore());
  if (!loaded.accounts || typeof loaded.accounts !== 'object') loaded.accounts = {};
  if (!Array.isArray(loaded.states)) loaded.states = [];
  if (!Array.isArray(loaded.runs)) loaded.runs = [];
  return loaded;
}

function saveStoreAll(value: ConnectorStore): void {
  saveStore(STORE_KEY, value);
}

export function resetConnectorMocks(): void {
  saveStore(STORE_KEY, emptyStore());
}

// ------------------------------------------------------------------ helpers

function requestId(): string {
  return crypto.randomUUID();
}

function respond(body: unknown, status = 200) {
  return HttpResponse.json(body as Record<string, unknown>, {
    status,
    headers: { 'X-Request-ID': requestId() },
  });
}

function ok(data: unknown, status = 200) {
  return respond({ data, meta: { request_id: requestId() } }, status);
}

function errorBody(code: string, message: string, status: number) {
  return respond({ error: { code, message, request_id: requestId() } }, status);
}

function workspaceGate(request: Request): { workspace: string } | { error: ReturnType<typeof respond> } {
  const workspace = request.headers.get('X-Workspace-ID');
  if (!workspace) {
    return { error: errorBody('VALIDATION_ERROR', 'Missing X-Workspace-ID header.', 400) };
  }
  if (workspace === FORBIDDEN_WORKSPACE_ID) {
    return { error: errorBody('FORBIDDEN', 'You do not have access to this workspace.', 403) };
  }
  return { workspace };
}

function providerFrom(request: Request): ConnectorProvider | null {
  const segments = new URL(request.url).pathname.split('/').filter(Boolean);
  const provider = segments[2];
  return provider === 'hubspot' || provider === 'pipedrive' ? provider : null;
}

function accountOf(workspace: string, provider: ConnectorProvider): ConnectorAccount | null {
  return store().accounts[workspace]?.[provider] ?? null;
}

function saveAccount(workspace: string, provider: ConnectorProvider, account: ConnectorAccount): void {
  const data = store();
  data.accounts[workspace] = { ...(data.accounts[workspace] ?? {}), [provider]: account };
  saveStoreAll(data);
}

function isActive(run: StoredRun): boolean {
  return run.state === 'QUEUED' || run.state === 'RUNNING';
}

function runView(run: StoredRun): ConnectorSyncRun {
  const { workspace: _workspace, ...rest } = run;
  void _workspace;
  return rest;
}

// Moves every active run of this provider one step forward, like the mock
// worker: QUEUED -> RUNNING -> DONE. A finished run creates one COMPLETE
// import per table and stamps the account's last sync fields.
function advanceRuns(workspace: string, provider: ConnectorProvider): void {
  const data = store();
  let changed = false;
  const date = new Date().toISOString().slice(0, 10);
  for (const run of data.runs) {
    if (run.workspace !== workspace || run.provider !== provider || !isActive(run)) continue;
    changed = true;
    if (run.state === 'QUEUED') {
      run.state = 'RUNNING';
      run.started_at = new Date().toISOString();
      continue;
    }
    // RUNNING -> DONE with one import per table.
    const tables: ConnectorSyncRun['tables'] = {};
    for (const [table, fixture] of Object.entries(TABLE_FIXTURES)) {
      tables[table] = {
        rows: fixture.rows,
        import_id: mockCreateConnectorImport(
          workspace,
          `${provider}-${table}-${date}.csv`,
          fixture.fixtureKey,
        ),
      };
    }
    run.state = 'DONE';
    run.finished_at = new Date().toISOString();
    run.tables = tables;
    run.error = null;
    const account = data.accounts[workspace]?.[provider];
    if (account) {
      account.last_sync_at = run.finished_at;
      account.last_sync_status = 'DONE';
      account.last_error = null;
    }
  }
  if (changed) saveStoreAll(data);
}

function newStateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let out = '';
  for (const byte of bytes) out += alphabet[byte % 64] ?? '';
  return out;
}

// ------------------------------------------------------------------ routes

export const connectorHandlers: RequestHandler[] = [
  http.get(/\/v1\/connectors$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const data = store();
    const providers = PROVIDERS.map((provider) => ({
      provider,
      name: PROVIDER_NAMES[provider],
      configured: true,
      account: data.accounts[gate.workspace]?.[provider] ?? null,
    }));
    return ok(providers);
  }),

  http.post(/\/v1\/connectors\/[^/]+\/authorize$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const provider = providerFrom(request);
    if (!provider) return errorBody('NOT_FOUND', 'Unknown provider.', 404);
    const state = newStateToken();
    const data = store();
    data.states.push({
      state,
      provider,
      workspace: gate.workspace,
      expires_at: new Date(Date.now() + STATE_TTL_MS).toISOString(),
      used_at: null,
    });
    saveStoreAll(data);
    const origin = new URL(request.url).origin;
    return ok({
      authorize_url: `${origin}/connect/callback?code=mock-code&state=${encodeURIComponent(state)}`,
    });
  }),

  http.post(/\/v1\/connectors\/callback$/, async ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const invalid = () =>
      errorBody('VALIDATION_ERROR', 'This connection link is not valid or has expired.', 400);
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const state = typeof body?.state === 'string' ? body.state : '';
    const code = typeof body?.code === 'string' ? body.code : '';
    if (state === '' || code === '') return invalid();
    const data = store();
    const entry = data.states.find((item) => item.state === state);
    const now = Date.now();
    if (
      !entry ||
      entry.used_at !== null ||
      entry.workspace !== gate.workspace ||
      Date.parse(entry.expires_at) <= now
    ) {
      return invalid();
    }
    entry.used_at = new Date(now).toISOString();
    saveStoreAll(data);
    const account: ConnectorAccount = {
      provider: entry.provider,
      status: 'connected',
      display_name: `${PROVIDER_NAMES[entry.provider]} example workspace`,
      scopes: [...PROVIDER_SCOPES[entry.provider]],
      connected_by: MOCK_CURRENT_PRINCIPAL_ID,
      connected_at: new Date(now).toISOString(),
      last_sync_at: null,
      last_sync_status: null,
      last_error: null,
    };
    saveAccount(gate.workspace, entry.provider, account);
    return ok(account);
  }),

  http.delete(/\/v1\/connectors\/[^/]+$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const provider = providerFrom(request);
    if (!provider) return errorBody('NOT_FOUND', 'Unknown provider.', 404);
    const data = store();
    const accounts = data.accounts[gate.workspace];
    if (accounts?.[provider]) {
      delete accounts[provider];
      saveStoreAll(data);
    }
    return ok({ provider, disconnected: true, revoked_at_provider: true });
  }),

  http.post(/\/v1\/connectors\/[^/]+\/sync$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    if (!request.headers.get('Idempotency-Key')) {
      return errorBody('VALIDATION_ERROR', 'Missing Idempotency-Key header.', 400);
    }
    const provider = providerFrom(request);
    if (!provider) return errorBody('NOT_FOUND', 'Unknown provider.', 404);
    if (!accountOf(gate.workspace, provider)) {
      return errorBody('NOT_FOUND', 'No connected account for this provider.', 404);
    }
    const data = store();
    if (data.runs.some((run) => run.workspace === gate.workspace && run.provider === provider && isActive(run))) {
      return errorBody('CONFLICT', 'A sync is already running for this provider.', 409);
    }
    const now = new Date().toISOString();
    const run: StoredRun = {
      id: crypto.randomUUID(),
      provider,
      state: 'QUEUED',
      requested_by: MOCK_CURRENT_PRINCIPAL_ID,
      created_at: now,
      started_at: null,
      finished_at: null,
      tables: {},
      error: null,
      workspace: gate.workspace,
    };
    data.runs.unshift(run);
    saveStoreAll(data);
    return ok(runView(run), 202);
  }),

  http.get(/\/v1\/connectors\/[^/]+\/runs$/, ({ request }) => {
    const gate = workspaceGate(request);
    if ('error' in gate) return gate.error;
    const provider = providerFrom(request);
    if (!provider) return errorBody('NOT_FOUND', 'Unknown provider.', 404);
    advanceRuns(gate.workspace, provider);
    const limitParam = Number(new URL(request.url).searchParams.get('limit') ?? '');
    const limit = Number.isInteger(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 20;
    const runs = store()
      .runs.filter((run) => run.workspace === gate.workspace && run.provider === provider)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .slice(0, limit)
      .map(runView);
    return ok(runs);
  }),
];
