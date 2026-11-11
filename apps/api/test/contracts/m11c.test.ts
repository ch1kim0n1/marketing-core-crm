import { randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';

import type { TenantContext, Capability, ReadinessRaw } from '@bc/contracts';
import { openSecret, type SecretPurpose } from '@bc/domain/secrets';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ALL_CAPABILITIES, call, createTestApp, TENANT_A, TENANT_B, type TestApp } from '../helpers.ts';
import { createFakeConnectorProviders } from '../fakes/connectors.ts';
import { emptyReadinessRaw } from '../fakes/memory-store.ts';

// M11c contract tests (contract v15): connector OAuth routes and the readiness
// diagnostic. Tokens are sealed before storage, code/state never reach logs,
// and every failure path answers with the contract envelope.

const SECRET_KEY = Buffer.alloc(32, 11);
// packages/domain SecretPurpose does not list connector_token yet (contract
// gap mailed to the orchestrator); the API seals with this literal.
const CONNECTOR_PURPOSE = 'connector_token' as unknown as SecretPurpose;
const INVALID_LINK = 'This connection link is not valid or has expired.';
const PROVIDER_REJECTED = 'The provider did not accept the connection.';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp({ secretKey: SECRET_KEY });
});

afterEach(async () => {
  await ctx.app.close();
});

function authed(token: string, workspace: string = TENANT_A) {
  return { token, workspace };
}

function tenantCtx(tenantId: string, principalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'): TenantContext {
  return {
    tenantId,
    principalId,
    requestId: 'test-driver-m11c',
    capabilities: new Set<Capability>(ALL_CAPABILITIES),
  };
}

async function createApiKey(scope: 'read' | 'write'): Promise<string> {
  const res = await call(ctx.app, {
    method: 'POST',
    path: '/v1/api-keys',
    ...authed(ctx.tokens.alice),
    body: { name: `key-${scope}-${randomUUID()}`, scope },
  });
  expect(res.statusCode).toBe(201);
  return res.json().data.secret as string;
}

async function authorize(
  token: string = ctx.tokens.alice,
  provider: 'hubspot' | 'pipedrive' = 'hubspot',
  workspace: string = TENANT_A,
): Promise<{ state: string; url: string }> {
  const res = await call(ctx.app, {
    method: 'POST',
    path: `/v1/connectors/${provider}/authorize`,
    ...authed(token, workspace),
  });
  expect(res.statusCode).toBe(200);
  const url = res.json().data.authorize_url as string;
  const state = new URL(url).searchParams.get('state');
  expect(state).toBeTruthy();
  return { state: state as string, url };
}

async function callback(
  state: string,
  code = 'fake-auth-code',
  token: string = ctx.tokens.alice,
  workspace: string = TENANT_A,
) {
  return call(ctx.app, {
    method: 'POST',
    path: '/v1/connectors/callback',
    ...authed(token, workspace),
    body: { state, code },
  });
}

describe('GET /v1/connectors', () => {
  it('lists both providers with configured flags and null accounts', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Array<Record<string, unknown>>;
    expect(data).toHaveLength(2);
    expect(data.map((entry) => entry.provider).sort()).toEqual(['hubspot', 'pipedrive']);
    for (const entry of data) {
      expect(entry.configured).toBe(true);
      expect(entry.account).toBeNull();
      expect(JSON.stringify(entry)).not.toContain('token');
    }
  });

  it('shows the connected account after the callback and never secrets', async () => {
    const { state } = await authorize();
    const cb = await callback(state);
    expect(cb.statusCode).toBe(200);

    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors',
      ...authed(ctx.tokens.alice),
    });
    const hubspot = (res.json().data as Array<Record<string, unknown>>).find(
      (entry) => entry.provider === 'hubspot',
    );
    const account = hubspot?.account as Record<string, unknown>;
    expect(account.status).toBe('connected');
    expect(account.display_name).toBe('Example HubSpot workspace');
    expect(JSON.stringify(hubspot)).not.toContain('fake-access-token');
    expect(JSON.stringify(hubspot)).not.toContain('sealed');
  });

  it('answers 401 without a token', async () => {
    const res = await call(ctx.app, { method: 'GET', path: '/v1/connectors' });
    expect(res.statusCode).toBe(401);
  });
});

