import { beforeAll, describe, expect, it } from 'vitest';

import { withTestDb, type TestDb } from '../integration/harness/index.ts';

// Tenant-scoped tables required by migrations 0001-0007. Every one must appear
// in the enumeration below with RLS enabled and forced; new tenant tables must
// satisfy the same rule or this test fails.
const REQUIRED_TENANT_TABLES = [
  'agent_approvals',
  'agent_execution_steps',
  'agent_executions',
  'agent_plans',
  'api_keys',
  'audit_events',
  'compiled_import_plans',
  'connector_accounts',
  'connector_oauth_states',
  'connector_sync_runs',
  'diagnostic_snapshots',
  'grants',
  'idempotency_keys',
  'import_approvals',
  'import_batches',
  'import_jobs',
  'import_validation_runs',
  'mapping_revisions',
  'memberships',
  'object_relations',
  'object_types',
  'object_versions',
  'objects',
  'outbox_events',
  'playbook_runs',
  'playbooks',
  'principals',
  'relation_types',
  'roles',
  'setup_run_imports',
  'setup_runs',
  'source_artifacts',
  'source_row_lineage',
  'staging_rows',
  'webhook_deliveries',
  'webhook_endpoints',
  'workspace_invitations',
  'workspace_settings',
] as const;

interface RlsTableRow {
  relname: string;
  relrowsecurity: boolean;
  relforcerowsecurity: boolean;
}

describe('row level security coverage', () => {
  let db: TestDb;
  let tables: RlsTableRow[];

  beforeAll(async () => {
    db = await withTestDb();
    const { rows } = await db.runtime.query<RlsTableRow>(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind = 'r'
         AND EXISTS (
           SELECT 1 FROM pg_attribute a
           WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped
         )
       ORDER BY c.relname`,
    );
    tables = rows;
  });

  it('finds every public table that has a tenant_id column', () => {
    expect(tables.length).toBeGreaterThanOrEqual(REQUIRED_TENANT_TABLES.length);
    const names = new Set(tables.map((row) => row.relname));
    for (const required of REQUIRED_TENANT_TABLES) {
      expect(names.has(required), `missing tenant table ${required}`).toBe(true);
    }
  });

  it('enables and forces RLS on every tenant table', () => {
    for (const row of tables) {
      expect(row.relrowsecurity, `${row.relname} relrowsecurity`).toBe(true);
      expect(row.relforcerowsecurity, `${row.relname} relforcerowsecurity`).toBe(true);
    }
  });

  it('does not treat global tables as tenant tables', () => {
    const names = new Set(tables.map((row) => row.relname));
    expect(names.has('tenants')).toBe(false);
    expect(names.has('schema_migrations')).toBe(false);
  });
});
