import { describe, expect, it } from 'vitest';
import { DomainError, type Capability, type TenantContext, type TenantTx } from '@bc/contracts';

import { createMemoryStore } from '../fakes/memory-store.ts';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const TENANT_B = '22222222-2222-4222-8222-222222222222';

function ctxFor(tenantId: string, capabilities: Iterable<Capability>): TenantContext {
  return {
    tenantId,
    principalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    requestId: 'req-test',
    capabilities: new Set(capabilities),
  };
}

async function publishedType(store: ReturnType<typeof createMemoryStore>, tx: TenantTx, key = 'contact') {
  const draft = await store.objectTypes.createDraft(tx, { key, schema_json: {} });
  return store.objectTypes.publish(tx, draft.id, draft.version);
}

describe('memory store tenant separation', () => {
  it('does not expose objects across tenants', async () => {
    const store = createMemoryStore();
    const ctxA = ctxFor(TENANT_A, []);
    const ctxB = ctxFor(TENANT_B, []);
    const type = await store.uow.withTenant(ctxA, async (tx) => {
      const t = await publishedType(store, tx);
      return store.objects.create(tx, { type_id: t.id, data: { name: 'Ada' } });
    });
    const fromB = await store.uow.withTenant(ctxB, (tx) => store.objects.get(tx, type.id));
    expect(fromB).toBeNull();
    const listB = await store.uow.withTenant(ctxB, (tx) =>
      store.objects.list(tx, { type_id: type.type_id, limit: 10 }),
    );
    expect(listB.items).toHaveLength(0);
  });

  it('scopes idempotency records per tenant', async () => {
    const store = createMemoryStore();
    const ctxA = ctxFor(TENANT_A, []);
    const ctxB = ctxFor(TENANT_B, []);
    const key = {
      principalId: 'p',
      operation: 'op',
      key: 'k',
      payloadSha256: 'h1',
    };
    await store.uow.withTenant(ctxA, (tx) =>
      store.idempotency.save(tx, key, { status: 200, body: { ok: true } }),
    );
    const fromB = await store.uow.withTenant(ctxB, (tx) => store.idempotency.lookup(tx, key));
    expect(fromB).toBeNull();
    const fromA = await store.uow.withTenant(ctxA, (tx) => store.idempotency.lookup(tx, key));
    expect(fromA).toEqual({ status: 200, body: { ok: true } });
  });
});

describe('memory store object types', () => {
  it('lists types filtered by status', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const draft = await store.objectTypes.createDraft(tx, { key: 'k1', schema_json: {} });
      await store.objectTypes.publish(tx, draft.id, draft.version);
      await store.objectTypes.createDraft(tx, { key: 'k2', schema_json: {} });
      const all = await store.objectTypes.list(tx, {});
      expect(all).toHaveLength(2);
      const drafts = await store.objectTypes.list(tx, { status: 'draft' });
      expect(drafts).toHaveLength(1);
      expect(drafts[0]?.key).toBe('k2');
      const published = await store.objectTypes.list(tx, { status: 'published' });
      expect(published).toHaveLength(1);
      expect(published[0]?.key).toBe('k1');
    });
  });

  it('rejects publish with a stale expected version', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const draft = await store.objectTypes.createDraft(tx, { key: 'k', schema_json: {} });
      await expect(store.objectTypes.publish(tx, draft.id, 99)).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
      const published = await store.objectTypes.publish(tx, draft.id, draft.version);
      expect(published.status).toBe('published');
      await expect(store.objectTypes.publish(tx, draft.id, draft.version)).rejects.toMatchObject({
        code: 'VERSION_CONFLICT',
      });
    });
  });
});

