import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { ConnectorSecrets, ConnectorSyncRun } from '@bc/contracts';

import { ctxFor, setupTestDb, withGuc, type TestDb } from './helpers.ts';

// M11c database tests (lane db13): connector accounts, single-use OAuth
// state, sync runs and the cross-tenant worker queue. One throwaway database
// per run with the d13_ prefix.
//
// dev-roles.sql does not grant bc_runtime DML on the four public tables added
// by migration 0010 yet (reported to the orchestrator). ensureRuntimeGrants
// applies the same grant list the file will carry once it lands, so these
// tests exercise the real runtime role either way.

let testDb: TestDb;
let secondPrincipalId: string;

async function ensureRuntimeGrants(): Promise<void> {
  await testDb.admin.query(
    `GRANT SELECT, INSERT, UPDATE, DELETE ON
       public.connector_accounts,
       public.connector_oauth_states,
       public.connector_sync_runs,
       public.diagnostic_snapshots
     TO bc_runtime`,
  );
}

beforeAll(async () => {
  testDb = await setupTestDb('d13_');
  await ensureRuntimeGrants();
  // A second principal in tenant-a, member of the owner role, for the
  // wrong-principal state checks. The membership directory trigger runs as
  // bc_migrator under forced RLS, so the writes need the tenant GUC.
  const { tenantA } = testDb;
  await withGuc(testDb.admin, tenantA.tenantId, async () => {
    const { rows } = await testDb.admin.query<{ id: string }>(
      `INSERT INTO public.principals (tenant_id, subject, kind)
       VALUES ($1, $2, 'user') RETURNING id`,
      [tenantA.tenantId, `d13-second-${randomUUID()}`],
    );
    secondPrincipalId = rows[0]?.id ?? '';
    await testDb.admin.query(
      `INSERT INTO public.memberships (tenant_id, principal_id, role_id)
       VALUES ($1, $2, $3)`,
      [tenantA.tenantId, secondPrincipalId, tenantA.roleId],
    );
  });
}, 120_000);

afterAll(async () => {
  await testDb?.close();
});

async function expectDomainError(promise: Promise<unknown>, code: string): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DomainError);
    expect((error as DomainError).code).toBe(code);
    return error as DomainError;
  }
  throw new Error(`Expected DomainError ${code} but the call succeeded`);
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const ACCESS_SENTINEL = 'SEALED-ACCESS-TOKEN-d13';
const REFRESH_SENTINEL = 'SEALED-REFRESH-TOKEN-d13';

function secrets(apiBase: string | null = null): ConnectorSecrets {
  return {
    access_token_sealed: ACCESS_SENTINEL,
    refresh_token_sealed: REFRESH_SENTINEL,
    token_expires_at: new Date(Date.now() + 3600_000).toISOString(),
    api_base: apiBase,
  };
}

function rotatedSecrets(): ConnectorSecrets {
  return {
    access_token_sealed: 'SEALED-ACCESS-TOKEN-d13-rotated',
    refresh_token_sealed: 'SEALED-REFRESH-TOKEN-d13-rotated',
    token_expires_at: new Date(Date.now() + 7200_000).toISOString(),
    api_base: 'https://api.pipedrive.com',
  };
}

function ctxA(requestId: string) {
  return ctxFor(testDb.tenantA, requestId);
}

function ctxSecond(requestId: string) {
  return ctxFor({ ...testDb.tenantA, principalId: secondPrincipalId }, requestId);
}

async function upsert(
  provider: 'hubspot' | 'pipedrive',
  requestId: string,
  input?: { display_name?: string | null; scopes?: string[]; secrets?: ConnectorSecrets },
) {
  const { db } = testDb;
  return db.uow.withTenant(ctxA(requestId), (tx) =>
    db.connectors.upsertAccount(tx, provider, {
      display_name: input?.display_name ?? 'Test Workspace',
      scopes: input?.scopes ?? ['read'],
      secrets: input?.secrets ?? secrets(provider === 'pipedrive' ? 'https://api.pipedrive.com' : null),
    }),
  );
}

