import type { Pool } from 'pg';

import type { ConnectorRepository, ConnectorSyncQueue, DiagnosticsRepository } from '@bc/contracts';

// M11c stubs: lanes db13 replace the bodies (CONTRACTS [M11c] sections 2 and 3). Keep the export names.
const todo = (): never => {
  throw new Error('Not implemented yet');
};

export function createConnectorRepository(): ConnectorRepository {
  return {
    getAccount: todo, listAccounts: todo, saveState: todo, consumeState: todo, upsertAccount: todo, disconnect: todo,
    getSecrets: todo, updateSecrets: todo, createRun: todo, listRuns: todo, getRun: todo, startRun: todo, finishRun: todo,
  };
}

/** Pool is the runtime pool (worker_private.connector_queue is granted to bc_runtime). */
export function createConnectorSyncQueue(pool: Pool): ConnectorSyncQueue {
  void pool;
  return { claim: todo, done: todo, retry: todo };
}

export function createDiagnosticsRepository(): DiagnosticsRepository {
  return { collect: todo, saveSnapshot: todo, listSnapshots: todo };
}
