import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DomainError } from '@bc/contracts';
import type { FilterAst } from '@bc/contracts';

import { ctxFor, setupTestDb, type TenantFixture, type TestDb } from './helpers.ts';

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

function contactData(name: string, extra: Record<string, unknown> = {}) {
  return { name, ...extra };
}

async function createContact(fixture: TenantFixture, name: string, extra: Record<string, unknown> = {}, requestId = 'req') {
  return testDb.db.uow.withTenant(ctxFor(fixture, requestId), (tx) =>
    testDb.db.objects.create(tx, { type_id: fixture.typeIds.contact, data: contactData(name, extra) }),
  );
}

describe('object type lifecycle', () => {
  it('creates a draft, publishes it and serves it as published', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'types-1');
    const draft = await db.uow.withTenant(ctx, (tx) =>
      db.objectTypes.createDraft(tx, {
        key: 'project',
        schema_json: {
          type: 'object',
          additionalProperties: false,
          required: ['title'],
          properties: { title: { type: 'string', minLength: 1 } },
        },
      }),
    );
    expect(draft.status).toBe('draft');
    expect(draft.version).toBe(1);

    // Drafts cannot back object creation.
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.create(tx, { type_id: draft.id, data: { title: 'x' } }),
      ),
      'VALIDATION_ERROR',
    );

    const published = await db.uow.withTenant(ctx, (tx) =>
      db.objectTypes.publish(tx, draft.id, draft.version),
    );
    expect(published.status).toBe('published');

    const fetched = await db.uow.withTenant(ctx, (tx) => db.objectTypes.getPublished(tx, 'project', 1));
    expect(fetched?.id).toBe(draft.id);
    const listed = await db.uow.withTenant(ctx, (tx) => db.objectTypes.listPublished(tx));
    expect(listed.some((t) => t.id === draft.id)).toBe(true);
    const all = await db.uow.withTenant(ctx, (tx) => db.objectTypes.list(tx, {}));
    expect(all.some((t) => t.id === draft.id)).toBe(true);
  });

  it('rejects publish with a stale expectedVersion', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'types-2');
    const draft = await db.uow.withTenant(ctx, (tx) =>
      db.objectTypes.createDraft(tx, { key: 'task', schema_json: { type: 'object' } }),
    );
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) => db.objectTypes.publish(tx, draft.id, draft.version + 1)),
      'VERSION_CONFLICT',
    );
    const published = await db.uow.withTenant(ctx, (tx) =>
      db.objectTypes.publish(tx, draft.id, draft.version),
    );
    expect(published.status).toBe('published');
  });

  it('rejects a schema that does not compile at publish time', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'types-3');
    const draft = await db.uow.withTenant(ctx, (tx) =>
      db.objectTypes.createDraft(tx, { key: 'broken', schema_json: { type: 'not-a-type' } }),
    );
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) => db.objectTypes.publish(tx, draft.id, draft.version)),
      'VALIDATION_ERROR',
    );
  });
});

