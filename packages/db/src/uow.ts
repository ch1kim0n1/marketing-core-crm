import { Pool } from 'pg';

import { capabilitiesFromGrants } from '@bc/authz';
import { DomainError } from '@bc/contracts';
import type { TenantContext, UnitOfWork } from '@bc/contracts';

import type { ScopedTenantTx } from './tx.ts';

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

function requireUuid(value: string, field: string): void {
  if (!UUID_PATTERN.test(value)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a uuid`);
  }
}

// UnitOfWork over a pg.Pool. Each withTenant call checks out a connection,
// opens a transaction, sets the transaction-local app.tenant_id GUC, then
// re-verifies tenant status, principal and membership under RLS before any
// domain work runs. The GUC is SET LOCAL so it cannot leak to the next
// pooled checkout; ROLLBACK plus connection release leave the pool clean.
export function createUnitOfWork(pool: Pool): UnitOfWork {
  return {
    async withTenant<T>(ctx: TenantContext, fn: (tx: ScopedTenantTx) => Promise<T>): Promise<T> {
      requireUuid(ctx.tenantId, 'tenantId');
      requireUuid(ctx.principalId, 'principalId');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.tenantId]);

        const tenantResult = await client.query<{ status: string }>(
          'SELECT status FROM public.tenants WHERE id = $1',
          [ctx.tenantId],
        );
        const tenant = tenantResult.rows[0];
        // M11: a tenant that is not active (suspended or deleted) is treated
        // as absent, the same answer as an unknown id.
        if (tenant === undefined || tenant.status !== 'active') {
          throw new DomainError('NOT_FOUND', 'Tenant not found');
        }

        const membershipResult = await client.query(
          `SELECT 1
           FROM public.principals p
           JOIN public.memberships m
             ON m.tenant_id = p.tenant_id AND m.principal_id = p.id
           WHERE p.tenant_id = $1 AND p.id = $2
           LIMIT 1`,
          [ctx.tenantId, ctx.principalId],
        );
        if (membershipResult.rows.length === 0) {
          throw new DomainError('FORBIDDEN', 'Principal has no membership in this tenant');
        }

        const grantsResult = await client.query<{ capability: string; resource_type: string }>(
          `SELECT g.capability, g.resource_type
           FROM public.memberships m
           JOIN public.roles r ON r.tenant_id = m.tenant_id AND r.id = m.role_id
           JOIN public.grants g ON g.tenant_id = m.tenant_id AND g.role_id = m.role_id
           WHERE m.tenant_id = $1 AND m.principal_id = $2`,
          [ctx.tenantId, ctx.principalId],
        );
        const capabilities = capabilitiesFromGrants(grantsResult.rows);

        const tx: ScopedTenantTx = {
          tenantId: ctx.tenantId,
          principalId: ctx.principalId,
          requestId: ctx.requestId,
          capabilities,
          client,
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
