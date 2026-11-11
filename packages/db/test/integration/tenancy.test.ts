import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Client } from 'pg';

import { ALL_CAPABILITIES } from '@bc/authz';
import { DomainError } from '@bc/contracts';

import { ctxFor, setupTestDb, withGuc, type TestDb } from './helpers.ts';

// F10 and role/RLS acceptance tests. Everything here runs as bc_runtime or
// bc_resolver against a throwaway database; the superuser client is used only
// for fixture assertions and deliberate bypass attempts.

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

describe('tenant isolation (F10)', () => {
  it('hides tenant A objects, types and relations from tenant B', async () => {
    const { db, tenantA, tenantB } = testDb;
    const ctxA = ctxFor(tenantA, 'f10-a');
    const ctxB = ctxFor(tenantB, 'f10-b');

    const contactA = await db.uow.withTenant(ctxA, (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { external_id: 'shared-ext-1', name: 'Tenant A Contact' },
      }),
    );
    const companyA = await db.uow.withTenant(ctxA, (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.company,
        data: { external_id: 'shared-ext-1', name: 'Tenant A Company' },
      }),
    );
    await db.uow.withTenant(ctxA, (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { external_id: 'shared-ext-1', name: 'Tenant B Contact' },
      }),
    );

    // Tenant B cannot read A's object by id.
    const hidden = await db.uow.withTenant(ctxB, (tx) => db.objects.get(tx, contactA.id));
    expect(hidden).toBeNull();

    // Tenant B cannot update or archive A's object.
    await expectDomainError(
      db.uow.withTenant(ctxB, (tx) =>
        db.objects.update(tx, contactA.id, { expectedVersion: 1, patch: { name: 'hijack' } }),
      ),
      'NOT_FOUND',
    );
    await expectDomainError(
      db.uow.withTenant(ctxB, (tx) => db.objects.archive(tx, contactA.id, 1)),
      'NOT_FOUND',
    );

    // Tenant B cannot relate its own rows to A's objects.
    const contactB = await db.uow.withTenant(ctxB, (tx) =>
      db.objects.create(tx, {
        type_id: tenantB.typeIds.contact,
        data: { external_id: 'shared-ext-1', name: 'Real B Contact' },
      }),
    );
    await expectDomainError(
      db.uow.withTenant(ctxB, (tx) =>
        db.relations.create(tx, {
          relation_type_id: tenantB.relationTypeId,
          source_id: contactB.id,
          target_id: companyA.id,
        }),
      ),
      'NOT_FOUND',
    );

    // Tenant A still sees its own rows and its own relation works.
    const own = await db.uow.withTenant(ctxA, (tx) => db.objects.get(tx, contactA.id));
    expect(own?.data.name).toBe('Tenant A Contact');
    const relation = await db.uow.withTenant(ctxA, (tx) =>
      db.relations.create(tx, {
        relation_type_id: tenantA.relationTypeId,
        source_id: contactA.id,
        target_id: companyA.id,
      }),
    );
    expect(relation.source_id).toBe(contactA.id);

    // B's object list contains only B rows even with identical external ids.
    const pageB = await db.uow.withTenant(ctxB, (tx) => db.objects.list(tx, {}));
    expect(pageB.items.every((item) => item.tenant_id === tenantB.tenantId)).toBe(true);
    expect(pageB.items.some((item) => item.id === contactA.id)).toBe(false);
  });
});