describe('object repository', () => {
  it('creates, reads, lists, updates and archives an object', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'obj-crud');
    const created = await db.uow.withTenant(ctx, (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: contactData('CRUD Contact', { lifecycle_stage: 'lead', email: 'crud@example.com' }),
        source_ref: { import: 'test' },
      }),
    );
    expect(created.version).toBe(1);
    expect(created.deleted_at).toBeNull();
    expect(created.source_ref).toEqual({ import: 'test' });

    const fetched = await db.uow.withTenant(ctx, (tx) => db.objects.get(tx, created.id));
    expect(fetched?.id).toBe(created.id);

    const updated = await db.uow.withTenant(ctx, (tx) =>
      db.objects.update(tx, created.id, {
        expectedVersion: 1,
        patch: { lifecycle_stage: 'customer' },
      }),
    );
    expect(updated.version).toBe(2);
    expect(updated.data.lifecycle_stage).toBe('customer');
    expect(updated.data.name).toBe('CRUD Contact');

    const archived = await db.uow.withTenant(ctx, (tx) => db.objects.archive(tx, created.id, 2));
    expect(archived.deleted_at).not.toBeNull();
    const gone = await db.uow.withTenant(ctx, (tx) => db.objects.get(tx, created.id));
    expect(gone).toBeNull();
  });

  it('validates data against the published schema', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'obj-schema');
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.create(tx, { type_id: tenantA.typeIds.contact, data: { email: 'no-name@example.com' } }),
      ),
      'VALIDATION_ERROR',
    );
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.create(tx, {
          type_id: tenantA.typeIds.contact,
          data: { name: 'Bad', unexpected_field: 1 },
        }),
      ),
      'VALIDATION_ERROR',
    );
  });

  it('returns VERSION_CONFLICT on stale expectedVersion for update and archive', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'obj-conflict');
    const obj = await createContact(tenantA, 'Conflict Contact', {}, 'obj-conflict');
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.update(tx, obj.id, { expectedVersion: 99, patch: { name: 'x' } }),
      ),
      'VERSION_CONFLICT',
    );
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) => db.objects.archive(tx, obj.id, 99)),
      'VERSION_CONFLICT',
    );
    // A successful update bumps the version; the old version stays stale.
    await db.uow.withTenant(ctx, (tx) =>
      db.objects.update(tx, obj.id, { expectedVersion: 1, patch: { name: 'Renamed' } }),
    );
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.update(tx, obj.id, { expectedVersion: 1, patch: { name: 'Again' } }),
      ),
      'VERSION_CONFLICT',
    );
  });

  it('paginates with a stable cursor', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'obj-page');
    const names = ['Page One', 'Page Two', 'Page Three'];
    for (const name of names) {
      await createContact(tenantA, name, {}, 'obj-page');
    }
    const first = await db.uow.withTenant(ctx, (tx) => db.objects.list(tx, { limit: 2 }));
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).not.toBeNull();
    const second = await db.uow.withTenant(ctx, (tx) =>
      db.objects.list(tx, { limit: 2, cursor: first.nextCursor ?? undefined }),
    );
    const seen = new Set([...first.items, ...second.items].map((i) => i.id));
    expect(seen.size).toBe(first.items.length + second.items.length);
    // No overlap between pages.
    expect(first.items.some((i) => second.items.some((j) => j.id === i.id))).toBe(false);
  });

  it('filters objects through the typed FilterAst', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'obj-filter');
    await createContact(tenantA, 'Filter Alpha', { lifecycle_stage: 'lead' }, 'obj-filter');
    await createContact(tenantA, 'Filter Beta', { lifecycle_stage: 'customer', notes: 'vip' }, 'obj-filter');
    await createContact(tenantA, 'Filter Gamma', {}, 'obj-filter');

    const eq: FilterAst = { op: 'and', clauses: [{ field: 'lifecycle_stage', cmp: 'eq', value: 'lead' }] };
    const eqPage = await db.uow.withTenant(ctx, (tx) => db.objects.list(tx, { filter: eq }));
    expect(eqPage.items.every((i) => i.data.lifecycle_stage === 'lead')).toBe(true);
    expect(eqPage.items.some((i) => i.data.name === 'Filter Alpha')).toBe(true);

    const contains: FilterAst = {
      op: 'and',
      clauses: [{ field: 'name', cmp: 'contains', value: 'Filter' }],
    };
    const containsPage = await db.uow.withTenant(ctx, (tx) => db.objects.list(tx, { filter: contains }));
    expect(containsPage.items.length).toBeGreaterThanOrEqual(3);

    const isNull: FilterAst = {
      op: 'and',
      clauses: [{ field: 'notes', cmp: 'is_null' }],
    };
    const nullPage = await db.uow.withTenant(ctx, (tx) => db.objects.list(tx, { filter: isNull }));
    expect(nullPage.items.every((i) => i.data.notes === undefined || i.data.notes === null)).toBe(true);
    expect(nullPage.items.some((i) => i.data.name === 'Filter Beta')).toBe(false);

    const nested: FilterAst = {
      op: 'or',
      clauses: [
        { field: 'lifecycle_stage', cmp: 'eq', value: 'customer' },
        {
          op: 'and',
          clauses: [{ field: 'name', cmp: 'contains', value: 'Alpha' }],
        },
      ],
    };
    const nestedPage = await db.uow.withTenant(ctx, (tx) => db.objects.list(tx, { filter: nested }));
    const names = nestedPage.items.map((i) => i.data.name);
    expect(names).toContain('Filter Alpha');
    expect(names).toContain('Filter Beta');
    expect(names).not.toContain('Filter Gamma');
  });

  it('scopes list by type_id when provided', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'obj-typelist');
    await db.uow.withTenant(ctx, (tx) =>
      db.objects.create(tx, { type_id: tenantA.typeIds.company, data: { name: 'Type Scope Co' } }),
    );
    const page = await db.uow.withTenant(ctx, (tx) =>
      db.objects.list(tx, { type_id: tenantA.typeIds.company }),
    );
    expect(page.items.length).toBeGreaterThan(0);
    expect(page.items.every((i) => i.type_id === tenantA.typeIds.company)).toBe(true);
  });
});

