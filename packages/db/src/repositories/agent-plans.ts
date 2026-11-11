import type { AgentActionLogReader, AgentAuthorityRepository, AgentPlanRepository, ManagementReader } from '@bc/contracts';

// M11b stubs: lane db12 replaces the bodies (CONTRACTS [M11b] section 2). Keep the export names.
const todo = (): never => {
  throw new Error('Not implemented yet');
};

export function createAgentPlanRepository(): AgentPlanRepository {
  return { create: todo, get: todo, list: todo, pendingCount: todo, reject: todo, recordExecution: todo, recordUndo: todo, autoStepsToday: todo };
}

export function createAgentAuthorityRepository(): AgentAuthorityRepository {
  return { get: todo, set: todo };
}

export function createAgentActionLogReader(): AgentActionLogReader {
  return { list: todo };
}

export function createManagementReader(): ManagementReader {
  return { summary: todo };
}