describe('RLS fail-closed behavior', () => {
  it('returns zero rows on every tenant table when app.tenant_id is unset', async () => {
    const client = new Client({ connectionString: testDb.runtimeUrl });
    await client.connect();
    try {
      const { rows: tables } = await client.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables
         WHERE schemaname = 'public' AND tablename <> 'tenants' AND tablename <> 'schema_migrations'
         ORDER BY tablename`,
      );
      expect(tables.length).toBeGreaterThan(10);
      for (const { tablename } of tables) {
        const { rows } = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM public."${tablename}"`,
        );
        expect(rows[0]?.count, `table ${tablename} leaked rows without tenant context`).toBe('0');
      }
    } finally {
      await client.end();
    }
  });

  it('hides rows even when the query explicitly names the other tenant id', async () => {
    const client = new Client({ connectionString: testDb.runtimeUrl });
    await client.connect();
    try {
      // Create a marker object in tenant A through the repository.
      const marker = await testDb.db.uow.withTenant(ctxFor(testDb.tenantA, 'guc-marker'), (tx) =>
        testDb.db.objects.create(tx, {
          type_id: testDb.tenantA.typeIds.contact,
          data: { name: 'GUC Marker' },
        }),
      );
      await withGuc(client, testDb.tenantB.tenantId, async () => {
        const { rows } = await client.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM public.objects WHERE id = $1',
          [marker.id],
        );
        expect(rows[0]?.count).toBe('0');
        const { rows: own } = await client.query<{ count: string }>(
          'SELECT count(*)::text AS count FROM public.objects WHERE tenant_id = $1',
          [testDb.tenantA.tenantId],
        );
        expect(own[0]?.count).toBe('0');
      });
    } finally {
      await client.end();
    }
  });
});

