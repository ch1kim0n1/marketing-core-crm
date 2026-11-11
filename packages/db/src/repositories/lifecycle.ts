import type { WorkspaceLifecycle } from '@bc/contracts';

// M11a stub: lane dbB replaces the body (CONTRACTS [M11a] section 4).
export function createWorkspaceLifecycle(): WorkspaceLifecycle {
  return {
    softDelete: () => {
      throw new Error('WorkspaceLifecycle is not implemented yet');
    },
  };
}
