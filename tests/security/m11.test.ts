import { createHash } from 'node:crypto';

import { Client } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  roleConnectionString,
  seedTenant,
  withTestDb,
  type SeededTenant,
  type TestDb,
} from '../integration/harness/index.ts';

// M11a database grants and RLS (contract v13): the invitation directory is
// readable only by bc_resolver, purge_tenant is executable only by the
// migration role, and workspace_invitations keeps tenant isolation.

describe('m11 private tables and functions', () => {
  let db: TestDb;
  let tenantA: SeededTenant;
  let tenantB: SeededTenant;

  beforeAll(async () => {
    db = await withTestDb();
    tenantA = await seedTenant('sec-m11-a');
    tenantB = await seedTenant('sec-m11-b');

    // One pending invitation for tenant A; the 0008 trigger mirrors it into
    // auth_private.invitation_directory.
    const tokenSha = createHash('sha256').update('sec-m11-invite').digest('hex');
    await db.asTenant(tenantA.tenantId, (client) =>
      client.query(
        `INSERT INTO public.workspace_invitations
           (tenant_id, role_id, email_normalized, token_sha256, created_by, expires_at)
         VALUES ($1, $2, 'invitee@m11.example', $3, $4, now() + interval '7 days')`,
        [tenantA.tenantId, tenantA.roleId, tokenSha, tenantA.principalId],
      ),
    );
  });

  it('lets only bc_resolver read auth_private.invitation_directory', async () => {
    await expect(
      db.runtime.query('SELECT token_sha256 FROM auth_private.invitation_directory'),
    ).rejects.toThrow(/permission denied/i);

    const { rows } = await db.admin.query<{ runtime_select: boolean; resolver_select: boolean }>(
      `SELECT
         has_table_privilege('bc_runtime', 'auth_private.invitation_directory', 'SELECT') AS runtime_select,
         has_table_privilege('bc_resolver', 'auth_private.invitation_directory', 'SELECT') AS resolver_select`,
    );
    expect(rows[0]?.runtime_select).toBe(false);
    expect(rows[0]?.resolver_select).toBe(true);

    const resolver = new Client({
      connectionString: roleConnectionString(db.name, 'bc_resolver'),
    });
    await resolver.connect();
    try {
      const { rows: found } = await resolver.query<{
        token_sha256: string;
        tenant_id: string;
        closed: boolean;
      }>(
        `SELECT token_sha256, tenant_id::text AS tenant_id, closed
         FROM auth_private.invitation_directory
         WHERE tenant_id = $1`,
        [tenantA.tenantId],
      );
      expect(found).toHaveLength(1);
      expect(found[0]?.closed).toBe(false);
      expect(found[0]?.token_sha256).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await resolver.end();
    }
  });

  it('denies EXECUTE on public.purge_tenant to runtime and resolver roles', async () => {
    const { rows } = await db.admin.query<{
      runtime_exec: boolean;
      resolver_exec: boolean;
    }>(
      `SELECT
         has_function_privilege('bc_runtime', 'public.purge_tenant(uuid)', 'EXECUTE') AS runtime_exec,
         has_function_privilege('bc_resolver', 'public.purge_tenant(uuid)', 'EXECUTE') AS resolver_exec`,
    );
    expect(rows[0]?.runtime_exec).toBe(false);
    expect(rows[0]?.resolver_exec).toBe(false);

    await expect(db.runtime.query('SELECT public.purge_tenant($1)', [tenantA.tenantId])).rejects.toThrow(
      /permission denied/i,
    );

    const resolver = new Client({
      connectionString: roleConnectionString(db.name, 'bc_resolver'),
    });
    await resolver.connect();
    try {
      await expect(
        resolver.query('SELECT public.purge_tenant($1)', [tenantA.tenantId]),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await resolver.end();
    }

    // The migration role can call it; a tenant that is not due is refused.
    await expect(
      db.admin.query('SELECT public.purge_tenant($1)', [tenantA.tenantId]),
    ).rejects.toThrow(/not due for purge/i);
  });

  it('keeps workspace_invitations isolated per tenant under RLS', async () => {
    const countA = await db.asTenant(tenantA.tenantId, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM public.workspace_invitations',
      );
      return rows[0]?.n;
    });
    expect(countA).toBe(1);

    const countB = await db.asTenant(tenantB.tenantId, async (client) => {
      const { rows } = await client.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM public.workspace_invitations',
      );
      return rows[0]?.n;
    });
    expect(countB).toBe(0);

    // Without a tenant context the runtime role sees nothing.
    const { rows } = await db.runtime.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.workspace_invitations',
    );
    expect(rows[0]?.n).toBe(0);
  });

  it('keeps audit_events append-only behind the retention flag', async () => {
    await db.admin.query(
      `INSERT INTO public.audit_events (tenant_id, capability, target_type, request_id, outcome)
       VALUES ($1, 'sec.audit', 'test', 'req-sec-audit-1', 'success')`,
      [tenantA.tenantId],
    );

    // The runtime role has no UPDATE or DELETE grant on audit_events, so the
    // retention flag cannot help it. set_config is local to the implicit
    // transaction of the multi-statement query.
    const tenantLiteral = `'${tenantA.tenantId}'`;
    await expect(
      db.runtime.query(
        `SELECT set_config('app.tenant_id', ${tenantLiteral}, true);
         SELECT set_config('app.audit_retention', 'on', true);
         DELETE FROM public.audit_events WHERE request_id = 'req-sec-audit-1'`,
      ),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      db.runtime.query(
        `SELECT set_config('app.tenant_id', ${tenantLiteral}, true);
         SELECT set_config('app.audit_retention', 'on', true);
         UPDATE public.audit_events SET outcome = 'denied' WHERE request_id = 'req-sec-audit-1'`,
      ),
    ).rejects.toThrow(/permission denied/i);

    // The owner role cannot delete without the flag, and can never update.
    await expect(
      db.admin.query(
        `DELETE FROM public.audit_events WHERE request_id = 'req-sec-audit-1'`,
      ),
    ).rejects.toThrow(/append-only/i);
    await expect(
      db.admin.query(
        `UPDATE public.audit_events SET outcome = 'denied' WHERE request_id = 'req-sec-audit-1'`,
      ),
    ).rejects.toThrow(/append-only/i);

    // With the flag set inside its own transaction the owner role can delete,
    // the same path public.purge_tenant and the retention job use.
    await db.admin.query(
      `BEGIN;
       SELECT set_config('app.tenant_id', ${tenantLiteral}, true);
       SELECT set_config('app.audit_retention', 'on', true);
       DELETE FROM public.audit_events WHERE request_id = 'req-sec-audit-1';
       COMMIT;`,
    );
    const { rows } = await db.admin.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM public.audit_events WHERE request_id = 'req-sec-audit-1'`,
    );
    expect(rows[0]?.n).toBe(0);
  });
});
