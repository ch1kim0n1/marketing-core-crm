import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { StagingRowInput } from '@bc/contracts';

import {
  createApiKeyDirectory,
  createMemoryArtifactStore,
  createRetentionJobStore,
} from '../../src/index.ts';
import { runRetentionOnce } from '../../../../workers/import-worker/src/retention.ts';
import { ctxFor, setupTestDb, type TenantFixture, type TestDb } from './helpers.ts';

// M11a database tests (lane dbB). One throwaway database per run; tenant-a
// stays active for the whole file and tenant-b walks the delete and purge
// path, so the describes run in order.

let testDb: TestDb;
let migratorPool: Pool;
let resolverPool: Pool;
// Artifact created for tenant-b before it is deleted; the retention suite
// ages it and expects it in dueArtifacts until the purge removes the tenant.
let tenantBDueArtifactId = '';

beforeAll(async () => {
  testDb = await setupTestDb('dbb_');
  migratorPool = new Pool({ connectionString: testDb.migratorUrl });
  resolverPool = new Pool({ connectionString: testDb.resolverUrl });
}, 120_000);

afterAll(async () => {
  await migratorPool?.end();
  await resolverPool?.end();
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

function keyId(): string {
  return randomBytes(8).toString('hex');
}

async function createImport(
  fixture: TenantFixture,
  requestId: string,
): Promise<{ artifactId: string; jobId: string }> {
  const { db } = testDb;
  const ctx = ctxFor(fixture, requestId);
  return db.uow.withTenant(ctx, async (tx) => {
    const artifact = await db.imports.createArtifact(tx, {
      id: randomUUID(),
      sha256: sha256(`artifact-${requestId}`),
      uploaded_by: fixture.principalId,
      filename: `${requestId}.csv`,
      size_bytes: 64,
    });
    const job = await db.imports.createJob(tx, {
      artifact_id: artifact.id,
      created_by: fixture.principalId,
      metadata: {},
    });
    return { artifactId: artifact.id, jobId: job.id };
  });
}

async function ageRow(
  table: string,
  id: string,
  column: 'created_at' | 'updated_at',
  interval: string,
): Promise<void> {
  await testDb.admin.query(
    `UPDATE public.${table} SET ${column} = now() - $2::interval WHERE id = $1`,
    [id, interval],
  );
}

describe('AI settings', () => {
  it('defaults to enabled with no consent and audits each change once', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const initial = await db.uow.withTenant(ctxFor(tenantA, 'ai-1'), (tx) => db.aiSettings.getAi(tx));
    expect(initial).toEqual({ ai_enabled: true, terms_accepted_at: null });

    const disabled = await db.uow.withTenant(ctxFor(tenantA, 'ai-2'), (tx) =>
      db.aiSettings.setAiEnabled(tx, false),
    );
    expect(disabled.ai_enabled).toBe(false);
    expect(disabled.terms_accepted_at).toBeNull();

    const after = await db.uow.withTenant(ctxFor(tenantA, 'ai-3'), (tx) => db.aiSettings.getAi(tx));
    expect(after.ai_enabled).toBe(false);

    const { rows: audits } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'workspace_settings'`,
      [tenantA.tenantId],
    );
    expect(audits[0]?.n).toBe('1');

    const enabled = await db.uow.withTenant(ctxFor(tenantA, 'ai-4'), (tx) =>
      db.aiSettings.setAiEnabled(tx, true),
    );
    expect(enabled.ai_enabled).toBe(true);
  });
});

describe('model consent', () => {
  it('stores terms_accepted_at on setModel and clears it on clearModel', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    const set = await db.uow.withTenant(ctxFor(tenantA, 'mc-1'), (tx) =>
      db.workspaceSettings.setModel(tx, {
        provider: 'openai',
        model: 'gpt-5-mini',
        key_sealed: 'sealed-test-key',
        last4: 'wxyz',
      }),
    );
    expect(set.terms_accepted_at).not.toBeNull();
    expect(set.model).toBe('gpt-5-mini');
    expect(set.last4).toBe('wxyz');

    const got = await db.uow.withTenant(ctxFor(tenantA, 'mc-2'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(got?.terms_accepted_at).toBe(set.terms_accepted_at);
    expect(got?.key_sealed).toBe('sealed-test-key');

    // The consent timestamp also feeds the AI settings read.
    const ai = await db.uow.withTenant(ctxFor(tenantA, 'mc-3'), (tx) => db.aiSettings.getAi(tx));
    expect(ai.terms_accepted_at).toBe(set.terms_accepted_at);

    await db.uow.withTenant(ctxFor(tenantA, 'mc-4'), (tx) => db.workspaceSettings.clearModel(tx));
    const cleared = await db.uow.withTenant(ctxFor(tenantA, 'mc-5'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(cleared).toBeNull();
    const aiAfter = await db.uow.withTenant(ctxFor(tenantA, 'mc-6'), (tx) => db.aiSettings.getAi(tx));
    expect(aiAfter.terms_accepted_at).toBeNull();
    // clearModel keeps the ai_enabled flag on the same row.
    expect(aiAfter.ai_enabled).toBe(true);
  });
});

describe('custom field editor', () => {
  it('renames, archives, refuses archived writes and keeps values and history', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;

    await db.uow.withTenant(ctxFor(tenantA, 'cf-1'), (tx) =>
      db.customFields.add(tx, 'contact', {
        property: 'cf_nickname',
        label: 'Nickname',
        kind: 'text',
        archived: false,
      }),
    );

    // A record written while the field is live keeps its value through the
    // archive; reads and history must not change.
    const contact = await db.uow.withTenant(ctxFor(tenantA, 'cf-2'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { name: 'Archived Field Person', cf_nickname: 'Al' },
      }),
    );

    const renamed = await db.uow.withTenant(ctxFor(tenantA, 'cf-3'), (tx) =>
      db.customFieldEditor.update(tx, 'contact', 'cf_nickname', { label: 'Nick name' }),
    );
    expect(renamed).toMatchObject({
      property: 'cf_nickname',
      label: 'Nick name',
      kind: 'text',
      archived: false,
    });

    const archived = await db.uow.withTenant(ctxFor(tenantA, 'cf-4'), (tx) =>
      db.customFieldEditor.update(tx, 'contact', 'cf_nickname', { archived: true }),
    );
    expect(archived.archived).toBe(true);

    const fields = await db.uow.withTenant(ctxFor(tenantA, 'cf-5'), (tx) =>
      db.customFields.list(tx, 'contact'),
    );
    expect(fields).toContainEqual({
      property: 'cf_nickname',
      label: 'Nick name',
      kind: 'text',
      archived: true,
    });

    // Reads still return the stored value and history still has it.
    const read = await db.uow.withTenant(ctxFor(tenantA, 'cf-6'), (tx) =>
      db.objects.get(tx, contact.id),
    );
    expect(read?.data['cf_nickname']).toBe('Al');
    const versions = await db.uow.withTenant(ctxFor(tenantA, 'cf-7'), (tx) =>
      db.history.listVersions(tx, contact.id, 10),
    );
    expect(versions.some((v) => v.data['cf_nickname'] === 'Al')).toBe(true);

    // Non-null writes to the archived field are refused on create and update.
    const archivedError = await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-8'), (tx) =>
        db.objects.create(tx, {
          type_id: tenantA.typeIds.contact,
          data: { name: 'Blocked', cf_nickname: 'Bo' },
        }),
      ),
      'VALIDATION_ERROR',
    );
    expect(archivedError.message).toBe('This field is archived.');

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-9'), (tx) =>
        db.objects.update(tx, contact.id, {
          expectedVersion: contact.version,
          patch: { cf_nickname: 'Cy' },
        }),
      ),
      'VALIDATION_ERROR',
    );

    // Null clears the field and stays allowed.
    const cleared = await db.uow.withTenant(ctxFor(tenantA, 'cf-10'), (tx) =>
      db.objects.update(tx, contact.id, {
        expectedVersion: contact.version,
        patch: { cf_nickname: null },
      }),
    );
    expect(cleared.data['cf_nickname']).toBeUndefined();

    // Creating with an explicit null on the archived field is allowed too.
    const withNull = await db.uow.withTenant(ctxFor(tenantA, 'cf-11'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { name: 'Null Ok', cf_nickname: null },
      }),
    );
    expect(withNull.data['cf_nickname']).toBeUndefined();

    // Unknown fields and empty patches are rejected.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-12'), (tx) =>
        db.customFieldEditor.update(tx, 'contact', 'cf_missing', { label: 'Nope' }),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-13'), (tx) =>
        db.customFieldEditor.update(tx, 'contact', 'cf_nickname', {}),
      ),
      'VALIDATION_ERROR',
    );
  });
});

describe('workspace lifecycle', () => {
  const apiKey = { key_id: keyId(), secret_sha256: sha256('dbb-secret') };

  it('rejects a wrong confirm name and a bad purge window', async () => {
    const { tenantB } = testDb;
    const { db } = testDb;

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'lc-1'), (tx) =>
        db.lifecycle.softDelete(tx, { confirm_name: 'not-the-name', purge_days: 30 }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'lc-2'), (tx) =>
        db.lifecycle.softDelete(tx, { confirm_name: 'tenant-b', purge_days: 0 }),
      ),
      'VALIDATION_ERROR',
    );
  });

  it('soft deletes with the exact name, is idempotent and unreachable', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;

    // API key created while the workspace is still active.
    const key = await db.uow.withTenant(ctxFor(tenantB, 'lc-3'), (tx) =>
      db.apiKeys.create(tx, {
        name: 'dbb bot',
        scope: 'read',
        key_id: apiKey.key_id,
        secret_sha256: apiKey.secret_sha256,
      }),
    );
    expect(key.prefix).toBe(`bck_${apiKey.key_id}`);

    // Real tenant data for the purge test: object + version, import with
    // staging rows, webhook endpoint and audit events.
    const object = await db.uow.withTenant(ctxFor(tenantB, 'lc-3b'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantB.typeIds.contact,
        data: { name: 'Doomed Tenant Contact' },
      }),
    );
    expect(object.version).toBe(1);
    const doomedImport = await createImport(tenantB, 'lc-doomed-import');
    tenantBDueArtifactId = doomedImport.artifactId;
    await db.uow.withTenant(ctxFor(tenantB, 'lc-3c'), (tx) =>
      db.imports.insertStagingRows(tx, doomedImport.jobId, [
        {
          table_key: 'contacts',
          row_number: 1,
          source_row_key: sha256('dbb-staging-1'),
          payload: { name: 'staged' },
          status: 'VALID',
          errors: [],
        } satisfies StagingRowInput,
      ]),
    );
    await db.uow.withTenant(ctxFor(tenantB, 'lc-3d'), (tx) =>
      db.webhooks.create(tx, {
        url: 'https://example.test/dbb-hook',
        event_types: ['object.created'],
        signing_secret_sealed: 'sealed-webhook-secret',
      }),
    );

    const { rows: nameRows } = await testDb.admin.query<{ display_name: string | null; slug: string }>(
      'SELECT display_name, slug FROM public.tenants WHERE id = $1',
      [tenantB.tenantId],
    );
    const tenantName = nameRows[0]?.display_name ?? nameRows[0]?.slug;
    expect(tenantName).toBeTruthy();

    const deleted = await db.uow.withTenant(ctxFor(tenantB, 'lc-4'), async (tx) => {
      // The idempotent second call runs inside the same transaction: the
      // tenant is already marked deleted, so it returns the stored values and
      // writes no second audit row.
      const first = await db.lifecycle.softDelete(tx, {
        confirm_name: tenantName as string,
        purge_days: 30,
      });
      const second = await db.lifecycle.softDelete(tx, {
        confirm_name: tenantName as string,
        purge_days: 30,
      });
      expect(second).toEqual(first);
      return first;
    });
    expect(deleted.id).toBe(tenantB.tenantId);
    expect(Date.parse(deleted.deleted_at)).not.toBeNaN();
    expect(Date.parse(deleted.purge_after)).toBeGreaterThan(Date.parse(deleted.deleted_at));

    const { rows: statusRows } = await testDb.admin.query<{ status: string }>(
      'SELECT status FROM public.tenants WHERE id = $1',
      [tenantB.tenantId],
    );
    expect(statusRows[0]?.status).toBe('deleted');

    // One audit event for the delete, even though softDelete ran twice.
    const { rows: auditRows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'workspace'`,
      [tenantB.tenantId],
    );
    expect(auditRows[0]?.n).toBe('1');

    // withTenant treats the deleted workspace as absent.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'lc-6'), async () => 'unreachable'),
      'NOT_FOUND',
    );

    // The API key directory still resolves the key, but the tenant unit of
    // work rejects it, which is the 404 the API returns for key requests.
    const directory = createApiKeyDirectory(resolverPool);
    const found = await directory.find(apiKey.key_id);
    expect(found?.tenant_id).toBe(tenantB.tenantId);
    expect(found?.principal_id).toBe(tenantB.principalId);
    await expectDomainError(
      db.uow.withTenant(
        {
          tenantId: found?.tenant_id as string,
          principalId: found?.principal_id as string,
          requestId: 'lc-key',
          capabilities: new Set(),
        },
        async () => 'unreachable',
      ),
      'NOT_FOUND',
    );

    // tenant-a is unaffected.
    const ok = await db.uow.withTenant(ctxFor(tenantA, 'lc-7'), async (tx) => tx.tenantId);
    expect(ok).toBe(tenantA.tenantId);
  });
});