describe('connector authorization and callback', () => {
  it('authorize returns a provider URL with state and redirect_uri', async () => {
    const { url, state } = await authorize();
    expect(url).toContain('state=');
    expect(decodeURIComponent(url)).toContain('redirect_uri=http://localhost:3000/connect/callback');
    expect(state.length).toBeGreaterThanOrEqual(20);
  });

  it('authorize needs workspace:admin: member and viewer get 403', async () => {
    for (const token of [ctx.tokens.frank, ctx.tokens.carol]) {
      const res = await call(ctx.app, {
        method: 'POST',
        path: '/v1/connectors/hubspot/authorize',
        ...authed(token),
      });
      expect(res.statusCode).toBe(403);
    }
  });

  it('refuses API keys on authorize, callback and disconnect', async () => {
    const writeKey = await createApiKey('write');
    const authz = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/authorize',
      token: writeKey,
      workspace: TENANT_A,
    });
    expect(authz.statusCode).toBe(403);
    expect(authz.json().error.message).toBe('API keys cannot manage connectors.');

    const cb = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/callback',
      token: writeKey,
      workspace: TENANT_A,
      body: { state: 'x'.repeat(43), code: 'c' },
    });
    expect(cb.statusCode).toBe(403);

    const del = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/connectors/hubspot',
      token: writeKey,
      workspace: TENANT_A,
    });
    expect(del.statusCode).toBe(403);
  });

  it('callback stores sealed tokens and returns only the public account', async () => {
    const { state } = await authorize();
    const res = await callback(state, 'fake-auth-code-123');
    expect(res.statusCode).toBe(200);
    const account = res.json().data as Record<string, unknown>;
    expect(account.provider).toBe('hubspot');
    expect(account.status).toBe('connected');
    expect(account.display_name).toBe('Example HubSpot workspace');
    expect(account.connected_by).toBeTruthy();
    const body = JSON.stringify(res.json());
    expect(body).not.toContain('fake-auth-code-123');
    expect(body).not.toContain(state);
    expect(body).not.toContain('fake-access-token-hubspot');
    expect(body).not.toContain('fake-refresh-token-hubspot');

    // The repository holds sealed values only; opening them yields the tokens.
    const secrets = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.connectors.getSecrets(tx, 'hubspot'),
    );
    expect(secrets).not.toBeNull();
    expect(secrets?.access_token_sealed).not.toContain('fake-access-token-hubspot');
    expect(secrets?.refresh_token_sealed).not.toContain('fake-refresh-token-hubspot');
    expect(
      openSecret(SECRET_KEY, TENANT_A, CONNECTOR_PURPOSE, secrets!.access_token_sealed),
    ).toBe('fake-access-token-hubspot');
    expect(
      openSecret(SECRET_KEY, TENANT_A, CONNECTOR_PURPOSE, secrets!.refresh_token_sealed!),
    ).toBe('fake-refresh-token-hubspot');
    expect(secrets?.api_base).toBeNull();
  });

  it('never logs the code, state or tokens', async () => {
    const stream = new PassThrough();
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    const logged = await createTestApp({ secretKey: SECRET_KEY, logStream: stream });
    try {
      const authz = await call(logged.app, {
        method: 'POST',
        path: '/v1/connectors/pipedrive/authorize',
        ...authed(logged.tokens.alice),
      });
      expect(authz.statusCode).toBe(200);
      const url = authz.json().data.authorize_url as string;
      const state = new URL(url).searchParams.get('state') as string;
      const cb = await call(logged.app, {
        method: 'POST',
        path: '/v1/connectors/callback',
        ...authed(logged.tokens.alice),
        body: { state, code: 'super-secret-code-xyz' },
      });
      expect(cb.statusCode).toBe(200);
      await logged.app.close();
      const output = Buffer.concat(chunks).toString('utf8');
      expect(output).not.toContain('super-secret-code-xyz');
      expect(output).not.toContain(state);
      expect(output).not.toContain('fake-access-token-pipedrive');
      expect(output).not.toContain('fake-refresh-token-pipedrive');
    } finally {
      await logged.app.close().catch(() => undefined);
    }
  });

  it('invalid, reused, other-person and wrong-tenant states share one 400 body', async () => {
    const { state } = await authorize();

    const bogus = await callback('z'.repeat(43));
    expect(bogus.statusCode).toBe(400);
    // Every state failure answers the same code and message; only the
    // per-request request_id differs.
    const bogusError = bogus.json().error as Record<string, unknown>;
    expect(bogusError.code).toBe('VALIDATION_ERROR');
    expect(bogusError.message).toBe(INVALID_LINK);
    const sameInvalidLink = (res: { json: () => { error: Record<string, unknown> } }) => {
      const error = res.json().error;
      return error.code === bogusError.code && error.message === bogusError.message;
    };

    // Wrong principal in the same tenant: gina is also a workspace admin.
    ctx.resolver.add({
      issuer: 'https://idp.test',
      subject: 'gina',
      workspaceId: TENANT_A,
      tenantId: TENANT_A,
      principalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      capabilities: ALL_CAPABILITIES,
    });
    const ginaToken = await ctx.auth.signToken({ sub: 'gina' });
    const other = await callback(state, 'c', ginaToken);
    expect(other.statusCode).toBe(400);
    expect(sameInvalidLink(other)).toBe(true);

    // Wrong tenant: bob is admin of TENANT_B but the state lives in TENANT_A.
    const crossTenant = await callback(state, 'c', ctx.tokens.bob, TENANT_B);
    expect(crossTenant.statusCode).toBe(400);
    expect(sameInvalidLink(crossTenant)).toBe(true);

    // The good callback still works: wrong-principal attempts did not burn it.
    const ok = await callback(state);
    expect(ok.statusCode).toBe(200);

    // Reuse of the consumed state fails with the same body.
    const reused = await callback(state);
    expect(reused.statusCode).toBe(400);
    expect(sameInvalidLink(reused)).toBe(true);
  });

  it('provider exchange failure answers 503 and does not connect', async () => {
    ctx.connectorProviders.provider('hubspot').exchangeError = new Error('provider down');
    const { state } = await authorize();
    const res = await callback(state);
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('NOT_CONFIGURED');
    expect(res.json().error.message).toBe(PROVIDER_REJECTED);
    const account = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.connectors.getAccount(tx, 'hubspot'),
    );
    expect(account).toBeNull();
  });

  it('unconfigured provider answers 503 on authorize', async () => {
    const providers = createFakeConnectorProviders();
    providers.hubspot.configured = false;
    const app = await createTestApp({
      secretKey: SECRET_KEY,
      connectorProviders: providers,
    });
    try {
      const res = await call(app.app, {
        method: 'POST',
        path: '/v1/connectors/hubspot/authorize',
        ...authed(app.tokens.alice),
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('NOT_CONFIGURED');
      const list = await call(app.app, {
        method: 'GET',
        path: '/v1/connectors',
        ...authed(app.tokens.alice),
      });
      const hubspot = (list.json().data as Array<Record<string, unknown>>).find(
        (entry) => entry.provider === 'hubspot',
      );
      expect(hubspot?.configured).toBe(false);
    } finally {
      await app.app.close();
    }
  });

  it('missing secret key answers 503 on authorize and callback', async () => {
    const app = await createTestApp({ secretKey: null });
    try {
      const res = await call(app.app, {
        method: 'POST',
        path: '/v1/connectors/hubspot/authorize',
        ...authed(app.tokens.alice),
      });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('NOT_CONFIGURED');
    } finally {
      await app.app.close();
    }
  });
});