describe('database role boundaries', () => {
  it('bc_runtime has no superuser or bypassrls attributes', async () => {
    const { rows } = await testDb.admin.query<{ rolname: string; rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('bc_runtime', 'bc_resolver', 'bc_migrator') ORDER BY rolname`,
    );
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.rolsuper, `${row.rolname} must not be superuser`).toBe(false);
      expect(row.rolbypassrls, `${row.rolname} must not bypass RLS`).toBe(false);
    }
  });

  it('bc_runtime does not own tenant tables; bc_migrator does', async () => {
    const { rows } = await testDb.admin.query<{ tablename: string; tableowner: string }>(
      `SELECT tablename, tableowner FROM pg_tables
       WHERE schemaname = 'public' AND tablename IN ('objects', 'object_types', 'audit_events', 'tenants')
       ORDER BY tablename`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.tableowner).toBe('bc_migrator');
    }
  });

  it('bc_runtime cannot read auth_private.workspace_directory', async () => {
    const client = new Client({ connectionString: testDb.runtimeUrl });
    await client.connect();
    try {
      await expect(client.query('SELECT * FROM auth_private.workspace_directory')).rejects.toMatchObject({
        code: '42501',
      });
    } finally {
      await client.end();
    }
  });

  it('bc_resolver can read only the directory and no public tables', async () => {
    const client = new Client({ connectionString: testDb.resolverUrl });
    await client.connect();
    try {
      await expect(client.query('SELECT * FROM auth_private.workspace_directory')).resolves.toBeDefined();
      await expect(client.query('SELECT * FROM public.objects')).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('SELECT * FROM public.tenants')).rejects.toMatchObject({ code: '42501' });
      await expect(client.query('SELECT * FROM public.principals')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.end();
    }
  });
});

describe('tenant context re-checks in withTenant', () => {
  it('rejects an unknown tenant with NOT_FOUND', async () => {
    const ctx = ctxFor(testDb.tenantA);
    const bad = { ...ctx, tenantId: '00000000-0000-4000-8000-0000000000ff' };
    await expectDomainError(testDb.db.uow.withTenant(bad, async () => 'x'), 'NOT_FOUND');
  });

  it('rejects a principal without membership with FORBIDDEN', async () => {
    const ctx = { ...ctxFor(testDb.tenantA), principalId: '00000000-0000-4000-8000-0000000000fe' };
    await expectDomainError(testDb.db.uow.withTenant(ctx, async () => 'x'), 'FORBIDDEN');
  });

  it('rejects a principal from another tenant with FORBIDDEN', async () => {
    const ctx = { ...ctxFor(testDb.tenantB), principalId: testDb.tenantA.principalId };
    await expectDomainError(testDb.db.uow.withTenant(ctx, async () => 'x'), 'FORBIDDEN');
  });

  it('treats a suspended tenant as missing with NOT_FOUND', async () => {
    const { admin, tenantA } = testDb;
    await admin.query(`UPDATE public.tenants SET status = 'suspended' WHERE id = $1`, [tenantA.tenantId]);
    try {
      await expectDomainError(
        testDb.db.uow.withTenant(ctxFor(tenantA), async () => 'x'),
        'NOT_FOUND',
      );
    } finally {
      await admin.query(`UPDATE public.tenants SET status = 'active' WHERE id = $1`, [tenantA.tenantId]);
    }
  });

  it('rejects malformed ids with VALIDATION_ERROR', async () => {
    const ctx = { ...ctxFor(testDb.tenantA), tenantId: 'not-a-uuid' };
    await expectDomainError(testDb.db.uow.withTenant(ctx, async () => 'x'), 'VALIDATION_ERROR');
  });

  it('loads capabilities from the principal role grants', async () => {
    const result = await testDb.db.uow.withTenant(ctxFor(testDb.tenantA), async (tx) => {
      const scoped = tx as { capabilities?: ReadonlySet<string> };
      return scoped.capabilities?.size ?? -1;
    });
    expect(result).toBe(ALL_CAPABILITIES.length);
  });
});

describe('schema and relation integrity at the database layer', () => {
  it('rejects mutation of a published object type version', async () => {
    const client = new Client({ connectionString: testDb.runtimeUrl });
    await client.connect();
    try {
      // Each statement runs in its own transaction: the first rejected UPDATE
      // aborts its transaction, so a second one in the same block would fail
      // with "current transaction is aborted" instead of the trigger error.
      await withGuc(client, testDb.tenantA.tenantId, () =>
        expect(
          client.query(
            `UPDATE public.object_types SET schema_json = '{"type":"object"}'::jsonb
             WHERE tenant_id = $1 AND key = 'contact' AND version = 1`,
            [testDb.tenantA.tenantId],
          ),
        ).rejects.toThrow(/immutable/i),
      );
      await withGuc(client, testDb.tenantA.tenantId, () =>
        expect(
          client.query(
            `UPDATE public.object_types SET key = 'renamed' WHERE tenant_id = $1 AND key = 'contact' AND version = 1`,
            [testDb.tenantA.tenantId],
          ),
        ).rejects.toThrow(/immutable/i),
      );
    } finally {
      await client.end();
    }
  });

  it('rejects a cross-tenant relation insert at the database layer', async () => {
    const { db, tenantA, tenantB } = testDb;
    const contactA = await db.uow.withTenant(ctxFor(tenantA, 'rel-a'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantA.typeIds.contact,
        data: { name: 'Cross Tenant Source' },
      }),
    );
    const companyB = await db.uow.withTenant(ctxFor(tenantB, 'rel-b'), (tx) =>
      db.objects.create(tx, {
        type_id: tenantB.typeIds.company,
        data: { name: 'Cross Tenant Target' },
      }),
    );

    // Raw insert as bc_runtime scoped to tenant B, referencing tenant A's
    // contact. The composite FK and the RLS-scoped trigger must both refuse.
    const client = new Client({ connectionString: testDb.runtimeUrl });
    await client.connect();
    try {
      await expect(
        withGuc(client, tenantB.tenantId, () =>
          client.query(
            `INSERT INTO public.object_relations
               (tenant_id, relation_type_id, source_id, target_id)
             VALUES ($1, $2, $3, $4)`,
            [tenantB.tenantId, tenantB.relationTypeId, contactA.id, companyB.id],
          ),
        ),
      ).rejects.toThrow();
    } finally {
      await client.end();
    }
  });

  it('rejects a relation whose endpoint types do not match', async () => {
    const { db, tenantA } = testDb;
    const company = await db.uow.withTenant(ctxFor(tenantA, 'rel-types'), (tx) =>
      db.objects.create(tx, { type_id: tenantA.typeIds.company, data: { name: 'Wrong Endpoint' } }),
    );
    const otherCompany = await db.uow.withTenant(ctxFor(tenantA, 'rel-types-2'), (tx) =>
      db.objects.create(tx, { type_id: tenantA.typeIds.company, data: { name: 'Also Wrong' } }),
    );
    // contact_company expects source contact, target company; swapping them
    // must fail endpoint validation.
    await expectDomainError(
      db.uow.withTenant(ctxFor(tenantA, 'rel-types-3'), (tx) =>
        db.relations.create(tx, {
          relation_type_id: tenantA.relationTypeId,
          source_id: company.id,
          target_id: otherCompany.id,
        }),
      ),
      'VALIDATION_ERROR',
    );
  });
});