async function connectAndRun(
  provider: 'hubspot' | 'pipedrive',
  requestId: string,
): Promise<ConnectorSyncRun> {
  await upsert(provider, `${requestId}-upsert`);
  const { db } = testDb;
  return db.uow.withTenant(ctxA(`${requestId}-run`), (tx) => db.connectors.createRun(tx, provider));
}

describe('connector accounts', () => {
  it('stores metadata only and never returns sealed tokens', async () => {
    const { db } = testDb;
    const { tenantA } = testDb;

    expect(await db.uow.withTenant(ctxA('acct-0'), (tx) => db.connectors.getAccount(tx, 'hubspot'))).toBeNull();

    const hubspot = await upsert('hubspot', 'acct-1', {
      display_name: 'HubSpot Main',
      scopes: ['crm.objects.contacts.read'],
    });
    expect(hubspot.provider).toBe('hubspot');
    expect(hubspot.status).toBe('connected');
    expect(hubspot.display_name).toBe('HubSpot Main');
    expect(hubspot.scopes).toEqual(['crm.objects.contacts.read']);
    expect(hubspot.connected_by).toBe(tenantA.principalId);
    expect(hubspot.connected_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(hubspot.last_sync_at).toBeNull();
    expect(hubspot.last_sync_status).toBeNull();
    expect(hubspot.last_error).toBeNull();

    const pipedrive = await upsert('pipedrive', 'acct-2', { display_name: 'Pipe Org' });
    expect(pipedrive.status).toBe('connected');

    const got = await db.uow.withTenant(ctxA('acct-3'), (tx) => db.connectors.getAccount(tx, 'hubspot'));
    expect(got?.display_name).toBe('HubSpot Main');

    const listed = await db.uow.withTenant(ctxA('acct-4'), (tx) => db.connectors.listAccounts(tx));
    expect(listed.map((a) => a.provider)).toEqual(['hubspot', 'pipedrive']);

    // No metadata shape may leak the sealed values.
    for (const value of [got, ...listed]) {
      const serialized = JSON.stringify(value);
      expect(serialized).not.toContain(ACCESS_SENTINEL);
      expect(serialized).not.toContain(REFRESH_SENTINEL);
      expect(serialized).not.toContain('access_token_sealed');
      expect(serialized).not.toContain('refresh_token_sealed');
    }
  });

  it('returns secrets only through getSecrets, disconnect and updateSecrets', async () => {
    const { db } = testDb;

    const got = await db.uow.withTenant(ctxA('sec-1'), (tx) => db.connectors.getSecrets(tx, 'pipedrive'));
    expect(got).not.toBeNull();
    expect(got?.access_token_sealed).toBe(ACCESS_SENTINEL);
    expect(got?.refresh_token_sealed).toBe(REFRESH_SENTINEL);
    expect(got?.api_base).toBe('https://api.pipedrive.com');
    expect(got?.token_expires_at).not.toBeNull();

    const next = rotatedSecrets();
    await db.uow.withTenant(ctxA('sec-2'), (tx) => db.connectors.updateSecrets(tx, 'pipedrive', next));
    const rotated = await db.uow.withTenant(ctxA('sec-3'), (tx) => db.connectors.getSecrets(tx, 'pipedrive'));
    expect(rotated?.access_token_sealed).toBe(next.access_token_sealed);
    expect(rotated?.api_base).toBe('https://api.pipedrive.com');

    // disconnect hands the prior secrets back once, then clears them.
    const prior = await db.uow.withTenant(ctxA('sec-4'), (tx) => db.connectors.disconnect(tx, 'pipedrive'));
    expect(prior?.access_token_sealed).toBe(next.access_token_sealed);
    expect(prior?.api_base).toBe('https://api.pipedrive.com');

    expect(await db.uow.withTenant(ctxA('sec-5'), (tx) => db.connectors.getSecrets(tx, 'pipedrive'))).toBeNull();
    expect(await db.uow.withTenant(ctxA('sec-6'), (tx) => db.connectors.disconnect(tx, 'pipedrive'))).toBeNull();
    await expectDomainError(
      db.uow.withTenant(ctxA('sec-7'), (tx) => db.connectors.updateSecrets(tx, 'pipedrive', next)),
      'NOT_FOUND',
    );

    const account = await db.uow.withTenant(ctxA('sec-8'), (tx) => db.connectors.getAccount(tx, 'pipedrive'));
    expect(account?.status).toBe('disconnected');
    expect(JSON.stringify(account)).not.toContain('SEALED');
  });
});

describe('oauth state', () => {
  it('consumes once for the right principal and tenant only', async () => {
    const { db } = testDb;
    const sha = sha256(`state-${randomUUID()}`);
    const expires = new Date(Date.now() + 600_000).toISOString();

    await db.uow.withTenant(ctxA('st-1'), (tx) =>
      db.connectors.saveState(tx, { state_sha256: sha, provider: 'hubspot', expires_at: expires }),
    );

    // Wrong principal gets null and must not burn the state.
    expect(await db.uow.withTenant(ctxSecond('st-2'), (tx) => db.connectors.consumeState(tx, sha))).toBeNull();
    // Wrong tenant gets null and must not burn the state either.
    expect(await db.uow.withTenant(ctxFor(testDb.tenantB, 'st-3'), (tx) => db.connectors.consumeState(tx, sha))).toBeNull();
    // The right principal still wins.
    expect(await db.uow.withTenant(ctxA('st-4'), (tx) => db.connectors.consumeState(tx, sha))).toEqual({
      provider: 'hubspot',
    });
    // Replay returns null.
    expect(await db.uow.withTenant(ctxA('st-5'), (tx) => db.connectors.consumeState(tx, sha))).toBeNull();

    // Expired and malformed states never resolve.
    const expiredSha = sha256(`state-${randomUUID()}`);
    await db.uow.withTenant(ctxA('st-6'), (tx) =>
      db.connectors.saveState(tx, {
        state_sha256: expiredSha,
        provider: 'pipedrive',
        expires_at: new Date(Date.now() - 1000).toISOString(),
      }),
    );
    expect(await db.uow.withTenant(ctxA('st-7'), (tx) => db.connectors.consumeState(tx, expiredSha))).toBeNull();
    expect(await db.uow.withTenant(ctxA('st-8'), (tx) => db.connectors.consumeState(tx, 'not-hex'))).toBeNull();
    expect(await db.uow.withTenant(ctxA('st-9'), (tx) => db.connectors.consumeState(tx, randomUUID()))).toBeNull();
  });

  it('lets exactly one of two concurrent consumes win', async () => {
    const { db } = testDb;
    const sha = sha256(`state-${randomUUID()}`);
    await db.uow.withTenant(ctxA('cc-1'), (tx) =>
      db.connectors.saveState(tx, {
        state_sha256: sha,
        provider: 'hubspot',
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      }),
    );

    const [first, second] = await Promise.all([
      db.uow.withTenant(ctxA('cc-2'), (tx) => db.connectors.consumeState(tx, sha)),
      db.uow.withTenant(ctxA('cc-3'), (tx) => db.connectors.consumeState(tx, sha)),
    ]);
    const winners = [first, second].filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]).toEqual({ provider: 'hubspot' });
  });
});