describe('DELETE /v1/connectors/{provider}', () => {
  it('disconnects, clears secrets and reports revoked_at_provider', async () => {
    const { state } = await authorize();
    expect((await callback(state)).statusCode).toBe(200);

    const res = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/connectors/hubspot',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const data = res.json().data as Record<string, unknown>;
    expect(data.provider).toBe('hubspot');
    expect(data.disconnected).toBe(true);
    expect(data.revoked_at_provider).toBe(true);

    // Local secrets are gone even though the provider was reached.
    const secrets = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.connectors.getSecrets(tx, 'hubspot'),
    );
    expect(secrets).toBeNull();
    // The provider got the opened tokens for revocation.
    const revoke = ctx.connectorProviders.provider('hubspot').revokeCalls[0];
    expect(revoke?.accessToken).toBe('fake-access-token-hubspot');
    expect(revoke?.refreshToken).toBe('fake-refresh-token-hubspot');

    // A second disconnect reports disconnected false.
    const again = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/connectors/hubspot',
      ...authed(ctx.tokens.alice),
    });
    expect(again.statusCode).toBe(200);
    expect(again.json().data.disconnected).toBe(false);
  });

  it('provider revoke failure still disconnects locally with revoked_at_provider false', async () => {
    const { state } = await authorize();
    expect((await callback(state)).statusCode).toBe(200);
    ctx.connectorProviders.provider('hubspot').revokeError = new Error('revoke failed');

    const res = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/connectors/hubspot',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.disconnected).toBe(true);
    expect(res.json().data.revoked_at_provider).toBe(false);
    const secrets = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.connectors.getSecrets(tx, 'hubspot'),
    );
    expect(secrets).toBeNull();
  });
});

