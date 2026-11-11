import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { MappingIr, StagingRowInput } from '@bc/contracts';

import { createApiKeyDirectory } from '../../src/index.ts';
import { ctxFor, setupTestDb, type TenantFixture, type TestDb } from './helpers.ts';

// M10 repository tests: object version history, import lineage, custom fields,
// API keys, webhooks, workspace model settings and the relation type reader.
// Runs as bc_runtime against a throwaway d10_it_* database; the superuser admin
// client is used only for queue, directory and audit assertions.

let testDb: TestDb;

beforeAll(async () => {
  testDb = await setupTestDb();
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

function keyId(): string {
  return randomBytes(8).toString('hex');
}

function secretHash(label: string): string {
  return sha256(`secret-${label}`);
}

async function createContact(fixture: TenantFixture, data: Record<string, unknown>, requestId: string) {
  return testDb.db.uow.withTenant(ctxFor(fixture, requestId), (tx) =>
    testDb.db.objects.create(tx, { type_id: fixture.typeIds.contact, data }),
  );
}

// --- import lineage fixture helpers (same shapes as imports.test.ts) ---

function minimalIr(artifactId: string): MappingIr {
  return {
    version: '1',
    source: { artifact_id: artifactId, table: 'contacts' },
    target_type: 'contact',
    target_type_version: 1,
    key: ['email'],
    fields: [{ source: 'email', target: 'email', transform: 'identity' }],
    relationships: [],
    on_duplicate: 'review',
    unmatched_relation: 'quarantine',
  };
}

function stagingInput(tableKey: string, rowNumber: number): StagingRowInput {
  return {
    table_key: tableKey,
    row_number: rowNumber,
    source_row_key: sha256(`${tableKey}:${rowNumber}`),
    payload: { source: { name: `row ${rowNumber}` }, data: { name: `row ${rowNumber}` } },
    status: 'VALID',
    errors: [],
  };
}

describe('object version history', () => {
  it('records created, two updates, archive and restore as five versions', async () => {
    const { tenantA } = testDb;
    const object = await createContact(tenantA, { name: 'History Person' }, 'hist-1');
    expect(object.version).toBe(1);

    const updated1 = await testDb.db.uow.withTenant(ctxFor(tenantA, 'hist-2'), (tx) =>
      testDb.db.objects.update(tx, object.id, {
        expectedVersion: 1,
        patch: { email: 'hist@example.com' },
      }),
    );
    expect(updated1.version).toBe(2);
    const updated2 = await testDb.db.uow.withTenant(ctxFor(tenantA, 'hist-3'), (tx) =>
      testDb.db.objects.update(tx, object.id, {
        expectedVersion: 2,
        patch: { phone: '+15550001' },
      }),
    );
    expect(updated2.version).toBe(3);
    const archived = await testDb.db.uow.withTenant(ctxFor(tenantA, 'hist-4'), (tx) =>
      testDb.db.objects.archive(tx, object.id, 3),
    );
    expect(archived.version).toBe(4);
    const restored = await testDb.db.uow.withTenant(ctxFor(tenantA, 'hist-5'), (tx) =>
      testDb.db.recovery.restoreObject(tx, object.id),
    );
    expect(restored.version).toBe(5);

    const versions = await testDb.db.uow.withTenant(ctxFor(tenantA, 'hist-6'), (tx) =>
      testDb.db.history.listVersions(tx, object.id, 10),
    );
    expect(versions).toHaveLength(5);
    expect(versions.map((v) => v.version)).toEqual([5, 4, 3, 2, 1]);
    expect(versions.map((v) => v.change)).toEqual([
      'restored',
      'archived',
      'updated',
      'updated',
      'created',
    ]);
    expect(versions[4]?.data).toEqual({ name: 'History Person' });
    expect(versions[3]?.data).toEqual({ name: 'History Person', email: 'hist@example.com' });
    expect(versions[2]?.data).toEqual({
      name: 'History Person',
      email: 'hist@example.com',
      phone: '+15550001',
    });
    // Archive and restore keep the same data snapshot.
    expect(versions[1]?.data).toEqual(versions[0]?.data);
    expect(versions.every((v) => v.actor_id === tenantA.principalId)).toBe(true);
    expect(versions.every((v) => typeof v.created_at === 'string')).toBe(true);

    const limited = await testDb.db.uow.withTenant(ctxFor(tenantA, 'hist-7'), (tx) =>
      testDb.db.history.listVersions(tx, object.id, 2),
    );
    expect(limited.map((v) => v.change)).toEqual(['restored', 'archived']);
  });

  it('returns NOT_FOUND to another tenant for versions and lineage', async () => {
    const { tenantA, tenantB } = testDb;
    const object = await createContact(tenantA, { name: 'Hidden Person' }, 'hist-x-1');
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantB, 'hist-x-2'), (tx) =>
        testDb.db.history.listVersions(tx, object.id, 10),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      testDb.db.uow.withTenant(ctxFor(tenantB, 'hist-x-3'), (tx) =>
        testDb.db.history.lineage(tx, object.id),
      ),
      'NOT_FOUND',
    );
  });
});

