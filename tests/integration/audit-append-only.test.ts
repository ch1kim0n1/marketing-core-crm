import { beforeAll, describe, expect, it } from 'vitest';

import { seedTenant, withTestDb, type SeededTenant, type TestDb } from './harness/index.ts';

async function insertAuditRow(db: TestDb, tenant: SeededTenant): Promise<void> {
  await db.admin.query(
    `INSERT INTO public.audit_events (tenant_id, capability, target_type, request_id, outcome)
     VALUES ($1, 'test.capability', 'object', 'req-qa-1', 'success')`,
    [tenant.tenantId],
  );
}

describe('audit_events append-only (grants plus migration 0002 trigger)', () => {
  let db: TestDb;
  let tenant: SeededTenant;

  beforeAll(async () => {
    db = await withTestDb();
    tenant = await seedTenant('audit-tenant');
    await insertAuditRow(db, tenant);
  });

  it('rejects UPDATE for the runtime role at grant level', async () => {
    await expect(
      db.asTenant(tenant.tenantId, (client) =>
        client.query(`UPDATE public.audit_events SET outcome = 'tampered' WHERE tenant_id = $1`, [
          tenant.tenantId,
        ]),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('rejects DELETE for the runtime role at grant level', async () => {
    await expect(
      db.asTenant(tenant.tenantId, (client) =>
        client.query('DELETE FROM public.audit_events WHERE tenant_id = $1', [tenant.tenantId]),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('allows the runtime role to append audit rows', async () => {
    await db.asTenant(tenant.tenantId, (client) =>
      client.query(
        `INSERT INTO public.audit_events (tenant_id, capability, target_type, request_id, outcome)
         VALUES ($1, 'test.capability', 'object', 'req-qa-2', 'success')`,
        [tenant.tenantId],
      ),
    );
    const { rows } = await db.admin.query<{ request_id: string }>(
      'SELECT request_id FROM public.audit_events WHERE tenant_id = $1 ORDER BY request_id',
      [tenant.tenantId],
    );
    expect(rows.map((row) => row.request_id)).toEqual(['req-qa-1', 'req-qa-2']);
  });

  it('rejects UPDATE even for the migration role', async () => {
    await expect(
      db.admin.query(`UPDATE public.audit_events SET outcome = 'tampered' WHERE tenant_id = $1`, [
        tenant.tenantId,
      ]),
    ).rejects.toThrow(/append-only/);
  });

  it('keeps the original row intact', async () => {
    const { rows } = await db.admin.query<{ outcome: string; request_id: string }>(
      `SELECT outcome, request_id FROM public.audit_events
       WHERE tenant_id = $1 AND request_id = 'req-qa-1'`,
      [tenant.tenantId],
    );
    expect(rows).toEqual([{ outcome: 'success', request_id: 'req-qa-1' }]);
  });
});
