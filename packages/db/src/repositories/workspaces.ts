import { randomBytes } from 'node:crypto';

import type { Pool } from 'pg';

import type { WorkspaceProvisioner, WorkspaceRecord } from '@bc/contracts';

import { loadFixture, provisionTenantContent } from '../provision.ts';

interface Row {
  id: string;
  slug: string;
  display_name: string | null;
  created_at: Date | string;
}

const toRecord = (row: Row): WorkspaceRecord => ({
  id: row.id,
  name: row.display_name ?? row.slug,
  created_at: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
});

// Workspace creation for sign-in (contract v11). Runs as the runtime role: tenants allows insert,
// and every tenant table write happens under the new tenant's own RLS context, in one
// transaction, so a failure leaves nothing behind.
export function createWorkspaceProvisioner(pool: Pool): WorkspaceProvisioner {
  let fixture: ReturnType<typeof loadFixture> | null = null;
  return {
    async describe(ids) {
      if (ids.length === 0) return [];
      const { rows } = await pool.query<Row>(
        `SELECT id, slug, display_name, created_at FROM public.tenants
         WHERE id = ANY($1::uuid[]) AND status = 'active' ORDER BY created_at ASC, id ASC`,
        [ids],
      );
      return rows.map(toRecord);
    },

    async create(ownerSubject, name) {
      fixture ??= loadFixture();
      const content = await fixture;
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const slug = `ws-${randomBytes(6).toString('hex')}`;
        const { rows } = await client.query<Row>(
          `INSERT INTO public.tenants (slug, display_name) VALUES ($1, $2)
           RETURNING id, slug, display_name, created_at`,
          [slug, name],
        );
        const row = rows[0] as Row;
        await provisionTenantContent(client, row.id, ownerSubject, content, slug);
        await client.query('COMMIT');
        return toRecord(row);
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  };
}