describe('sync runs', () => {
  it('queues a run with a queue row, blocks duplicates and walks the state machine', async () => {
    const { db, tenantA } = testDb;

    // Fresh connected account for a clean run lifecycle.
    await upsert('hubspot', 'run-0');

    const run = await db.uow.withTenant(ctxA('run-1'), (tx) => db.connectors.createRun(tx, 'hubspot'));
    expect(run.provider).toBe('hubspot');
    expect(run.state).toBe('QUEUED');
    expect(run.requested_by).toBe(tenantA.principalId);
    expect(run.started_at).toBeNull();
    expect(run.finished_at).toBeNull();
    expect(run.tables).toEqual({});
    expect(run.error).toBeNull();

    // The worker queue row exists in the same transaction.
    const { rows: queueRows } = await testDb.admin.query<{
      tenant_id: string;
      principal_id: string;
      attempts: number;
    }>(
      'SELECT tenant_id, principal_id, attempts FROM worker_private.connector_queue WHERE run_id = $1',
      [run.id],
    );
    expect(queueRows).toHaveLength(1);
    expect(queueRows[0]?.tenant_id).toBe(tenantA.tenantId);
    expect(queueRows[0]?.principal_id).toBe(tenantA.principalId);
    expect(queueRows[0]?.attempts).toBe(0);

    // One active run per account.
    await expectDomainError(
      db.uow.withTenant(ctxA('run-2'), (tx) => db.connectors.createRun(tx, 'hubspot')),
      'CONFLICT',
    );

    const listed = await db.uow.withTenant(ctxA('run-3'), (tx) => db.connectors.listRuns(tx, 'hubspot', 10));
    expect(listed.map((r) => r.id)).toContain(run.id);
    expect(JSON.stringify(listed)).not.toContain(ACCESS_SENTINEL);

    const fetched = await db.uow.withTenant(ctxA('run-4'), (tx) => db.connectors.getRun(tx, run.id));
    expect(fetched?.state).toBe('QUEUED');
    // Tenant B cannot see the run.
    expect(await db.uow.withTenant(ctxFor(testDb.tenantB, 'run-5'), (tx) => db.connectors.getRun(tx, run.id))).toBeNull();

    const started = await db.uow.withTenant(ctxA('run-6'), (tx) => db.connectors.startRun(tx, run.id));
    expect(started.state).toBe('RUNNING');
    expect(started.started_at).not.toBeNull();
    await expectDomainError(
      db.uow.withTenant(ctxA('run-7'), (tx) => db.connectors.startRun(tx, run.id)),
      'CONFLICT',
    );

    const finished = await db.uow.withTenant(ctxA('run-8'), (tx) =>
      db.connectors.finishRun(tx, run.id, {
        state: 'DONE',
        tables: { contacts: { rows: 3, import_id: null } },
      }),
    );
    expect(finished.state).toBe('DONE');
    expect(finished.finished_at).not.toBeNull();
    expect(finished.tables).toEqual({ contacts: { rows: 3, import_id: null } });

    // DONE writes the account's last sync fields.
    const account = await db.uow.withTenant(ctxA('run-9'), (tx) => db.connectors.getAccount(tx, 'hubspot'));
    expect(account?.last_sync_status).toBe('DONE');
    expect(account?.last_sync_at).not.toBeNull();
    expect(account?.last_error).toBeNull();
    expect(account?.status).toBe('connected');

    // A finished run frees the slot for the next one.
    const second = await db.uow.withTenant(ctxA('run-10'), (tx) => db.connectors.createRun(tx, 'hubspot'));
    expect(second.state).toBe('QUEUED');
    await db.uow.withTenant(ctxA('run-11'), async (tx) => {
      await db.connectors.startRun(tx, second.id);
      await db.connectors.finishRun(tx, second.id, { state: 'FAILED', tables: {}, error: 'provider said no' });
    });
    const failedAccount = await db.uow.withTenant(ctxA('run-12'), (tx) => db.connectors.getAccount(tx, 'hubspot'));
    expect(failedAccount?.last_sync_status).toBe('FAILED');
    expect(failedAccount?.last_error).toBe('provider said no');
  });

  it('sets the account to error on account_error and reconnect restores connected', async () => {
    const { db } = testDb;

    const run = await connectAndRun('pipedrive', 'err-1');
    await db.uow.withTenant(ctxA('err-2'), (tx) => db.connectors.startRun(tx, run.id));
    const longError = `provider rejected the token ${'x'.repeat(400)}`;
    await db.uow.withTenant(ctxA('err-3'), (tx) =>
      db.connectors.finishRun(tx, run.id, {
        state: 'FAILED',
        tables: {},
        error: longError,
        account_error: true,
      }),
    );

    const account = await db.uow.withTenant(ctxA('err-4'), (tx) => db.connectors.getAccount(tx, 'pipedrive'));
    expect(account?.status).toBe('error');
    expect(account?.last_sync_status).toBe('FAILED');
    expect(account?.last_error?.length).toBeLessThanOrEqual(200);
    expect(account?.last_error).toContain('provider rejected the token');

    // An errored account cannot start a new run until it is reconnected.
    await expectDomainError(
      db.uow.withTenant(ctxA('err-5'), (tx) => db.connectors.createRun(tx, 'pipedrive')),
      'NOT_FOUND',
    );

    // Reconnect replaces tokens, clears sync fields and restores connected.
    const reconnected = await upsert('pipedrive', 'err-6', { display_name: 'Pipe Org Two' });
    expect(reconnected.status).toBe('connected');
    expect(reconnected.last_sync_at).toBeNull();
    expect(reconnected.last_sync_status).toBeNull();
    expect(reconnected.last_error).toBeNull();

    // The slot is free again.
    const next = await db.uow.withTenant(ctxA('err-7'), (tx) => db.connectors.createRun(tx, 'pipedrive'));
    await db.uow.withTenant(ctxA('err-8'), async (tx) => {
      await db.connectors.startRun(tx, next.id);
      await db.connectors.finishRun(tx, next.id, { state: 'DONE', tables: {} });
    });
  });

  it('disconnect clears tokens and a following createRun is NOT_FOUND', async () => {
    const { db } = testDb;

    await upsert('hubspot', 'dc-1');
    const prior = await db.uow.withTenant(ctxA('dc-2'), (tx) => db.connectors.disconnect(tx, 'hubspot'));
    expect(prior?.access_token_sealed).toBe(ACCESS_SENTINEL);

    expect(await db.uow.withTenant(ctxA('dc-3'), (tx) => db.connectors.getSecrets(tx, 'hubspot'))).toBeNull();
    await expectDomainError(
      db.uow.withTenant(ctxA('dc-4'), (tx) => db.connectors.createRun(tx, 'hubspot')),
      'NOT_FOUND',
    );

    // Reconnect so later suites still find a usable account.
    await upsert('hubspot', 'dc-5');
  });
});