describe('import lineage', () => {
  it('returns source, row, mapping revision and field sources for an imported object', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;
    const ctx = ctxFor(tenantA, 'lin-1');
    const { artifact, job, mapping, object } = await db.uow.withTenant(ctx, async (tx) => {
      const artifact = await db.imports.createArtifact(tx, {
        id: randomUUID(),
        sha256: sha256('m10-lineage-artifact'),
        uploaded_by: tenantA.principalId,
        filename: 'lineage-m10.csv',
        size_bytes: 64,
      });
      const job = await db.imports.createJob(tx, {
        artifact_id: artifact.id,
        created_by: tenantA.principalId,
        metadata: {},
      });
      const mapping = await db.imports.addMappingRevision(tx, job.id, {
        ir: minimalIr(artifact.id),
        ir_sha256: sha256('m10-ir'),
        created_by: tenantA.principalId,
      });
      const stagingRows = await db.imports.insertStagingRows(tx, job.id, [
        stagingInput('contacts', 7),
      ]);
      const stagingRow = stagingRows[0]!;
      const object = await db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { name: 'Imported Person', email: 'imported@example.com' },
        source_ref: { import_id: job.id, table_key: 'contacts', row_number: 7 },
      });
      await db.imports.insertLineage(tx, {
        import_id: job.id,
        staging_row_id: stagingRow.id,
        object_id: object.id,
        mapping_revision_id: mapping.id,
        field_sources: { name: 'contacts.name', email: 'contacts.email' },
      });
      return { artifact, job, mapping, object };
    });

    const lineage = await db.uow.withTenant(ctxFor(tenantA, 'lin-2'), (tx) =>
      db.history.lineage(tx, object.id),
    );
    expect(lineage).not.toBeNull();
    expect(lineage?.import_id).toBe(job.id);
    expect(lineage?.filename).toBe('lineage-m10.csv');
    expect(lineage?.artifact_sha256).toBe(artifact.sha256);
    expect(lineage?.table_key).toBe('contacts');
    expect(lineage?.row_number).toBe(7);
    expect(lineage?.mapping_revision).toBe(mapping.revision);
    expect(lineage?.field_sources).toEqual({ name: 'contacts.name', email: 'contacts.email' });
    expect(lineage?.source_row).toEqual({ name: 'row 7' });
    expect(typeof lineage?.imported_at).toBe('string');

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'lin-3'), (tx) => db.history.lineage(tx, object.id)),
      'NOT_FOUND',
    );
  });

  it('returns null for an object made by hand', async () => {
    const { tenantA } = testDb;
    const object = await createContact(tenantA, { name: 'Manual Person' }, 'lin-manual');
    const lineage = await testDb.db.uow.withTenant(ctxFor(tenantA, 'lin-manual-2'), (tx) =>
      testDb.db.history.lineage(tx, object.id),
    );
    expect(lineage).toBeNull();
  });
});