describe('memory store objects', () => {
  it('enforces optimistic concurrency on update and archive', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const type = await publishedType(store, tx);
      const record = await store.objects.create(tx, { type_id: type.id, data: { a: 1 } });
      await expect(
        store.objects.update(tx, record.id, { expectedVersion: 99, patch: { a: 2 } }),
      ).rejects.toMatchObject({ code: 'VERSION_CONFLICT' });
      const updated = await store.objects.update(tx, record.id, {
        expectedVersion: 1,
        patch: { a: 2 },
      });
      expect(updated.version).toBe(2);
      expect(updated.data).toEqual({ a: 2 });
      const archived = await store.objects.archive(tx, record.id, 2);
      expect(archived.deleted_at).not.toBeNull();
      expect(await store.objects.get(tx, record.id)).toBeNull();
    });
  });

  it('paginates with a stable cursor', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const type = await publishedType(store, tx);
      for (let i = 0; i < 5; i += 1) {
        await store.objects.create(tx, { type_id: type.id, data: { i } });
      }
      const first = await store.objects.list(tx, { type_id: type.id, limit: 2 });
      expect(first.items).toHaveLength(2);
      expect(first.nextCursor).not.toBeNull();
      const second = await store.objects.list(tx, {
        type_id: type.id,
        limit: 2,
        cursor: first.nextCursor ?? undefined,
      });
      expect(second.items).toHaveLength(2);
      const ids = new Set([...first.items, ...second.items].map((r) => r.id));
      expect(ids.size).toBe(4);
      const third = await store.objects.list(tx, {
        type_id: type.id,
        limit: 2,
        cursor: second.nextCursor ?? undefined,
      });
      expect(third.items).toHaveLength(1);
      expect(third.nextCursor).toBeNull();
    });
  });

  it('applies a filter AST to object data', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const type = await publishedType(store, tx);
      await store.objects.create(tx, { type_id: type.id, data: { name: 'Ada', score: 10 } });
      await store.objects.create(tx, { type_id: type.id, data: { name: 'Bob', score: 3 } });
      const byName = await store.objects.list(tx, {
        filter: { op: 'and', clauses: [{ field: 'name', cmp: 'eq', value: 'Ada' }] },
      });
      expect(byName.items).toHaveLength(1);
      expect(byName.items[0]?.data.name).toBe('Ada');
      const byScore = await store.objects.list(tx, {
        filter: { op: 'or', clauses: [{ field: 'score', cmp: 'gt', value: 5 }] },
      });
      expect(byScore.items).toHaveLength(1);
      const missing = await store.objects.list(tx, {
        filter: { op: 'and', clauses: [{ field: 'name', cmp: 'is_null' }] },
      });
      expect(missing.items).toHaveLength(0);
    });
  });

  it('rejects an invalid cursor', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const type = await publishedType(store, tx);
      await expect(
        store.objects.list(tx, { type_id: type.id, cursor: '!!!' }),
      ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    });
  });
});

describe('memory store idempotency', () => {
  it('throws IDEMPOTENCY_CONFLICT on a payload hash mismatch', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    const key = { principalId: 'p', operation: 'op', key: 'k', payloadSha256: 'h1' };
    await store.uow.withTenant(ctx, (tx) =>
      store.idempotency.save(tx, key, { status: 200, body: {} }),
    );
    await expect(
      store.uow.withTenant(ctx, (tx) => store.idempotency.lookup(tx, { ...key, payloadSha256: 'h2' })),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  });
});

describe('memory store audit', () => {
  it('records audit events with the request id inside the tenant transaction', async () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, []);
    await store.uow.withTenant(ctx, async (tx) => {
      const type = await publishedType(store, tx);
      const record = await store.objects.create(tx, { type_id: type.id, data: {} });
      const page = await store.audit.list(tx, { resource_id: record.id });
      expect(page.items).toHaveLength(1);
      expect(page.items[0]?.capability).toBe('object:create');
      expect(page.items[0]?.target_id).toBe(record.id);
      expect(page.items[0]?.request_id).toBe('req-test');
      expect(page.items[0]?.actor_id).toBe('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    });
  });
});

describe('memory store authorizer', () => {
  it('throws FORBIDDEN when the capability is missing', () => {
    const store = createMemoryStore();
    const ctx = ctxFor(TENANT_A, ['object:read']);
    expect(() => store.authorizer.require(ctx, 'object:create', 'object')).toThrow(DomainError);
    expect(() => store.authorizer.require(ctx, 'object:read', 'object')).not.toThrow();
  });
});