describe('worker queue', () => {
  it('claims rows once across two claimers and honors lock, retry and done', async () => {
    const { db } = testDb;
    const queue = db.connectorQueue;

    // Clean slate: earlier tests leave finished runs' queue rows behind.
    await testDb.admin.query('DELETE FROM worker_private.connector_queue');

    const hubspot = await connectAndRun('hubspot', 'q-1');
    const pipedrive = await connectAndRun('pipedrive', 'q-2');
    const runIds = new Set([hubspot.id, pipedrive.id]);

    // First claim takes both rows and bumps attempts.
    const first = await queue.claim(10, 3600);
    expect(first).toHaveLength(2);
    for (const row of first) {
      expect(runIds.has(row.run_id)).toBe(true);
      expect(row.tenant_id).toBe(testDb.tenantA.tenantId);
      expect(row.principal_id).toBe(testDb.tenantA.principalId);
      expect(row.attempts).toBe(1);
    }

    // Locked rows are invisible to the next claim.
    expect(await queue.claim(10, 3600)).toHaveLength(0);

    // Free both rows, then two concurrent claimers with limit 1 each must
    // never hand out the same run.
    for (const runId of runIds) await queue.retry(runId, 0);
    const [a, b] = await Promise.all([queue.claim(1, 60), queue.claim(1, 60)]);
    const claimed = [...a, ...b];
    expect(claimed).toHaveLength(2);
    expect(new Set(claimed.map((row) => row.run_id)).size).toBe(2);
    expect(new Set(claimed.map((row) => row.run_id))).toEqual(runIds);
    const [firstRow, secondRow] = claimed;

    // retry pushes available_at into the future: the row stays hidden even
    // though its lock is cleared, while the other row is claimable at once.
    await queue.retry(firstRow?.run_id ?? '', 3600);
    await queue.retry(secondRow?.run_id ?? '', 0);
    const duringDelay = await queue.claim(10, 60);
    expect(duringDelay.map((row) => row.run_id)).toEqual([secondRow?.run_id]);
    expect(duringDelay[0]?.attempts).toBe(3);

    // A zero-second retry makes the delayed row claimable again.
    await queue.retry(firstRow?.run_id ?? '', 0);
    const afterRetry = await queue.claim(10, 60);
    expect(afterRetry.map((row) => row.run_id)).toEqual([firstRow?.run_id]);
    expect(afterRetry[0]?.attempts).toBe(3);

    // done removes the row for good.
    await queue.done(firstRow?.run_id ?? '');
    await queue.retry(secondRow?.run_id ?? '', 0);
    const remaining = await queue.claim(10, 60);
    expect(remaining.map((row) => row.run_id)).toEqual([secondRow?.run_id]);
    expect(remaining[0]?.attempts).toBe(4);
    await queue.done(secondRow?.run_id ?? '');
  });
});