describe('custom fields', () => {
  it('publishes a new type version, repoints objects and validates cf_ values', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;
    const before = await createContact(tenantA, { name: 'Custom Field Person' }, 'cf-0');
    expect(before.type_id).toBe(tenantA.typeIds.contact);

    const textType = await db.uow.withTenant(ctxFor(tenantA, 'cf-1'), (tx) =>
      db.customFields.add(tx, 'contact', {
        property: 'cf_nickname',
        label: 'Nickname',
        kind: 'text',
        archived: false,
      }),
    );
    expect(textType.key).toBe('contact');
    expect(textType.version).toBe(2);

    const selectType = await db.uow.withTenant(ctxFor(tenantA, 'cf-2'), (tx) =>
      db.customFields.add(tx, 'contact', {
        property: 'cf_tier',
        label: 'Tier',
        kind: 'select',
        options: ['gold', 'silver'],
        archived: false,
      }),
    );
    expect(selectType.version).toBe(3);

    const fields = await db.uow.withTenant(ctxFor(tenantA, 'cf-3'), (tx) =>
      db.customFields.list(tx, 'contact'),
    );
    // Order follows the schema's property order (jsonb key order).
    const schemaOrder = Object.keys(
      (selectType.schema_json.properties ?? {}) as Record<string, unknown>,
    ).filter((name) => name.startsWith('cf_'));
    expect(fields.map((field) => field.property)).toEqual(schemaOrder);
    expect(fields).toContainEqual({ property: 'cf_nickname', label: 'Nickname', kind: 'text', archived: false });
    expect(fields).toContainEqual({
      property: 'cf_tier',
      label: 'Tier',
      kind: 'select',
      options: ['gold', 'silver'],
      archived: false,
    });

    // The pre-existing object moved to the newest type id with data and
    // object version unchanged.
    const repointed = await db.uow.withTenant(ctxFor(tenantA, 'cf-4'), (tx) =>
      db.objects.get(tx, before.id),
    );
    expect(repointed?.type_id).toBe(selectType.id);
    expect(repointed?.data).toEqual({ name: 'Custom Field Person' });
    expect(repointed?.version).toBe(1);

    // Creating with the old type id stores the latest version and validates
    // the custom values against the new schema.
    const withCustom = await db.uow.withTenant(ctxFor(tenantA, 'cf-5'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { name: 'Cf Valid', cf_nickname: 'Al', cf_tier: 'gold' },
      }),
    );
    expect(withCustom.type_id).toBe(selectType.id);

    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-6'), (tx) =>
        db.objects.create(tx, {
          type_id: tenantA.typeIds.contact,
          data: { name: 'Cf Bad Select', cf_tier: 'bronze' },
        }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-7'), (tx) =>
        db.objects.create(tx, {
          type_id: tenantA.typeIds.contact,
          data: { name: 'Cf Bad Type', cf_nickname: 42 },
        }),
      ),
      'VALIDATION_ERROR',
    );

    // Duplicate property and malformed property names are rejected.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-8'), (tx) =>
        db.customFields.add(tx, 'contact', {
          property: 'cf_nickname',
          label: 'Again',
          kind: 'text',
          archived: false,
        }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-9'), (tx) =>
        db.customFields.add(tx, 'contact', {
          property: 'nickname',
          label: 'Bad name',
          kind: 'text',
          archived: false,
        }),
      ),
      'VALIDATION_ERROR',
    );

    // The publish wrote its audit event and outbox event.
    const { rows: auditRows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.audit_events
       WHERE tenant_id = $1 AND capability = 'schema:write' AND target_id = $2`,
      [tenantA.tenantId, selectType.id],
    );
    expect(auditRows[0]?.n).toBe('1');
    const { rows: outboxRows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM public.outbox_events
       WHERE tenant_id = $1 AND event_type = 'object_type.published'
         AND payload->>'object_type_id' = $2`,
      [tenantA.tenantId, selectType.id],
    );
    expect(outboxRows[0]?.n).toBe('1');

    // Another tenant's contact type is untouched.
    const tenantBFields = await db.uow.withTenant(ctxFor(tenantB, 'cf-b1'), (tx) =>
      db.customFields.list(tx, 'contact'),
    );
    expect(tenantBFields).toEqual([]);
    const { rows: tenantBTypes } = await testDb.admin.query<{ version: number }>(
      `SELECT version FROM public.object_types
       WHERE tenant_id = $1 AND key = 'contact' AND status = 'published'`,
      [tenantB.tenantId],
    );
    expect(tenantBTypes.map((row) => row.version)).toEqual([1]);

    // An unknown type key is NOT_FOUND.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-unknown'), (tx) =>
        db.customFields.list(tx, 'not_a_type'),
      ),
      'NOT_FOUND',
    );
  });

  it('rejects the 31st custom field', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    // Two fields already exist from the previous test (cf_nickname, cf_tier).
    for (let index = 0; index < 28; index += 1) {
      await db.uow.withTenant(ctxFor(tenantA, `cf-cap-${index}`), (tx) =>
        db.customFields.add(tx, 'contact', {
          property: `cf_extra_${index}`,
          label: `Extra ${index}`,
          kind: 'text',
          archived: false,
        }),
      );
    }
    const fields = await db.uow.withTenant(ctxFor(tenantA, 'cf-cap-list'), (tx) =>
      db.customFields.list(tx, 'contact'),
    );
    expect(fields).toHaveLength(30);
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'cf-cap-31'), (tx) =>
        db.customFields.add(tx, 'contact', {
          property: 'cf_one_too_many',
          label: 'Too many',
          kind: 'text',
          archived: false,
        }),
      ),
      'VALIDATION_ERROR',
    );
  });
});