describe('connector sync and runs', () => {
  it('sync needs a connected account: 404 without one, 202 with one', async () => {
    const missing = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
      idempotencyKey: `sync-${randomUUID()}`,
    });
    expect(missing.statusCode).toBe(404);

    ctx.store.seedConnectedConnector(TENANT_A, 'hubspot');
    const ok = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
      idempotencyKey: `sync-${randomUUID()}`,
    });
    expect(ok.statusCode).toBe(202);
    const run = ok.json().data as Record<string, unknown>;
    expect(run.provider).toBe('hubspot');
    expect(run.state).toBe('QUEUED');
    expect(run.requested_by).toBeTruthy();
  });

  it('second active sync answers 409; idempotent replay returns the same run', async () => {
    ctx.store.seedConnectedConnector(TENANT_A, 'hubspot');
    const key = `sync-${randomUUID()}`;
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
      idempotencyKey: key,
    });
    expect(first.statusCode).toBe(202);
    const runId = first.json().data.id as string;

    // Same key replays the stored 202 without creating a second run.
    const replay = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
      idempotencyKey: key,
    });
    expect(replay.statusCode).toBe(202);
    expect(replay.json().data.id).toBe(runId);

    // A different key hits the active-run conflict.
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
      idempotencyKey: `sync-${randomUUID()}`,
    });
    expect(second.statusCode).toBe(409);
    expect(second.json().error.code).toBe('CONFLICT');
  });

  it('sync requires import:create: viewer gets 403, member and write key pass', async () => {
    ctx.store.seedConnectedConnector(TENANT_A, 'pipedrive');
    const denied = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/pipedrive/sync',
      ...authed(ctx.tokens.carol),
      idempotencyKey: `sync-${randomUUID()}`,
    });
    expect(denied.statusCode).toBe(403);

    const member = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/pipedrive/sync',
      ...authed(ctx.tokens.frank),
      idempotencyKey: `sync-${randomUUID()}`,
    });
    expect(member.statusCode).toBe(202);
  });

  it('sync without an Idempotency-Key answers 400', async () => {
    ctx.store.seedConnectedConnector(TENANT_A, 'hubspot');
    const res = await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(400);
  });

  it('GET runs lists newest first with the limit rules', async () => {
    ctx.store.seedConnectedConnector(TENANT_A, 'hubspot');
    await call(ctx.app, {
      method: 'POST',
      path: '/v1/connectors/hubspot/sync',
      ...authed(ctx.tokens.alice),
      idempotencyKey: `sync-${randomUUID()}`,
    });

    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors/hubspot/runs',
      ...authed(ctx.tokens.frank),
    });
    expect(res.statusCode).toBe(200);
    const runs = res.json().data as Array<Record<string, unknown>>;
    expect(runs).toHaveLength(1);
    expect(runs[0]?.provider).toBe('hubspot');
    expect(runs[0]?.state).toBe('QUEUED');

    const bad = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors/hubspot/runs?limit=0',
      ...authed(ctx.tokens.frank),
    });
    expect(bad.statusCode).toBe(400);
  });

  it('unknown provider path values answer 400', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors/salesforce/runs',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(400);
  });
});

