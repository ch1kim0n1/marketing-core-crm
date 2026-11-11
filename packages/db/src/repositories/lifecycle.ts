import { DomainError } from '@bc/contracts';
import type { TenantTx, WorkspaceLifecycle } from '@bc/contracts';

import { appendAudit, asScopedTx } from '../tx.ts';

// Workspace delete (M11a contract section 4). One tenant transaction marks the
// workspace deleted; every API path then treats it as absent through withTenant.
// The purge itself is public.purge_tenant, run later by the retention job.

interface TenantRow {
  id: string;
  slug: string;
  display_name: string | null;
  status: string;
  deleted_at: Date | string | null;
  purge_after: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toResult(row: TenantRow): { id: string; deleted_at: string; purge_after: string } {
  if (row.deleted_at === null || row.purge_after === null) {
    throw new Error('Deleted tenant row is missing deleted_at or purge_after');
  }
  return { id: row.id, deleted_at: iso(row.deleted_at), purge_after: iso(row.purge_after) };
}

export function createWorkspaceLifecycle(): WorkspaceLifecycle {
  return {
    async softDelete(tx: TenantTx, input) {
      const scoped = asScopedTx(tx);
      if (!Number.isInteger(input.purge_days) || input.purge_days < 1) {
        throw new DomainError('VALIDATION_ERROR', 'purge_days must be a positive integer');
      }

      const { rows } = await scoped.client.query<TenantRow>(
        `SELECT id, slug, display_name, status, deleted_at, purge_after
         FROM public.tenants
         WHERE id = $1`,
        [scoped.tenantId],
      );
      const tenant = rows[0];
      if (tenant === undefined) {
        throw new DomainError('NOT_FOUND', 'Tenant not found');
      }
      if (tenant.status === 'deleted') {
        return toResult(tenant);
      }

      const name = tenant.display_name ?? tenant.slug;
      if (input.confirm_name !== name) {
        throw new DomainError(
          'VALIDATION_ERROR',
          'Type the workspace name exactly to delete it',
        );
      }

      // The audit row lands before the update in the same transaction, so a
      // failed delete leaves no audit and a committed delete always has one.
      await appendAudit(scoped, {
        capability: 'workspace:owner',
        targetType: 'workspace',
        targetId: tenant.id,
        before: { status: tenant.status },
        after: { status: 'deleted', purge_days: input.purge_days },
      });

      const { rowCount } = await scoped.client.query(
        `UPDATE public.tenants
         SET status = 'deleted', deleted_at = now(),
             purge_after = now() + make_interval(days => $2)
         WHERE id = $1 AND status = 'active'`,
        [tenant.id, input.purge_days],
      );
      if (rowCount === 0) {
        // Lost a race with another delete or a status change; report what is
        // stored now instead of failing.
        const { rows: again } = await scoped.client.query<TenantRow>(
          `SELECT id, slug, display_name, status, deleted_at, purge_after
           FROM public.tenants WHERE id = $1`,
          [tenant.id],
        );
        const current = again[0];
        if (current?.status === 'deleted') return toResult(current);
        throw new DomainError('FORBIDDEN', 'Tenant is not active');
      }

      const { rows: stored } = await scoped.client.query<TenantRow>(
        `SELECT id, slug, display_name, status, deleted_at, purge_after
         FROM public.tenants WHERE id = $1`,
        [tenant.id],
      );
      const done = stored[0];
      if (done === undefined) throw new Error('Deleted tenant row vanished');
      return toResult(done);
    },
  };
}