describe('api keys', () => {
  it('creates, lists, touches, revokes idempotently and fills the directory', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const id = keyId();
    const created = await db.uow.withTenant(ctxFor(tenantA, 'key-1'), (tx) =>
      db.apiKeys.create(tx, {
        name: 'CI bot',
        scope: 'write',
        key_id: id,
        secret_sha256: secretHash('key-1'),
      }),
    );
    expect(created.prefix).toBe(`bck_${id}`);
    expect(created.scope).toBe('write');
    expect(created.created_by).toBe(tenantA.principalId);
    expect(created.revoked_at).toBeNull();
    expect(created.last_used_at).toBeNull();

    const listed = await db.uow.withTenant(ctxFor(tenantA, 'key-2'), (tx) =>
      db.apiKeys.list(tx),
    );
    expect(listed.some((key) => key.id === created.id)).toBe(true);

    await db.uow.withTenant(ctxFor(tenantA, 'key-3'), (tx) => db.apiKeys.touch(tx, id));
    const touched = await db.uow.withTenant(ctxFor(tenantA, 'key-4'), (tx) =>
      db.apiKeys.list(tx),
    );
    const touchedKey = touched.find((key) => key.id === created.id);
    expect(touchedKey?.last_used_at).not.toBeNull();

    // The private directory row exists for the resolver role and is filled
    // by the trigger.
    const { rows: dirRows } = await testDb.admin.query<{
      tenant_id: string;
      principal_id: string;
      secret_sha256: string;
      scope: string;
      revoked_at: string | null;
    }>(
      'SELECT tenant_id, principal_id, secret_sha256, scope, revoked_at FROM auth_private.api_key_directory WHERE key_id = $1',
      [id],
    );
    expect(dirRows).toHaveLength(1);
    expect(dirRows[0]?.tenant_id).toBe(tenantA.tenantId);
    expect(dirRows[0]?.secret_sha256).toBe(secretHash('key-1'));
    expect(dirRows[0]?.revoked_at).toBeNull();

    const resolverPool = new Pool({ connectionString: testDb.resolverUrl });
    try {
      const directory = createApiKeyDirectory(resolverPool);
      const found = await directory.find(id);
      expect(found?.tenant_id).toBe(tenantA.tenantId);
      expect(found?.principal_id).toBe(tenantA.principalId);
      expect(found?.secret_sha256).toBe(secretHash('key-1'));
      expect(found?.scope).toBe('write');
      expect(found?.revoked_at).toBeNull();
      expect(await directory.find(keyId())).toBeNull();
    } finally {
      await resolverPool.end();
    }

    const revoked = await db.uow.withTenant(ctxFor(tenantA, 'key-5'), (tx) =>
      db.apiKeys.revoke(tx, created.id),
    );
    expect(revoked.revoked_at).not.toBeNull();

    // Revoking twice returns the same state without error.
    const revokedAgain = await db.uow.withTenant(ctxFor(tenantA, 'key-6'), (tx) =>
      db.apiKeys.revoke(tx, created.id),
    );
    expect(revokedAgain.id).toBe(created.id);
    expect(revokedAgain.revoked_at).not.toBeNull();

    const { rows: dirAfter } = await testDb.admin.query<{ revoked_at: string | null }>(
      'SELECT revoked_at FROM auth_private.api_key_directory WHERE key_id = $1',
      [id],
    );
    expect(dirAfter[0]?.revoked_at).not.toBeNull();

    const resolverPool2 = new Pool({ connectionString: testDb.resolverUrl });
    try {
      const found = await createApiKeyDirectory(resolverPool2).find(id);
      expect(found?.revoked_at).not.toBeNull();
    } finally {
      await resolverPool2.end();
    }

    // bc_runtime has no grant on the private directory.
    const runtime = new Client({ connectionString: testDb.runtimeUrl });
    await runtime.connect();
    try {
      await expect(runtime.query('SELECT key_id FROM auth_private.api_key_directory LIMIT 1')).rejects.toThrow(
        /permission denied/i,
      );
    } finally {
      await runtime.end();
    }

    // A key from another tenant is NOT_FOUND under this tenant's context.
    const { tenantB } = testDb;
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'key-7'), (tx) => db.apiKeys.revoke(tx, created.id)),
      'NOT_FOUND',
    );
  });

  it('rejects the 11th unrevoked key', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    // The earlier key is revoked, so the tenant starts at zero unrevoked.
    for (let index = 0; index < 10; index += 1) {
      await db.uow.withTenant(ctxFor(tenantA, `key-cap-${index}`), (tx) =>
        db.apiKeys.create(tx, {
          name: `Key ${index}`,
          scope: 'read',
          key_id: keyId(),
          secret_sha256: secretHash(`cap-${index}`),
        }),
      );
    }
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'key-cap-11'), (tx) =>
        db.apiKeys.create(tx, {
          name: 'One too many',
          scope: 'read',
          key_id: keyId(),
          secret_sha256: secretHash('cap-11'),
        }),
      ),
      'VALIDATION_ERROR',
    );
  });
});

