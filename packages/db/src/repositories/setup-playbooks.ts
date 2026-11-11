import type { Pool } from 'pg';

import type { PlaybookRepository, SetupQueue, SetupRepository } from '@bc/contracts';

// M11d stubs: lane db14 replaces the bodies (CONTRACTS [M11d] section 2). Keep the export names.
const todo = (): never => {
  throw new Error('Not implemented yet');
};

export function createSetupRepository(): SetupRepository {
  return { create: todo, get: todo, list: todo, save: todo, markUndone: todo };
}

/** Pool is the runtime pool (worker_private.setup_queue is granted to bc_runtime). */
export function createSetupQueue(pool: Pool): SetupQueue {
  void pool;
  return { claim: todo, done: todo, retry: todo };
}

export function createPlaybookRepository(): PlaybookRepository {
  return {
    list: todo, get: todo, getByKey: todo, installStarters: todo, create: todo, update: todo,
    startRun: todo, listRuns: todo, getRun: todo, setStep: todo, cancelRun: todo,
  };
}