describe('retention', () => {
  const jobs = () => createRetentionJobStore(migratorPool, { logger: () => {} });
  const uploadCutoff = () => new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const auditCutoff = () => new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);

  it('reader reports pending uploads and the oldest timestamp', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const { artifactId } = await createImport(tenantA, 'ret-reader');
    await ageRow('source_artifacts', artifactId, 'created_at', '40 days');

    const status = await db.uow.withTenant(ctxFor(tenantA, 'ret-r1'), (tx) =>
      db.retention.status(tx, { upload_days: 30, audit_days: 365, purge_days: 30 }),
    );
    expect(status.uploads_pending_removal).toBeGreaterThanOrEqual(1);
    expect(status.oldest_upload_at).not.toBeNull();
    expect(Date.parse(status.oldest_upload_at as string)).toBeLessThan(Date.now() - 30 * 24 * 60 * 60 * 1000);
  });

  it('job store lists due artifacts oldest first across tenants', async () => {
    const { tenantA, tenantB } = testDb;
    // tenant-b is deleted but not yet purged: its rows still count. Its
    // artifact was created before the delete; age it past tenant-a's.
    const aOld = await createImport(tenantA, 'ret-due-a-old');
    const aNew = await createImport(tenantA, 'ret-due-a-new');
    expect(tenantBDueArtifactId).not.toBe('');
    await ageRow('source_artifacts', aOld.artifactId, 'created_at', '40 days');
    await ageRow('source_artifacts', tenantBDueArtifactId, 'created_at', '45 days');
    const bOld = { artifactId: tenantBDueArtifactId };

    const due = await jobs().dueArtifacts(uploadCutoff(), 100);
    const ids = due.map((row) => row.artifact_id);
    expect(ids).toContain(aOld.artifactId);
    expect(ids).toContain(bOld.artifactId);
    expect(ids).not.toContain(aNew.artifactId);
    // The tenant-b artifact is older, so it sorts first.
    expect(ids.indexOf(bOld.artifactId)).toBeLessThan(ids.indexOf(aOld.artifactId));
    const bRow = due.find((row) => row.artifact_id === bOld.artifactId);
    expect(bRow?.tenant_id).toBe(tenantB.tenantId);
    expect(bRow?.storage_key).toContain(tenantB.tenantId);

    // The limit caps the total across tenants.
    const limited = await jobs().dueArtifacts(uploadCutoff(), 1);
    expect(limited).toHaveLength(1);
    expect(limited[0]?.artifact_id).toBe(bOld.artifactId);
  });

  it('markArtifactPurged is idempotent', async () => {
    const { tenantA } = testDb;
    const { artifactId } = await createImport(tenantA, 'ret-mark');
    await jobs().markArtifactPurged(tenantA.tenantId, artifactId);
    await jobs().markArtifactPurged(tenantA.tenantId, artifactId);
    const { rows } = await testDb.admin.query<{ purged: boolean }>(
      'SELECT purged_at IS NOT NULL AS purged FROM public.source_artifacts WHERE id = $1',
      [artifactId],
    );
    expect(rows[0]?.purged).toBe(true);
  });

  it('cancelStaleImports cancels only stale non-terminal jobs with an audit row', async () => {
    const { tenantA } = testDb;
    const stale = await createImport(tenantA, 'ret-stale');
    const fresh = await createImport(tenantA, 'ret-fresh');
    const done = await createImport(tenantA, 'ret-done');
    await ageRow('import_jobs', stale.jobId, 'updated_at', '40 days');
    await ageRow('import_jobs', done.jobId, 'updated_at', '40 days');
    await testDb.admin.query(`UPDATE public.import_jobs SET state = 'COMPLETE' WHERE id = $1`, [
      done.jobId,
    ]);

    const cancelled = await jobs().cancelStaleImports(uploadCutoff());
    expect(cancelled).toBeGreaterThanOrEqual(1);

    const { rows } = await testDb.admin.query<{ state: string; job_revision: number }>(
      'SELECT state, job_revision FROM public.import_jobs WHERE id = $1',
      [stale.jobId],
    );
    expect(rows[0]?.state).toBe('CANCELLED');
    expect(rows[0]?.job_revision).toBe(1);

    const { rows: freshRows } = await testDb.admin.query<{ state: string }>(
      'SELECT state FROM public.import_jobs WHERE id = $1',
      [fresh.jobId],
    );
    expect(freshRows[0]?.state).toBe('CREATED');
    const { rows: doneRows } = await testDb.admin.query<{ state: string }>(
      'SELECT state FROM public.import_jobs WHERE id = $1',
      [done.jobId],
    );
    expect(doneRows[0]?.state).toBe('COMPLETE');

    const { rows: auditRows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND target_type = 'import_jobs' AND target_id = $2
         AND capability = 'import.transition' AND request_id = 'retention'`,
      [tenantA.tenantId, stale.jobId],
    );
    expect(auditRows[0]?.n).toBe('1');
  });

  it('pruneAudit deletes old audit events and keeps recent ones', async () => {
    const { tenantA } = testDb;
    const oldId = randomUUID();
    const newId = randomUUID();
    await testDb.admin.query(
      `INSERT INTO public.audit_events
         (id, tenant_id, actor_id, capability, target_type, request_id,
          before_hash, after_hash, outcome, created_at)
       VALUES ($1, $2, NULL, 'test', 'workspace', 'dbb-audit-old', NULL, NULL, 'success',
               now() - interval '400 days'),
              ($3, $2, NULL, 'test', 'workspace', 'dbb-audit-new', NULL, NULL, 'success', now())`,
      [oldId, tenantA.tenantId, newId],
    );

    const pruned = await jobs().pruneAudit(auditCutoff());
    expect(pruned).toBeGreaterThanOrEqual(1);

    const { rows } = await testDb.admin.query<{ id: string }>(
      'SELECT id FROM public.audit_events WHERE id = ANY($1::uuid[])',
      [[oldId, newId]],
    );
    expect(rows.map((row) => row.id)).toEqual([newId]);
  });

  it('purgeDeletedWorkspaces purges only due tenants and leaves others', async () => {
    const { tenantA, tenantB } = testDb;
    // Make tenant-b due now.
    await testDb.admin.query(
      `UPDATE public.tenants SET purge_after = now() - interval '1 second' WHERE id = $1`,
      [tenantB.tenantId],
    );

    const purged = await jobs().purgeDeletedWorkspaces();
    expect(purged).toBeGreaterThanOrEqual(1);

    const { rows: tenantRows } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.tenants WHERE id = $1',
      [tenantB.tenantId],
    );
    expect(tenantRows[0]?.n).toBe('0');

    // No row with tenant-b's id survives in any table that carries tenant_id.
    const { rows: tables } = await testDb.admin.query<{ table_schema: string; table_name: string }>(
      `SELECT table_schema, table_name FROM information_schema.columns
       WHERE column_name = 'tenant_id' AND table_schema IN ('public', 'auth_private', 'worker_private')
       GROUP BY table_schema, table_name`,
    );
    for (const table of tables) {
      const { rows } = await testDb.admin.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM ${table.table_schema}.${table.table_name} WHERE tenant_id = $1`,
        [tenantB.tenantId],
      );
      expect(rows[0]?.n, `${table.table_schema}.${table.table_name}`).toBe('0');
    }

    // tenant-a is untouched and still active.
    const { rows: aRows } = await testDb.admin.query<{ status: string }>(
      'SELECT status FROM public.tenants WHERE id = $1',
      [tenantA.tenantId],
    );
    expect(aRows[0]?.status).toBe('active');

    // purge_tenant refuses a tenant that is not due.
    await expect(
      testDb.admin.query('SELECT public.purge_tenant($1)', [tenantA.tenantId]),
    ).rejects.toThrow(/not due for purge/);
  });

  it('runRetentionOnce deletes old artifacts, cancels stale imports and prunes', async () => {
    const { tenantA } = testDb;
    const store = createMemoryArtifactStore();

    const oldArtifact = await createImport(tenantA, 'ret-run-old');
    const newArtifact = await createImport(tenantA, 'ret-run-new');
    await ageRow('source_artifacts', oldArtifact.artifactId, 'created_at', '40 days');
    const { rows: keyRows } = await testDb.admin.query<{ storage_key: string }>(
      'SELECT storage_key FROM public.source_artifacts WHERE id = $1',
      [oldArtifact.artifactId],
    );
    const oldKey = keyRows[0]?.storage_key as string;
    const { rows: newKeyRows } = await testDb.admin.query<{ storage_key: string }>(
      'SELECT storage_key FROM public.source_artifacts WHERE id = $1',
      [newArtifact.artifactId],
    );
    const newKey = newKeyRows[0]?.storage_key as string;
    await store.put(oldKey, new Uint8Array([1, 2, 3]));
    await store.put(newKey, new Uint8Array([4, 5, 6]));

    const stale = await createImport(tenantA, 'ret-run-stale');
    await ageRow('import_jobs', stale.jobId, 'updated_at', '40 days');

    const summary = await runRetentionOnce({
      jobs: jobs(),
      store,
      uploadDays: 30,
      auditDays: 365,
    });

    expect(summary.step_errors).toEqual([]);
    expect(summary.artifacts_purged).toBeGreaterThanOrEqual(1);
    expect(summary.imports_cancelled).toBeGreaterThanOrEqual(1);

    // The old artifact's bytes are gone from storage and the row is marked.
    expect((await collectBytes(store.read(oldKey))).length).toBe(0);
    const { rows: purgedRows } = await testDb.admin.query<{ purged: boolean }>(
      'SELECT purged_at IS NOT NULL AS purged FROM public.source_artifacts WHERE id = $1',
      [oldArtifact.artifactId],
    );
    expect(purgedRows[0]?.purged).toBe(true);

    // The new artifact was kept: still in storage and not marked.
    expect((await collectBytes(store.read(newKey))).length).toBeGreaterThan(0);
    const { rows: newRows } = await testDb.admin.query<{ purged: boolean | null }>(
      'SELECT purged_at IS NOT NULL AS purged FROM public.source_artifacts WHERE id = $1',
      [newArtifact.artifactId],
    );
    expect(newRows[0]?.purged).toBe(false);

    const { rows: jobRows } = await testDb.admin.query<{ state: string }>(
      'SELECT state FROM public.import_jobs WHERE id = $1',
      [stale.jobId],
    );
    expect(jobRows[0]?.state).toBe('CANCELLED');
  });
});

async function collectBytes(stream: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