describe('relation repository', () => {
  it('creates and deletes a relation, enforcing cardinality', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'rel-crud');
    const contact = await createContact(tenantA, 'Rel Contact', {}, 'rel-crud');
    const company = await db.uow.withTenant(ctx, (tx) =>
      db.objects.create(tx, { type_id: tenantA.typeIds.company, data: { name: 'Rel Company' } }),
    );
    const otherCompany = await db.uow.withTenant(ctx, (tx) =>
      db.objects.create(tx, { type_id: tenantA.typeIds.company, data: { name: 'Other Company' } }),
    );

    const relation = await db.uow.withTenant(ctx, (tx) =>
      db.relations.create(tx, {
        relation_type_id: tenantA.relationTypeId,
        source_id: contact.id,
        target_id: company.id,
      }),
    );
    expect(relation.source_id).toBe(contact.id);

    // many_to_one: a contact links to at most one company.
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.relations.create(tx, {
          relation_type_id: tenantA.relationTypeId,
          source_id: contact.id,
          target_id: otherCompany.id,
        }),
      ),
      'VALIDATION_ERROR',
    );

    // Duplicate identical relation is rejected.
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.relations.create(tx, {
          relation_type_id: tenantA.relationTypeId,
          source_id: contact.id,
          target_id: company.id,
        }),
      ),
      'VALIDATION_ERROR',
    );

    const deleted = await db.uow.withTenant(ctx, (tx) => db.relations.delete(tx, relation.id));
    expect(deleted.id).toBe(relation.id);
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) => db.relations.delete(tx, relation.id)),
      'NOT_FOUND',
    );
  });

  it('lists relations for an object in both directions, newest first, hiding archived endpoints and other tenants', async () => {
    const { db, tenantA, tenantB } = testDb;
    const ctx = ctxFor(tenantA, 'rel-list');
    const company = await db.uow.withTenant(ctx, (tx) =>
      db.objects.create(tx, { type_id: tenantA.typeIds.company, data: { name: 'List Co' } }),
    );
    const contact1 = await createContact(tenantA, 'List C1', {}, 'rel-list-1');
    const contact2 = await createContact(tenantA, 'List C2', {}, 'rel-list-2');
    const rel1 = await db.uow.withTenant(ctx, (tx) =>
      db.relations.create(tx, {
        relation_type_id: tenantA.relationTypeId,
        source_id: contact1.id,
        target_id: company.id,
      }),
    );
    const rel2 = await db.uow.withTenant(ctx, (tx) =>
      db.relations.create(tx, {
        relation_type_id: tenantA.relationTypeId,
        source_id: contact2.id,
        target_id: company.id,
      }),
    );

    // Both endpoints see the relation; the company sees both, newest first.
    const forCompany = await db.uow.withTenant(ctx, (tx) =>
      db.relations.listForObject(tx, company.id),
    );
    expect(forCompany.map((relation) => relation.id)).toEqual([rel2.id, rel1.id]);
    const forContact = await db.uow.withTenant(ctx, (tx) =>
      db.relations.listForObject(tx, contact1.id),
    );
    expect(forContact.map((relation) => relation.id)).toEqual([rel1.id]);

    // Archiving the other endpoint hides its relation from the listing.
    await db.uow.withTenant(ctx, (tx) => db.objects.archive(tx, contact2.id, 1));
    const afterArchive = await db.uow.withTenant(ctx, (tx) =>
      db.relations.listForObject(tx, company.id),
    );
    expect(afterArchive.map((relation) => relation.id)).toEqual([rel1.id]);

    // Tenant B sees nothing for either of tenant A's objects.
    const ctxB = ctxFor(tenantB, 'rel-list-b');
    expect(
      await db.uow.withTenant(ctxB, (tx) => db.relations.listForObject(tx, company.id)),
    ).toEqual([]);
    expect(
      await db.uow.withTenant(ctxB, (tx) => db.relations.listForObject(tx, contact1.id)),
    ).toEqual([]);
  });
});

