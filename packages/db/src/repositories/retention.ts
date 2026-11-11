import type { Pool } from 'pg';

import type { RetentionJobStore, RetentionReader } from '@bc/contracts';

// M11a stubs: lane dbB replaces the bodies (CONTRACTS [M11a] section 5).
const todo = (): never => {
  throw new Error('Retention is not implemented yet');
};

export function createRetentionReader(): RetentionReader {
  return { status: todo };
}

/** Pool must connect as the migrator role (owner of the tables; sets app.tenant_id per tenant itself). */
export function createRetentionJobStore(pool: Pool): RetentionJobStore {
  void pool;
  return { dueArtifacts: todo, markArtifactPurged: todo, cancelStaleImports: todo, pruneAudit: todo, purgeDeletedWorkspaces: todo };
}