describe('webhooks', () => {
  it('fans out subscribed outbox events to active endpoints only', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const subscribed = await db.uow.withTenant(ctxFor(tenantA, 'wh-1'), (tx) =>
      db.webhooks.create(tx, {
        url: 'https://hooks.example.com/bc',
        event_types: ['object.created'],
        signing_secret_sealed: 'v1.dGVzdA',
      }),
    );
    expect(subscribed.active).toBe(true);
    expect(subscribed.last_delivery).toBeNull();

    const otherEvents = await db.uow.withTenant(ctxFor(tenantA, 'wh-2'), (tx) =>
      db.webhooks.create(tx, {
        url: 'https://hooks.example.com/other',
        event_types: ['relation.created'],
        signing_secret_sealed: 'v1.dGVzdA',
      }),
    );
    const inactive = await db.uow.withTenant(ctxFor(tenantA, 'wh-3'), (tx) =>
      db.webhooks.create(tx, {
        url: 'https://hooks.example.com/off',
        event_types: ['object.created'],
        signing_secret_sealed: 'v1.dGVzdA',
      }),
    );
    await db.uow.withTenant(ctxFor(tenantA, 'wh-4'), (tx) =>
      db.webhooks.update(tx, inactive.id, { active: false }),
    );

    await createContact(tenantA, { name: 'Webhook Person' }, 'wh-obj');

    const { rows: deliveries } = await testDb.admin.query<{
      endpoint_id: string;
      event_type: string;
      status: string;
    }>(
      `SELECT endpoint_id, event_type, status FROM public.webhook_deliveries
       WHERE tenant_id = $1 ORDER BY created_at, id`,
      [tenantA.tenantId],
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.endpoint_id).toBe(subscribed.id);
    expect(deliveries[0]?.event_type).toBe('object.created');
    expect(deliveries[0]?.status).toBe('pending');
    expect(deliveries.map((row) => row.endpoint_id)).not.toContain(otherEvents.id);
    expect(deliveries.map((row) => row.endpoint_id)).not.toContain(inactive.id);

    const { rows: queueRows } = await testDb.admin.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM worker_private.webhook_queue q
       JOIN public.webhook_deliveries d ON d.id = q.delivery_id
       WHERE d.tenant_id = $1`,
      [tenantA.tenantId],
    );
    expect(queueRows[0]?.n).toBe('1');

    const endpoints = await db.uow.withTenant(ctxFor(tenantA, 'wh-5'), (tx) =>
      db.webhooks.list(tx),
    );
    const withDelivery = endpoints.find((endpoint) => endpoint.id === subscribed.id);
    expect(withDelivery?.last_delivery?.status).toBe('pending');
    expect(withDelivery?.last_delivery?.http_status).toBeNull();
    expect(typeof withDelivery?.last_delivery?.at).toBe('string');
  });

  it('enqueues a webhook.test delivery with the endpoint creator as principal', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const endpoints = await db.uow.withTenant(ctxFor(tenantA, 'wh-t1'), (tx) =>
      db.webhooks.list(tx),
    );
    const endpoint = endpoints.find((item) => item.url === 'https://hooks.example.com/bc');
    expect(endpoint).toBeDefined();
    const delivery = await db.uow.withTenant(ctxFor(tenantA, 'wh-t2'), (tx) =>
      db.webhooks.enqueueTest(tx, endpoint!.id),
    );
    expect(delivery.event_type).toBe('webhook.test');
    expect(delivery.status).toBe('pending');

    const loaded = await db.uow.withTenant(ctxFor(tenantA, 'wh-t3'), (tx) =>
      db.webhookDispatch.load(tx, delivery.id),
    );
    expect(loaded?.payload).toEqual({
      event_id: null,
      occurred_at: expect.any(String),
      data: { test: true },
    });
    expect(loaded?.url).toBe('https://hooks.example.com/bc');
    expect(loaded?.signing_secret_sealed).toBe('v1.dGVzdA');

    const { rows: queueRows } = await testDb.admin.query<{
      tenant_id: string;
      principal_id: string;
    }>(
      'SELECT tenant_id, principal_id FROM worker_private.webhook_queue WHERE delivery_id = $1',
      [delivery.id],
    );
    expect(queueRows).toHaveLength(1);
    expect(queueRows[0]?.tenant_id).toBe(tenantA.tenantId);
    expect(queueRows[0]?.principal_id).toBe(tenantA.principalId);
  });

  it('claims due rows once while locked and reports tenant and principal', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const first = await db.webhookDispatch.claim(50, 600);
    expect(first.length).toBeGreaterThan(0);
    expect(first.every((item) => item.tenant_id === tenantA.tenantId)).toBe(true);
    expect(first.every((item) => item.principal_id === tenantA.principalId)).toBe(true);
    const claimedIds = new Set(first.map((item) => item.delivery_id));

    const second = await db.webhookDispatch.claim(50, 600);
    expect(second.filter((item) => claimedIds.has(item.delivery_id))).toEqual([]);
  });

  it('finishes deliveries with delivered, retry, failed and drop semantics', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;
    const ctxA = ctxFor(tenantA, 'wh-f');

    const makeDelivery = async (suffix: string) => {
      const endpoint = await db.uow.withTenant(ctxFor(tenantA, `wh-f-${suffix}-e`), (tx) =>
        db.webhooks.list(tx),
      ).then((list) => list.find((item) => item.url === 'https://hooks.example.com/bc')!);
      return db.uow.withTenant(ctxFor(tenantA, `wh-f-${suffix}-t`), (tx) =>
        db.webhooks.enqueueTest(tx, endpoint.id),
      );
    };

    // delivered: status flips, delivered_at set, queue row removed.
    const delivered = await makeDelivery('d');
    await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.finish(tx, delivered.id, { kind: 'delivered', http_status: 200 }),
    );
    const deliveredRow = await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.load(tx, delivered.id),
    );
    expect(deliveredRow?.delivery.status).toBe('delivered');
    expect(deliveredRow?.delivery.delivered_at).not.toBeNull();
    expect(deliveredRow?.delivery.last_http_status).toBe(200);
    const { rows: deliveredQueue } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM worker_private.webhook_queue WHERE delivery_id = $1',
      [delivered.id],
    );
    expect(deliveredQueue[0]?.n).toBe('0');

    // retry: attempts bump, queue row rescheduled into the future and unlocked.
    const retried = await makeDelivery('r');
    await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.finish(tx, retried.id, {
        kind: 'retry',
        http_status: 503,
        error: 'http_503',
        retryAfterSecs: 3600,
      }),
    );
    const retriedRow = await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.load(tx, retried.id),
    );
    expect(retriedRow?.delivery.status).toBe('pending');
    expect(retriedRow?.delivery.attempts).toBe(1);
    expect(retriedRow?.delivery.last_http_status).toBe(503);
    expect(retriedRow?.delivery.last_error).toBe('http_503');
    const { rows: retryQueue } = await testDb.admin.query<{
      available_at: Date;
      locked_until: Date | null;
    }>(
      'SELECT available_at, locked_until FROM worker_private.webhook_queue WHERE delivery_id = $1',
      [retried.id],
    );
    expect(retryQueue).toHaveLength(1);
    expect(retryQueue[0]?.available_at.getTime()).toBeGreaterThan(Date.now() + 3_000_000);
    expect(retryQueue[0]?.locked_until).toBeNull();

    // failed: status flips, attempts bump, queue row removed.
    const failed = await makeDelivery('f');
    await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.finish(tx, failed.id, {
        kind: 'failed',
        http_status: null,
        error: 'timeout',
      }),
    );
    const failedRow = await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.load(tx, failed.id),
    );
    expect(failedRow?.delivery.status).toBe('failed');
    expect(failedRow?.delivery.attempts).toBe(1);
    expect(failedRow?.delivery.last_error).toBe('timeout');
    const { rows: failedQueue } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM worker_private.webhook_queue WHERE delivery_id = $1',
      [failed.id],
    );
    expect(failedQueue[0]?.n).toBe('0');

    // drop: queue row removed, delivery row untouched.
    const dropped = await makeDelivery('x');
    await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.finish(tx, dropped.id, { kind: 'drop' }),
    );
    const droppedRow = await db.uow.withTenant(ctxA, (tx) =>
      db.webhookDispatch.load(tx, dropped.id),
    );
    expect(droppedRow?.delivery.status).toBe('pending');
    expect(droppedRow?.delivery.attempts).toBe(0);
    const { rows: droppedQueue } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM worker_private.webhook_queue WHERE delivery_id = $1',
      [dropped.id],
    );
    expect(droppedQueue[0]?.n).toBe('0');

    // Tenant B cannot see or finish tenant A deliveries.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantB, 'wh-f-b'), (tx) =>
        db.webhooks.listDeliveries(tx, droppedRow!.delivery.endpoint_id, 10),
      ),
      'NOT_FOUND',
    );
    const crossTenant = await db.uow.withTenant(ctxFor(tenantB, 'wh-f-b2'), (tx) =>
      db.webhookDispatch.load(tx, dropped.id),
    );
    expect(crossTenant).toBeNull();
  });

  it('rejects a sixth webhook endpoint', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    // Three endpoints exist for tenant A after the fan-out test; two more
    // reach the limit of five.
    const make = (suffix: string, url: string) =>
      db.uow.withTenant(ctxFor(tenantA, `wh-cap-${suffix}`), (tx) =>
        db.webhooks.create(tx, {
          url,
          event_types: ['object.archived'],
          signing_secret_sealed: 'v1.dGVzdA',
        }),
      );
    const fourth = await make('e4', 'https://hooks.example.com/fourth');
    const fifth = await make('e5', 'https://hooks.example.com/fifth');
    await expectDomainError(
      make('e6', 'https://hooks.example.com/sixth'),
      'VALIDATION_ERROR',
    );
    // Deleting frees a slot.
    await db.uow.withTenant(ctxFor(tenantA, 'wh-cap-del'), (tx) =>
      db.webhooks.delete(tx, fifth.id),
    );
    const again = await make('e6b', 'https://hooks.example.com/sixth');
    expect(again.id).toBeDefined();
    expect(fourth.id).toBeDefined();
    // Leave four endpoints so the next test stays under the limit.
    await db.uow.withTenant(ctxFor(tenantA, 'wh-cap-del2'), (tx) =>
      db.webhooks.delete(tx, again.id),
    );
  });

  it('returns null from load when the endpoint is inactive', async () => {
    const { tenantA } = testDb;
    const { db } = testDb;
    const endpoint = await db.uow.withTenant(ctxFor(tenantA, 'wh-i1'), (tx) =>
      db.webhooks.create(tx, {
        url: 'https://hooks.example.com/toggle',
        event_types: ['object.updated'],
        signing_secret_sealed: 'v1.dGVzdA',
      }),
    );
    const delivery = await db.uow.withTenant(ctxFor(tenantA, 'wh-i2'), (tx) =>
      db.webhooks.enqueueTest(tx, endpoint.id),
    );
    await db.uow.withTenant(ctxFor(tenantA, 'wh-i3'), (tx) =>
      db.webhooks.update(tx, endpoint.id, { active: false }),
    );
    const loaded = await db.uow.withTenant(ctxFor(tenantA, 'wh-i4'), (tx) =>
      db.webhookDispatch.load(tx, delivery.id),
    );
    expect(loaded).toBeNull();
    // finish 'drop' clears the orphaned queue row.
    await db.uow.withTenant(ctxFor(tenantA, 'wh-i5'), (tx) =>
      db.webhookDispatch.finish(tx, delivery.id, { kind: 'drop' }),
    );
    const { rows } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM worker_private.webhook_queue WHERE delivery_id = $1',
      [delivery.id],
    );
    expect(rows[0]?.n).toBe('0');
  });
});

describe('workspace model settings', () => {
  it('sets, gets, upserts and clears the sealed model key per tenant', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;

    const initial = await db.uow.withTenant(ctxFor(tenantA, 'ws-1'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(initial).toBeNull();

    const set = await db.uow.withTenant(ctxFor(tenantA, 'ws-2'), (tx) =>
      db.workspaceSettings.setModel(tx, {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        key_sealed: 'v1.c2VhbGVkLWtleQ',
        last4: 'wxyz',
      }),
    );
    expect(set.provider).toBe('openai');
    expect(set.model).toBe('gpt-4.1-mini');
    expect(set.last4).toBe('wxyz');
    expect(typeof set.updated_at).toBe('string');

    const got = await db.uow.withTenant(ctxFor(tenantA, 'ws-3'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(got?.key_sealed).toBe('v1.c2VhbGVkLWtleQ');
    expect(got?.last4).toBe('wxyz');
    expect(got?.model).toBe('gpt-4.1-mini');

    // Upsert replaces the single row rather than adding a second one.
    await db.uow.withTenant(ctxFor(tenantA, 'ws-4'), (tx) =>
      db.workspaceSettings.setModel(tx, {
        provider: 'openai',
        model: 'gpt-4.1',
        key_sealed: 'v1Lm5ld2tleQ',
        last4: 'abcd',
      }),
    );
    const { rows: countRows } = await testDb.admin.query<{ n: string }>(
      'SELECT count(*)::text AS n FROM public.workspace_settings WHERE tenant_id = $1',
      [tenantA.tenantId],
    );
    expect(countRows[0]?.n).toBe('1');
    const updated = await db.uow.withTenant(ctxFor(tenantA, 'ws-5'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(updated?.model).toBe('gpt-4.1');
    expect(updated?.last4).toBe('abcd');
    expect(updated?.key_sealed).toBe('v1Lm5ld2tleQ');

    // Another tenant sees nothing.
    const other = await db.uow.withTenant(ctxFor(tenantB, 'ws-b'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(other).toBeNull();

    await db.uow.withTenant(ctxFor(tenantA, 'ws-6'), (tx) =>
      db.workspaceSettings.clearModel(tx),
    );
    const cleared = await db.uow.withTenant(ctxFor(tenantA, 'ws-7'), (tx) =>
      db.workspaceSettings.getModel(tx),
    );
    expect(cleared).toBeNull();
    // clearModel is idempotent.
    await db.uow.withTenant(ctxFor(tenantA, 'ws-8'), (tx) =>
      db.workspaceSettings.clearModel(tx),
    );
  });
});

describe('relation type reader', () => {
  it('lists id and key for the tenant ordered by key', async () => {
    const { tenantA, tenantB } = testDb;
    const { db } = testDb;
    const listA = await db.uow.withTenant(ctxFor(tenantA, 'rt-a'), (tx) =>
      db.relationTypes.list(tx),
    );
    expect(listA.length).toBeGreaterThan(0);
    expect(listA).toContainEqual({ id: tenantA.relationTypeId, key: 'contact_company' });
    const keys = listA.map((row) => row.key);
    expect(keys).toEqual([...keys].sort());

    const listB = await db.uow.withTenant(ctxFor(tenantB, 'rt-b'), (tx) =>
      db.relationTypes.list(tx),
    );
    expect(listB).toContainEqual({ id: tenantB.relationTypeId, key: 'contact_company' });
    expect(listB.map((row) => row.id)).not.toContain(tenantA.relationTypeId);
  });
});