describe('audit and outbox', () => {
  it('writes an audit row for every successful write and none for failures', async () => {
    const { db, tenantA, admin } = testDb;
    const ctx = ctxFor(tenantA, 'audit-check');

    const countFor = async (targetId: string) => {
      const { rows } = await admin.query<{ count: string }>(
        'SELECT count(*)::text AS count FROM public.audit_events WHERE tenant_id = $1 AND target_id = $2',
        [tenantA.tenantId, targetId],
      );
      return Number(rows[0]?.count);
    };

    const obj = await createContact(tenantA, 'Audited Contact', {}, 'audit-check');
    expect(await countFor(obj.id)).toBe(1);

    await db.uow.withTenant(ctx, (tx) =>
      db.objects.update(tx, obj.id, { expectedVersion: 1, patch: { name: 'Audited v2' } }),
    );
    expect(await countFor(obj.id)).toBe(2);

    // Failed write: stale version rolls back, no audit row added.
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.update(tx, obj.id, { expectedVersion: 1, patch: { name: 'nope' } }),
      ),
      'VERSION_CONFLICT',
    );
    expect(await countFor(obj.id)).toBe(2);

    // Failed write: schema violation on create.
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.objects.create(tx, { type_id: tenantA.typeIds.contact, data: {} }),
      ),
      'VALIDATION_ERROR',
    );

    // Outbox rows exist for the same events.
    const { rows: outbox } = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM public.outbox_events
       WHERE tenant_id = $1 AND payload->>'object_id' = $2`,
      [tenantA.tenantId, obj.id],
    );
    expect(Number(outbox[0]?.count)).toBeGreaterThanOrEqual(2);
  });

  it('reads audit events newest first with resource filter and pagination', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'audit-read');
    const obj = await createContact(tenantA, 'Audit Reader Contact', {}, 'audit-read');
    await db.uow.withTenant(ctx, (tx) =>
      db.objects.update(tx, obj.id, { expectedVersion: 1, patch: { name: 'v2' } }),
    );

    const page = await db.uow.withTenant(ctx, (tx) =>
      db.audit.list(tx, { resource_id: obj.id }),
    );
    expect(page.items).toHaveLength(2);
    expect(page.items.map((i) => i.capability).sort()).toEqual(['object:create', 'object:update']);
    // Newest first: created_at non-increasing.
    const times = page.items.map((i) => Date.parse(i.created_at));
    expect(times[0]).toBeGreaterThanOrEqual(times[1] ?? 0);

    const limited = await db.uow.withTenant(ctx, (tx) =>
      db.audit.list(tx, { resource_id: obj.id, limit: 1 }),
    );
    expect(limited.items).toHaveLength(1);
    expect(limited.nextCursor).not.toBeNull();
    const rest = await db.uow.withTenant(ctx, (tx) =>
      db.audit.list(tx, { resource_id: obj.id, limit: 1, cursor: limited.nextCursor ?? undefined }),
    );
    expect(rest.items).toHaveLength(1);
    expect(rest.items[0]?.id).not.toBe(limited.items[0]?.id);
  });
});

describe('idempotency store', () => {
  const key = (suffix: string, payloadSha256 = 'a'.repeat(64)) => ({
    principalId: testDb.tenantA.principalId,
    operation: 'objects.create',
    key: suffix,
    payloadSha256,
  });

  it('returns null before save, the stored response after, and conflicts on payload change', async () => {
    const { db, tenantA } = testDb;
    const ctx = ctxFor(tenantA, 'idem-1');
    const k = key('idem-key-1');

    const before = await db.uow.withTenant(ctx, (tx) => db.idempotency.lookup(tx, k));
    expect(before).toBeNull();

    const response = { status: 200, body: { id: 'obj-1', version: 1 } };
    await db.uow.withTenant(ctx, (tx) => db.idempotency.save(tx, k, response));

    const after = await db.uow.withTenant(ctx, (tx) => db.idempotency.lookup(tx, k));
    expect(after).toEqual(response);

    // Same payload hash, different key: independent entry.
    const other = await db.uow.withTenant(ctx, (tx) =>
      db.idempotency.lookup(tx, key('idem-key-2')),
    );
    expect(other).toBeNull();

    // Same key, different payload hash: conflict.
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.idempotency.lookup(tx, key('idem-key-1', 'b'.repeat(64))),
      ),
      'IDEMPOTENCY_CONFLICT',
    );
    await expectDomainError(
      db.uow.withTenant(ctx, (tx) =>
        db.idempotency.save(tx, key('idem-key-1', 'b'.repeat(64)), response),
      ),
      'IDEMPOTENCY_CONFLICT',
    );
  });
});