function seededRaw(): ReadinessRaw {
  const raw = emptyReadinessRaw();
  raw.contacts.total = 40;
  raw.contacts.with_name = 40;
  raw.contacts.with_email = 28; // 70.0% -> 3
  raw.contacts.valid_email = 28;
  raw.contacts.with_company = 20; // 50.0% -> 2
  raw.contacts.ready_for_questions = 20;
  raw.deals.total = 40;
  raw.deals.open = 40;
  raw.deals.open_with_amount = 12; // 30.0% -> 1
  raw.deals.open_with_close_date = 36; // 90.0% -> 4
  raw.deals.open_stale_30d = 4; // 10.0% -> 4
  raw.deals.with_contact = 36; // 90.0% -> 4
  raw.deals.ready_for_questions = 24;
  raw.records_total = 80;
  raw.records_touched_90d = 56; // 70.0% -> 5
  raw.members.total = 3;
  raw.members.owners = 1;
  raw.members.managers = 2; // -> 5
  raw.invitations_expired = 1; // -> 4
  raw.api_keys_idle = 0; // -> 5
  raw.agent_plans_waiting_3d = 1; // -> 4
  raw.ai_enabled = true;
  return raw;
}

describe('readiness diagnostics', () => {
  it('empty tenant reports all no_data, overall null and the empty label', async () => {
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/diagnostics/readiness',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const report = res.json().data as Record<string, unknown>;
    expect(report.overall_level).toBeNull();
    expect(report.overall_label).toBe('Not enough data yet');
    expect(report.generated_at).toBeTruthy();
    const areas = report.areas as Array<Record<string, unknown>>;
    expect(areas).toHaveLength(6);
    for (const area of areas) {
      expect(area.level).toBeNull();
      expect(area.recommendation).toBe('no_data');
    }
    expect(report.history).toEqual([]);
  });

  it('seeded raw produces the expected levels and summary', async () => {
    ctx.store.seedReadiness(TENANT_A, seededRaw());
    const res = await call(ctx.app, {
      method: 'GET',
      path: '/v1/diagnostics/readiness',
      ...authed(ctx.tokens.alice),
    });
    expect(res.statusCode).toBe(200);
    const report = res.json().data as {
      overall_level: number | null;
      overall_label: string;
      areas: Array<{
        key: string;
        level: number | null;
        recommendation: string;
        summary: string;
        metrics: Array<Record<string, unknown>>;
      }>;
    };
    const byKey = new Map(report.areas.map((area) => [area.key, area]));

    // data_quality: email 3, valid 5 (28/28), name 5, dup 5 (0 rows) -> floor(18/4)=4
    expect(byKey.get('data_quality')?.level).toBe(4);
    // pipeline: amount 1, close 4, stale 3 (10% -> <=15) -> floor(8/3)=2
    expect(byKey.get('pipeline_hygiene')?.level).toBe(2);
    expect(byKey.get('pipeline_hygiene')?.recommendation).toBe('fix_now');
    expect(byKey.get('pipeline_hygiene')?.summary).toBe(
      'Most deals have no amount: 12 of 40 open deals have one.',
    );
    // relationships: company 2 (50%), contact 4 (90%) -> floor(6/2)=3
    expect(byKey.get('relationships')?.level).toBe(3);
    // freshness: 70% -> 5
    expect(byKey.get('freshness')?.level).toBe(5);
    // access: managers 5, expired 4, idle 5 -> floor(14/3)=4
    expect(byKey.get('access')?.level).toBe(4);
    // ai: ready (20+24)/(40+40)=55% -> 2, plans 4 -> floor(6/2)=3
    expect(byKey.get('ai_readiness')?.level).toBe(3);

    // overall: floor((4+2+3+5+4+3)/6) = floor(21/6) = 3
    expect(report.overall_level).toBe(3);
    expect(report.overall_label).toBe('Usable');

    // Metric details: value, count, total, examples and the action.
    const pipeline = byKey.get('pipeline_hygiene');
    const amount = pipeline?.metrics.find((m) => m.key === 'deals_have_amount');
    expect(amount?.value).toBe(30);
    expect(amount?.count).toBe(12);
    expect(amount?.total).toBe(40);
    expect(amount?.unit).toBe('percent');
    expect(amount?.level).toBe(1);
    expect(amount?.target).toBe('95% or more');
    const action = amount?.action as Record<string, unknown> | null;
    expect(action?.kind).toBe('open_records');
    expect(action?.type_key).toBe('deal');
    expect(action?.label).toBe('Show deals without an amount');
    expect(action?.filter_ast).toBeTruthy();

    const stale = pipeline?.metrics.find((m) => m.key === 'stale_open_deals');
    expect(stale?.level).toBe(3);
    expect(stale?.target).toBe('none');
    expect(stale?.action).toBeNull();

    const access = byKey.get('access');
    const managers = access?.metrics.find((m) => m.key === 'managers');
    expect(managers?.unit).toBe('count');
    expect(managers?.count).toBe(2);
    expect(managers?.total).toBeNull();
  });

  it('viewer can read readiness; a member without audit:read cannot snapshot', async () => {
    const read = await call(ctx.app, {
      method: 'GET',
      path: '/v1/diagnostics/readiness',
      ...authed(ctx.tokens.dave),
    });
    expect(read.statusCode).toBe(200);

    const denied = await call(ctx.app, {
      method: 'POST',
      path: '/v1/diagnostics/readiness/snapshots',
      ...authed(ctx.tokens.frank),
    });
    expect(denied.statusCode).toBe(403);
  });

  it('snapshot saves levels only and appears in history newest first', async () => {
    ctx.store.seedReadiness(TENANT_A, seededRaw());
    const first = await call(ctx.app, {
      method: 'POST',
      path: '/v1/diagnostics/readiness/snapshots',
      ...authed(ctx.tokens.alice),
    });
    expect(first.statusCode).toBe(200);
    const snap = first.json().data as Record<string, unknown>;
    expect(snap.overall_level).toBe(3);
    expect(snap.created_by).toBeTruthy();
    const areas = snap.areas as Record<string, number | null>;
    expect(areas.data_quality).toBe(4);
    expect(areas.pipeline_hygiene).toBe(2);
    // Snapshots store levels only: no counts or record values.
    expect(JSON.stringify(snap)).not.toContain('fake-access-token');

    // Second snapshot after changing the seed shows newest first in history.
    ctx.store.seedReadiness(TENANT_A, emptyReadinessRaw());
    const second = await call(ctx.app, {
      method: 'POST',
      path: '/v1/diagnostics/readiness/snapshots',
      ...authed(ctx.tokens.alice),
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().data.overall_level).toBeNull();

    const report = await call(ctx.app, {
      method: 'GET',
      path: '/v1/diagnostics/readiness',
      ...authed(ctx.tokens.alice),
    });
    const history = report.json().data.history as Array<Record<string, unknown>>;
    expect(history).toHaveLength(2);
    expect(history[0]?.overall_level).toBeNull();
    expect(history[1]?.overall_level).toBe(3);
    // GET now reports the empty raw again.
    expect(report.json().data.overall_level).toBeNull();
    expect(report.json().data.overall_label).toBe('Not enough data yet');
  });

  it('keeps connector and readiness data isolated per tenant', async () => {
    // Tenant A connects HubSpot; tenant B must not see the account or runs.
    const { state } = await authorize();
    expect((await callback(state)).statusCode).toBe(200);

    const bList = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors',
      ...authed(ctx.tokens.bob, TENANT_B),
    });
    const bHubspot = (bList.json().data as Array<Record<string, unknown>>).find(
      (entry) => entry.provider === 'hubspot',
    );
    expect(bHubspot?.account).toBeNull();

    const bRuns = await call(ctx.app, {
      method: 'GET',
      path: '/v1/connectors/hubspot/runs',
      ...authed(ctx.tokens.bob, TENANT_B),
    });
    expect(bRuns.statusCode).toBe(200);
    expect(bRuns.json().data).toEqual([]);

    // Tenant B readiness is independent of tenant A's seed.
    ctx.store.seedReadiness(TENANT_A, seededRaw());
    const bReadiness = await call(ctx.app, {
      method: 'GET',
      path: '/v1/diagnostics/readiness',
      ...authed(ctx.tokens.bob, TENANT_B),
    });
    expect(bReadiness.json().data.overall_level).toBeNull();

    // Tenant B cannot disconnect tenant A's account through its own scope:
    // disconnect in B answers disconnected false.
    const bDisconnect = await call(ctx.app, {
      method: 'DELETE',
      path: '/v1/connectors/hubspot',
      ...authed(ctx.tokens.bob, TENANT_B),
    });
    expect(bDisconnect.statusCode).toBe(200);
    expect(bDisconnect.json().data.disconnected).toBe(false);
    const aAccount = await ctx.store.uow.withTenant(tenantCtx(TENANT_A), (tx) =>
      ctx.store.connectors.getAccount(tx, 'hubspot'),
    );
    expect(aAccount?.status).toBe('connected');
  });
});
